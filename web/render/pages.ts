/**
 * 页面渲染：把数据变成 HTML。
 *
 * 与 server.ts 分开，因为静态站构建（build-site）也要用同一套渲染函数。
 * 若渲染逻辑写在请求处理器里，静态站就得复制一遍——那必然分叉。
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { renderMarkdown } from "./markdown.ts";
import { badge, emptyState, escapeAttr, layout } from "./html.ts";
import type { SessionIndex, SessionMeta } from "../../src/trace/session-index.ts";
import type { SessionEvent } from "../../src/trace/events.ts";
import { deriveMessages, validate } from "../../src/trace/project.ts";

/** 测试报告的形态，与 scripts/run-tests.ts 的 --json 对应 */
export interface TestReport {
  ranAt: string;
  offline: boolean;
  passed: number;
  total: number;
  durationMs: number;
  checks: {
    id: string;
    name: string;
    what: string;
    passed: boolean;
    ms: number;
    detail?: string;
    hint?: string;
  }[];
}

/** 评测报告的形态，与 evals/run.ts 的 --json 对应 */
export interface EvalReport {
  ranAt: string;
  profile: string;
  model: string;
  baseUrl: string;
  baseline: boolean;
  total: number;
  passed: number;
  passRate: number;
  avgSteps: number;
  avgToolCalls: number;
  avgTokens: number;
  avgMs: number;
  failures: string[];
  cases: {
    id: string;
    question: string;
    passed: boolean;
    reason: string;
    steps: number;
    toolCalls: number;
    tokens: number;
    ms: number;
    text: string;
    error?: string;
    failedGraders: { type: string; detail: string }[];
  }[];
}

/* ------------------------------------------------------------------ *
 * 首页
 * ------------------------------------------------------------------ */

export function renderHome(index: SessionIndex): string {
  const sessions = index.sessions;

  const body = `
<section class="hero">
  <h1>零依赖的 TypeScript Agent 内核</h1>
  <p class="lead">
    手写 SSE 与 <code>tool_calls</code> 流式聚合，以事件日志为唯一事实源，
    自带可复现的评测基线。全部代码可读，运行时依赖为零。
  </p>
</section>

<section class="cards">
  <a class="card" href="/tests">
    <h2>测试</h2>
    <p>点「运行」看实时状态。全部离线，不接触真实模型。</p>
  </a>
  <a class="card" href="/docs">
    <h2>教程</h2>
    <p>九篇，讲清每个设计决定背后的取舍与踩过的坑。</p>
  </a>
  <a class="card" href="/chat">
    <h2>对话</h2>
    <p>跟它说话，看它真的调工具读文件，而不是凭空作答。</p>
  </a>
  <a class="card" href="/eval">
    <h2>评测</h2>
    <p>20 条用例，四类能力，可复现的通过率。</p>
  </a>
</section>

<section>
  <h2>已有对话 <span class="dim">${sessions.length} 段</span></h2>
  ${
    sessions.length === 0
      ? emptyState("还没有保存的对话", "用 npm run chat 聊一段，再运行 npm run index 生成索引。")
      : `<div class="session-list">${sessions
          .slice(0, 10)
          .map(
            (s) => `<a class="session-row" href="/sessions/${escapeAttr(s.id)}">
        <div class="session-title">${escapeAttr(s.title)}</div>
        <div class="session-meta">
          ${s.turns} 轮 · ${s.tools} 次工具 · ${s.tokens} tokens ${s.valid ? "" : badge("有问题", "fail")}
        </div>
      </a>`,
          )
          .join("")}</div>`
  }
</section>

<section class="principle">
  <h2>三个核心设计</h2>
  <div class="principle-grid">
    <div>
      <h3>日志即事实源</h3>
      <p>历史不是内存数组，每次从事件日志投影。重放、恢复、评测、调试读同一份数据，不可能不一致。</p>
    </div>
    <div>
      <h3>工具错误回灌</h3>
      <p>工具失败时返回 <code>ok=false</code> 的结果而非抛错。模型看到错误后往往能自我纠正，同一轮内完成。</p>
    </div>
    <div>
      <h3>评测写进代码</h3>
      <p>非 baseline 时拒绝生成正式报表。免费端点的模型会变，用它跑的数字不可复现。</p>
    </div>
  </div>
</section>
`;

  return layout({ title: "首页", active: "home" }, body);
}

/* ------------------------------------------------------------------ *
 * 测试页
 * ------------------------------------------------------------------ */

