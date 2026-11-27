/**
 * 浏览器 chat 的服务端逻辑。
 *
 * 每个 sessionId 持有独立 Agent 实例——多个浏览器标签共用一个是会串话的。
 * 会话进程内保存，重启即失效；对话本身已落盘到 data/traces，
 * 所以重启后历史还在，只是不能继续那一段。
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { Agent } from "../src/core/agent.ts";
import { ToolRegistry } from "../src/core/registry.ts";
import { ToolPipeline, allowPaths, limitOutput, redactSecrets } from "../src/core/pipeline.ts";
import { LocalFs } from "../src/tools/local-fs.ts";
import { createReadFileTool, createListDirTool, createGrepTool } from "../src/tools/fs.ts";
import { OpenAiProvider } from "../src/providers/openai.ts";
import { withRetry } from "../src/providers/retry.ts";
import { EventLog } from "../src/trace/log.ts";
import { bootstrap } from "../src/bootstrap.ts";
import { buildIndex, writeIndex } from "../src/trace/session-index.ts";
import type { SessionEvent } from "../src/trace/events.ts";

const SYSTEM_PROMPT = `你是一个研究助理，可以通过工具读取本地文件和抓取网页。

工作方式：
- 目录结构用 list_dir；定位内容用 grep；确认后再读 read_file。
- 相对路径以工作目录为基准，"." 就是当前工作目录。
- 工具报错时先判断路径或参数是否写错，改正后再试一次。
- 不需要看文件就能回答的问题直接回答，不要滥用工具。

回答要求：用中文，简洁，给出具体依据（路径、行号、数字）。找不到就直说，不要编造。`;

interface Session {
  agent: Agent;
  log: EventLog;
  tracePath: string;
  createdAt: number;
}

/** 进程内的会话表。key 是 sessionId */
const sessions = new Map<string, Session>();

export type SendFn = (res: ServerResponse, data: unknown) => void;

export async function handleChat(
  req: IncomingMessage,
  res: ServerResponse,
  send: SendFn,
): Promise<void> {
  const body = await readJsonBody(req);
  const message = String(body.message ?? "").trim();
  const sessionId = String(body.sessionId ?? "default");

  if (message === "") {
    send(res, { type: "error", message: "消息为空" });
    return;
  }

  let session = sessions.get(sessionId);
  let fresh = false;

  if (!session) {
    session = await createSession(sessionId);
    sessions.set(sessionId, session);
    fresh = true;
  }

  send(res, { type: "session", sessionId, fresh });

  try {
    const result = await session.agent.run({
      input: message,
      onEvent: (ev) => emitEvent(send, res, ev),
      // 流式增量单独走一条事件类型，与落盘事件区分开
      onDelta: (d) => send(res, { type: d.kind, text: d.delta }),
    });

    /*
     * 先刷新索引再发 done，顺序很重要。
     *
     * 反过来的话，前端收到 done 立刻跳转到会话页，而索引还没写完——
     * 页面会拿到过期数据，或者读到正在写入的文件。
     * 这类竞态在本地不明显，部署后用户网络慢时更容易撞上。
     */
    await refreshIndex();

    send(res, {
      type: "done",
      reason: result.reason,
      text: result.text,
      steps: result.steps,
      tokens: sumTokens(result.events),
      tools: result.events.filter((e) => e.t === "tool/call").length,
      tracePath: session.tracePath,
    });
  } catch (err) {
    send(res, {
      type: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 把一个会话事件转成前端需要的形状 */
function emitEvent(send: SendFn, res: ServerResponse, ev: SessionEvent): void {
  switch (ev.t) {
    case "tool/call":
      send(res, {
        type: "tool-call",
        callId: ev.callId,
        name: ev.name,
        args: ev.args,
      });
      break;
    case "tool/result":
      send(res, {
        type: "tool-result",
        callId: ev.callId,
        ok: ev.ok,
        ms: ev.ms,
        output: ev.output.length > 2000 ? `${ev.output.slice(0, 2000)}…` : ev.output,
      });
      break;
    case "llm/response":
      if (ev.reasoning) send(res, { type: "reasoning", text: ev.reasoning });
      if (!ev.ok) send(res, { type: "llm-error", message: ev.error ?? "未知错误" });
      break;
    case "step/start":
      if (ev.step > 1) send(res, { type: "step", step: ev.step });
      break;
    default:
      break;
  }
}

async function createSession(sessionId: string): Promise<Session> {
  const boot = bootstrap();
  const { config } = boot;

  const workDir = process.cwd();
  const fs = new LocalFs({ roots: [workDir], maxFileSize: 512 * 1024 });
  const registry = new ToolRegistry()
    .register(createReadFileTool(fs, workDir))
    .register(createListDirTool(fs, workDir))
    .register(createGrepTool(fs, workDir));

  const pipeline = new ToolPipeline({
    registry,
    hooks: [allowPaths([workDir], workDir), limitOutput(12_000), redactSecrets()],
  });

  const provider = withRetry(
    new OpenAiProvider({ baseUrl: config.baseUrl, apiKey: config.apiKey }),
    { maxAttempts: config.maxAttempts },
  );

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const tracePath = join("data/traces", `chat-${stamp}-${sanitize(sessionId)}.jsonl`);
  await mkdir(join(tracePath, ".."), { recursive: true });

  const log = new EventLog(tracePath);
  const agent = new Agent({
    provider,
    model: config.model,
    log,
    system: SYSTEM_PROMPT,
    tools: pipeline,
    maxSteps: config.maxSteps,
    strict: false,
  });

  return { agent, log, tracePath, createdAt: Date.now() };
}

async function refreshIndex(): Promise<void> {
  try {
    const { index } = await buildIndex("data/traces");
    await writeIndex(index, "data/sessions.json");
  } catch {
    // 索引刷新失败不该影响对话本身
  }
}

function sanitize(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16) || "s";
}

function sumTokens(events: readonly SessionEvent[]): number {
  let n = 0;
  for (const e of events) if (e.t === "llm/response" && e.usage) n += e.usage.totalTokens;
  return n;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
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
