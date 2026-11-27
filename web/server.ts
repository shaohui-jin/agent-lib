/**
 * 本地 Web 服务：node:http 手写，零依赖。
 *
 * 只监听 127.0.0.1 —— 这台机器上能看到就够了，不对外暴露。
 * 不做鉴权、不做热更新、不做移动端适配，都是刻意省略。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { spawn } from "node:child_process";
import { EventLog } from "../src/trace/log.ts";
import { readIndex } from "../src/trace/session-index.ts";
import type { SessionEvent } from "../src/trace/events.ts";
import {
  loadDocList,
  renderDocPage,
  renderHome,
  renderSessionListPage,
  renderSessionPage,
  renderTestsPage,
  type EvalReport,
  type TestReport,
} from "./render/pages.ts";
import { escapeAttr, layout } from "./render/html.ts";

const STATIC_DIR = resolve("web/static");
const TUTORIAL_DIR = "docs/tutorial";
const TRACE_DIR = "data/traces";
const REPORT_DIR = "data/reports";

const MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  // .mjs 必须显式给 JS 类型。浏览器对 ES 模块的 content-type 有严格要求，
  // 落到 application/octet-stream 会静默拒绝加载——没有报错，只是 import 永远不生效。
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

export interface ServerOptions {
  port: number;
  host: string;
}

export function createAppServer(options: ServerOptions): Server {
  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(`[${req.method} ${req.url}]`, err);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      }
      res.end(`服务器错误：${err instanceof Error ? err.message : String(err)}`);
    });
  });

  server.listen(options.port, options.host);
  return server;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const method = req.method ?? "GET";

  // ---- API ----
  if (method === "POST" && path === "/api/tests/run") {
    return runTestsStream(req, res);
  }
  if (method === "POST" && path === "/api/chat") {
    return runChatStream(req, res);
  }
  if (method === "POST" && path === "/api/eval/run") {
    return runEvalStream(req, res);
  }
  if (method === "GET" && path === "/api/sessions") {
    return sendJson(res, await readIndex());
  }

  // ---- 静态资源 ----
  if (path.startsWith("/static/")) {
    return serveStatic(res, path.slice("/static/".length));
  }

  // ---- 页面 ----
  if (method !== "GET") {
    return sendText(res, 405, "只支持 GET");
  }

  if (path === "/") {
    const index = await readIndex();
    return sendHtml(res, renderHome(index));
  }

  if (path === "/tests") {
    const report = await readJsonFile<TestReport>(join(REPORT_DIR, "latest.json"));
    return sendHtml(res, renderTestsPage(report));
  }

  if (path === "/eval") {
    const report = await readJsonFile<EvalReport>(join(REPORT_DIR, "eval-latest.json"));
    return sendHtml(res, renderEvalPage(report));
  }

  if (path === "/chat") {
    return sendHtml(res, renderChatPage());
  }

  if (path === "/docs") {
    const list = await loadDocList(TUTORIAL_DIR);
    if (list.length === 0) return sendText(res, 404, "没有找到教程");
    return redirect(res, `/docs/${encodeURIComponent(list[0]!.slug)}`);
  }

  if (path.startsWith("/docs/")) {
    const slug = decodeURIComponent(path.slice("/docs/".length));
    return serveDoc(res, slug);
  }

  if (path === "/sessions") {
    return sendHtml(res, renderSessionListPage(await readIndex()));
  }

  if (path.startsWith("/sessions/")) {
    const id = decodeURIComponent(path.slice("/sessions/".length));
    return serveSession(res, id);
  }

  sendText(res, 404, "页面不存在");
}

/* ------------------------------------------------------------------ *
 * 页面
 * ------------------------------------------------------------------ */

async function serveDoc(res: ServerResponse, slug: string): Promise<void> {
  // 防目录穿越：slug 不允许含路径分隔
  if (slug.includes("/") || slug.includes("\\") || slug.includes("..")) {
    return sendText(res, 400, "非法路径");
  }

  const list = await loadDocList(TUTORIAL_DIR);
  const entry = list.find((d) => d.slug === slug);
  if (!entry) return sendText(res, 404, `没有这篇教程：${slug}`);

  const raw = await readFile(join(TUTORIAL_DIR, `${slug}.md`), "utf8");
  sendHtml(res, renderDocPage({ slug, raw }, list));
}