export function renderTestsPage(lastReport: TestReport | null): string {
  const reportSection = lastReport
    ? renderTestReport(lastReport)
    : emptyState("还没有测试记录", "点下面的「运行」开始，或先在命令行跑 npm test。");

  const body = `
<h1>测试面板</h1>
<p class="lead">
  这些检查验证代码正确性，<strong>不接触真实模型</strong>。
  真实模型请用「对话」页或 <code>npm run test:online</code>。
</p>

<div class="toolbar">
  <button data-run="quick">快速（类型 + 单元）</button>
  <button data-run="offline" class="primary">全部离线</button>
  <button data-run="online">含联网</button>
</div>

<div id="run-status" class="run-status hidden">
  <div class="run-progress"><div class="run-bar"></div></div>
  <div class="run-label">准备中…</div>
</div>

<div id="live-checks" class="check-list"></div>

<div id="report-section">
${reportSection}
</div>

<script src="/static/tests.js"></script>
`;

  return layout({ title: "测试", active: "tests" }, body);
}

/** 静态渲染一份测试报告 */
export function renderTestReport(report: TestReport): string {
  const rows = report.checks
    .map((c) => {
      const mark = c.passed ? badge("通过", "ok") : badge("失败", "fail");
      const detail = c.detail
        ? `<details class="fail-detail"><summary>查看详情</summary><pre>${escapeAttr(c.detail)}</pre></details>`
        : "";
      return `<div class="check-row ${c.passed ? "ok" : "fail"}">
  <div class="check-head">
    <span class="check-name">${escapeAttr(c.name)}</span>
    ${mark}
    <span class="check-ms">${(c.ms / 1000).toFixed(1)}s</span>
  </div>
  <div class="check-what">${escapeAttr(c.what)}</div>
  ${detail}
</div>`;
    })
    .join("");

  const allPassed = report.passed === report.total;

  return `
<div class="report">
  <div class="report-head">
    <h2>最近一次结果</h2>
    <span class="dim">${escapeAttr(formatTime(report.ranAt))}</span>
    ${allPassed ? badge(`${report.passed}/${report.total} 通过`, "ok") : badge(`${report.passed}/${report.total} 通过`, "fail")}
  </div>
  ${report.offline ? `<p class="note">本次为离线检查，未接触真实模型。</p>` : `<p class="note warn">本次含联网检查，消耗过上游额度。</p>`}
  <div class="check-list">${rows}</div>
  <p class="dim">总耗时 ${(report.durationMs / 1000).toFixed(1)}s</p>
</div>`;
}

/* ------------------------------------------------------------------ *
 * 教程
 * ------------------------------------------------------------------ */

export interface DocEntry {
  slug: string;
  title: string;
  /** 从正文提取的一级标题或前几行，作为摘要 */
  summary: string;
}

/** 扫描 docs/tutorial 生成目录 */
export async function loadDocList(dir = "docs/tutorial"): Promise<DocEntry[]> {
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  } catch {
    return [];
  }

  const out: DocEntry[] = [];
  for (const file of files) {
    const raw = await readFile(join(dir, file), "utf8");
    const slug = file.replace(/\.md$/, "");
    const { headings } = renderMarkdown(raw);
    const title = headings[0]?.text ?? slug;
    // 摘要取标题后的第一段非空非标题文字
    const summary =
      raw
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l !== "" && !l.startsWith("#") && !l.startsWith(">") && !l.startsWith("|")) ?? "";
    out.push({ slug, title, summary: summary.slice(0, 80) });
  }
  return out;
}

/** 单篇教程页 */
export function renderDocPage(
  doc: { slug: string; raw: string },
  list: DocEntry[],
): string {
  const { html, headings } = renderMarkdown(doc.raw, { mermaid: "placeholder" });

  const idx = list.findIndex((d) => d.slug === doc.slug);
  const prev = idx > 0 ? list[idx - 1] : undefined;
  const next = idx >= 0 && idx < list.length - 1 ? list[idx + 1] : undefined;

  // 只取 h2/h3 做右侧目录，h1 是标题本身
  const toc = headings
    .filter((h) => h.level === 2 || h.level === 3)
    .map(
      (h) =>
        `<a href="#${escapeAttr(h.id)}" class="toc-l${h.level}">${escapeAttr(h.text)}</a>`,
    )
    .join("");

  const sidebar = list
    .map(
      (d) =>
        `<a href="/docs/${escapeAttr(d.slug)}" class="${d.slug === doc.slug ? "active" : ""}">${escapeAttr(d.title)}</a>`,
    )
    .join("");

  const pager = `<div class="pager">
  ${prev ? `<a href="/docs/${escapeAttr(prev.slug)}">← ${escapeAttr(prev.title)}</a>` : "<span></span>"}
  ${next ? `<a href="/docs/${escapeAttr(next.slug)}">${escapeAttr(next.title)} →</a>` : "<span></span>"}
</div>`;

  const body = `
<div class="docs-layout">
  <aside class="docs-sidebar">${sidebar}</aside>
  <article class="docs-body markdown">${html}${pager}</article>
  <aside class="docs-toc">${toc}</aside>
</div>
<script src="/static/docs.js"></script>
`;

  return layout({ title: list[idx]?.title ?? doc.slug, active: "docs" }, body);
}