async function serveSession(res: ServerResponse, id: string): Promise<void> {
  if (id.includes("/") || id.includes("\\") || id.includes("..")) {
    return sendText(res, 400, "非法路径");
  }

  const index = await readIndex();
  const meta = index.sessions.find((s) => s.id === id);
  const path = join(TRACE_DIR, `${id}.jsonl`);

  const { events } = await new EventLog(path).read();
  if (!meta && events.length === 0) return sendText(res, 404, `没有这段对话：${id}`);

  // 索引可能过期，用实际事件兜底
  const effective =
    meta ??
    ({
      id,
      title: id,
      models: [],
      turns: 0,
      events: events.length,
      tools: 0,
      toolFailures: 0,
      tokens: 0,
      durationMs: 0,
      messages: 0,
      valid: true,
      violations: 0,
      createdAt: "",
      updatedAt: "",
    } as never);

  sendHtml(res, renderSessionPage(effective, events));
}

function renderChatPage(): string {
  const body = `
<h1>对话</h1>
<p class="lead">
  真的调模型。工具调用实时显示，能看见它读了哪些文件。
  默认用免密车道，不需要 API key。
</p>

<div class="chat-layout">
  <div class="chat-main">
    <div id="chat-log" class="chat-log">
      <div class="empty"><p class="empty-title">开始对话</p><p class="empty-hint">试问：这个目录里有几个 .ts 文件？</p></div>
    </div>
    <form id="chat-form" class="chat-input">
      <input id="chat-text" type="text" placeholder="输入问题…" autocomplete="off">
      <button type="submit" class="primary">发送</button>
    </form>
  </div>
  <aside class="chat-side">
    <h3>工具调用</h3>
    <div id="tool-log" class="tool-log"><p class="dim">暂无</p></div>
    <h3>本轮统计</h3>
    <div id="run-stats" class="dim">—</div>
    <button id="new-session">新会话</button>
  </aside>
</div>
<script type="module" src="/static/chat.js"></script>
`;

  return layout({ title: "对话", active: "chat" }, body);
}

function renderEvalPage(report: EvalReport | null): string {
  const reportSection = report
    ? renderEvalReport(report)
    : `<div class="empty"><p class="empty-title">还没有评测结果</p><p class="empty-hint">点下面的「跑全部」，或用命令行 npm run eval。</p></div>`;

  const body = `
<h1>评测</h1>
<p class="lead">
  20 条用例，四类能力：该调工具 10 条、不该调 5 条、工具报错 3 条、多步推理 2 条。
  <strong>会调用真实模型并消耗额度。</strong>
</p>

<div class="toolbar">
  <button data-eval="all" class="primary">跑全部</button>
  <button data-eval="no-tool">只跑「不该调工具」</button>
  <button data-eval="tool-">只跑「该调工具」</button>
  <button id="eval-stop" class="danger">中断</button>
</div>

<div id="eval-status" class="run-status hidden">
  <div class="run-progress"><div class="run-bar"></div></div>
  <div class="run-label">准备中…</div>
</div>

<div id="eval-cases" class="check-list"></div>

<div id="eval-report">${reportSection}</div>

<script src="/static/eval.js"></script>
`;

  return layout({ title: "评测", active: "eval" }, body);
}

/** 静态渲染评测报告 */
export function renderEvalReport(report: EvalReport): string {
  const baselineNote = report.baseline
    ? `<p class="note">正式基线：模型 <code>${escapeAttr(report.model)}</code>，可用同一版本复现。</p>`
    : `<p class="note warn">非基线结果（profile=${escapeAttr(report.profile)}）。免费端点的模型会变，数字不可复现，不作为基线公布。</p>`;

  const cases = report.cases
    .map((c) => {
      const mark = c.passed ? "ok" : "fail";
      const detail = c.passed
        ? ""
        : `<details class="fail-detail"><summary>为什么没过</summary>
             <p>${escapeAttr(c.failedGraders.map((g) => g.detail).join("；") || c.error || "未知")}</p>
             <p class="dim">回答：</p><pre>${escapeAttr(c.text.slice(0, 500) || "（空）")}</pre>
           </details>`;
      return `<div class="check-row ${mark}">
  <div class="check-head">
    <span class="check-name">${escapeAttr(c.id)}</span>
    ${c.passed ? '<span class="badge badge-ok">通过</span>' : '<span class="badge badge-fail">失败</span>'}
    <span class="check-ms">${c.steps} 步 · ${c.toolCalls} 工具 · ${(c.ms / 1000).toFixed(1)}s</span>
  </div>
  <div class="check-what">${escapeAttr(c.question)}</div>
  ${detail}
</div>`;
    })
    .join("");

  return `
<div class="report">
  <div class="report-head">
    <h2>${(report.passRate * 100).toFixed(1)}%</h2>
    <span class="dim">${report.passed}/${report.total} · ${escapeAttr(formatTime(report.ranAt))}</span>
  </div>
  ${baselineNote}
  <div class="metrics">
    <div><span class="metric-value">${report.avgSteps}</span><span class="metric-label">平均步数</span></div>
    <div><span class="metric-value">${report.avgToolCalls}</span><span class="metric-label">平均工具调用</span></div>
    <div><span class="metric-value">${report.avgTokens}</span><span class="metric-label">平均 token</span></div>
    <div><span class="metric-value">${(report.avgMs / 1000).toFixed(1)}s</span><span class="metric-label">平均耗时</span></div>
  </div>
  <div class="check-list">${cases}</div>
</div>`;
}

/* ------------------------------------------------------------------ *
 * 流式接口
 * ------------------------------------------------------------------ */

function sseHeaders(res: ServerResponse): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
}

function sseSend(res: ServerResponse, data: unknown): void {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

/** 运行测试：spawn 子进程，把 NDJSON 逐行转成 SSE */
async function runTestsStream(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readBody(req);
  const mode = (body.mode as string | undefined) ?? "offline";

  const args = ["scripts/run-tests.ts", "--stream"];
  if (mode === "quick") args.push("--quick");
  if (mode === "online") args.push("--online");

  sseHeaders(res);
  sseSend(res, { type: "start", mode });

  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
  });

  let buf = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let idx: number;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line === "") continue;
      try {
        sseSend(res, JSON.parse(line));
      } catch {
        // 非 JSON 行（人类可读输出）也转发，便于排查
        sseSend(res, { type: "log", text: line });
      }
    }
  });

  child.stderr.on("data", (chunk: Buffer) => {
    sseSend(res, { type: "log", text: chunk.toString("utf8"), stream: "stderr" });
  });

  child.on("close", (code) => {
    sseSend(res, { type: "done", code });
    res.end();
  });

  // 客户端断开时杀掉子进程，避免孤儿进程继续跑
  req.on("close", () => {
    if (!child.killed) child.kill();
  });
}

/** 对话：逐事件推送 */
async function runChatStream(req: IncomingMessage, res: ServerResponse): Promise<void> {
  sseHeaders(res);
  try {
    const { handleChat } = await import("./chat-handler.ts");
    await handleChat(req, res, sseSend);
  } catch (err) {
    sseSend(res, { type: "error", message: err instanceof Error ? err.message : String(err) });
  } finally {
    res.end();
  }
}

/** 评测：spawn 子进程跑 evals/run.ts */
async function runEvalStream(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readBody(req);
  const only = body.only as string | undefined;

  sseHeaders(res);
  sseSend(res, { type: "start", only: only ?? "all" });

  const args = ["evals/run.ts", "--concurrency", "1", "--json", join(REPORT_DIR, "eval-latest.json")];
  if (only && only !== "all") args.push("--only", only);

  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
  });

  let buf = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let idx: number;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      // 评测输出形如 [3/20] ✓ case-id (1234ms)
      const m = /^\[(\d+)\/(\d+)\]\s+([✓✗])\s+(\S+)\s+\((\d+)ms\)(.*)$/.exec(line);
      if (m) {
        sseSend(res, {
          type: "case",
          done: Number(m[1]),
          total: Number(m[2]),
          passed: m[3] === "✓",
          id: m[4],
          ms: Number(m[5]),
          detail: m[6]?.replace(/^\s*—\s*/, "") ?? "",
        });
        continue;
      }
      if (line.trim() !== "") sseSend(res, { type: "log", text: line });
    }
  });

  child.stderr.on("data", (chunk: Buffer) => {
    sseSend(res, { type: "log", text: chunk.toString("utf8") });
  });

  child.on("close", async (code) => {
    const report = await readJsonFile<EvalReport>(join(REPORT_DIR, "eval-latest.json"));
    sseSend(res, { type: "done", code, report });
    res.end();
  });

  req.on("close", () => {
    if (!child.killed) child.kill();
  });
}

/* ------------------------------------------------------------------ *
 * 工具函数
 * ------------------------------------------------------------------ */

async function serveStatic(res: ServerResponse, rel: string): Promise<void> {
  // 归一化后必须仍在 STATIC_DIR 内
  const target = normalize(join(STATIC_DIR, rel));
  if (!target.startsWith(STATIC_DIR)) return sendText(res, 400, "非法路径");

  try {
    const info = await stat(target);
    if (!info.isFile()) return sendText(res, 404, "找不到文件");
    const content = await readFile(target);
    res.writeHead(200, {
      "content-type": MIME[extname(target)] ?? "application/octet-stream",
      "cache-control": "no-cache",
    });
    res.end(content);
  } catch {
    sendText(res, 404, "找不到文件");
  }
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(text);
}

function sendJson(res: ServerResponse, data: unknown): void {
  res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data, null, 2));
}

function redirect(res: ServerResponse, to: string): void {
  res.writeHead(302, { location: to });
  res.end();
}

async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** 读请求体（限制 1MB，防止误发大文件） */
async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = chunk as Buffer;
    size += b.length;
    if (size > 1024 * 1024) throw new Error("请求体过大");
    chunks.push(b);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
}

export { layout };