/* ------------------------------------------------------------------ *
 * 对话回放
 * ------------------------------------------------------------------ */

export function renderSessionPage(
  meta: SessionMeta,
  events: readonly SessionEvent[],
): string {
  const messages = deriveMessages(events);
  const violations = validate(events);

  const bubbles = messages
    .map((m) => {
      if (m.role === "user") {
        return `<div class="msg msg-user"><div class="msg-role">你</div><div class="msg-body">${escapeAttr(textOf(m))}</div></div>`;
      }
      if (m.role === "assistant") {
        const calls = (m.toolCalls ?? [])
          .map(
            (c) =>
              `<div class="tool-inline"><span class="tool-name">→ ${escapeAttr(c.name)}</span><code>${escapeAttr(c.arguments)}</code></div>`,
          )
          .join("");
        const text = m.content ? `<div class="msg-body">${escapeAttr(m.content)}</div>` : "";
        if (!text && !calls) return "";
        return `<div class="msg msg-assistant"><div class="msg-role">Agent</div>${text}${calls}</div>`;
      }
      if (m.role === "tool") {
        return `<div class="msg msg-tool"><div class="msg-role">工具结果</div><pre>${escapeAttr(m.content)}</pre></div>`;
      }
      return "";
    })
    .join("");

  // 工具执行明细（含耗时与状态，投影里没有）
  const results = events.filter(
    (e): e is Extract<SessionEvent, { t: "tool/result" }> => e.t === "tool/result",
  );
  const toolDetail =
    results.length === 0
      ? ""
      : `<section class="tool-table">
  <h2>工具执行明细</h2>
  <table class="md-table">
    <thead><tr><th>状态</th><th>耗时</th><th>输出</th></tr></thead>
    <tbody>
      ${results
        .map(
          (r) =>
            `<tr><td>${r.ok ? badge("成功", "ok") : badge("失败", "fail")}</td><td>${r.ms}ms</td><td><pre class="inline-pre">${escapeAttr(r.output.slice(0, 200))}</pre></td></tr>`,
        )
        .join("")}
    </tbody>
  </table>
</section>`;

  const validBadge = meta.valid
    ? badge("不变量全部通过", "ok")
    : badge(`${meta.violations} 处违规`, "fail");

  const body = `
<h1>${escapeAttr(meta.title)}</h1>
<div class="session-stats">
  <span>${meta.turns} 轮</span>
  <span>${meta.tools} 次工具调用${meta.toolFailures > 0 ? `（${meta.toolFailures} 次失败）` : ""}</span>
  <span>${meta.tokens} tokens</span>
  <span>${(meta.durationMs / 1000).toFixed(1)}s</span>
  <span>${escapeAttr(meta.models.join(", ") || "未知模型")}</span>
  ${validBadge}
</div>
<p class="note">
  本页内容由事件日志投影得出，不是另存的聊天记录。
  同一份 <code>.jsonl</code> 既用于重放，也是模型看到的上下文来源。
</p>
<div class="chat-log">${bubbles}</div>
${toolDetail}
<p><a href="/sessions">← 所有对话</a></p>
`;

  return layout({ title: meta.title, active: "home" }, body);
}

/** 对话列表页 */
export function renderSessionListPage(index: SessionIndex): string {
  if (index.sessions.length === 0) {
    return layout(
      { title: "所有对话", active: "home" },
      `<h1>所有对话</h1>${emptyState("还没有保存的对话", "用 npm run chat 聊一段，再运行 npm run index。")}`,
    );
  }

  const rows = index.sessions
    .map(
      (s) => `<a class="session-row" href="/sessions/${escapeAttr(s.id)}">
  <div class="session-title">${escapeAttr(s.title)} ${s.valid ? "" : badge("有问题", "fail")}</div>
  <div class="session-meta">${s.turns} 轮 · ${s.tools} 次工具 · ${s.tokens} tokens · ${escapeAttr(s.models.join(", ") || "未知")}</div>
</a>`,
    )
    .join("");

  return layout(
    { title: "所有对话", active: "home" },
    `<h1>所有对话 <span class="dim">${index.sessions.length} 段</span></h1><div class="session-list">${rows}</div>`,
  );
}

function textOf(m: { content: unknown }): string {
  return typeof m.content === "string" ? m.content : JSON.stringify(m.content);
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
}
