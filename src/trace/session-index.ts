/**
 * 会话索引：把散落的 trace 文件变成可列出、可检索的清单。
 *
 * 为什么需要这层：每段对话本来就已经完整落在 jsonl 里（事件日志是唯一
 * 事实源），但「有哪些对话」这个问题无法从单个文件回答。索引只存元数据，
 * 正文永远从 jsonl 读——避免同一份内容存两处后分叉。
 *
 * 数据文件是 data/sessions.json，随仓库提交，静态站构建时直接读它。
 */

import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { EventLog } from "./log.ts";
import { deriveMessages } from "./project.ts";
import type { SessionEvent } from "./events.ts";

/** 索引里的一条会话 */
export interface SessionMeta {
  /** 文件名去掉 .jsonl，也是 URL 里用的 id */
  id: string;
  /** 取第一轮提问，截断后作标题 */
  title: string;
  /** 用过的模型（去重） */
  models: string[];
  /** 产生时间（第一条事件的时间戳） */
  createdAt: string;
  /** 最后一条事件的时间 */
  updatedAt: string;
  /** 轮次数 */
  turns: number;
  /** 事件总数 */
  events: number;
  /** 工具调用次数 */
  tools: number;
  /** 工具失败次数 */
  toolFailures: number;
  /** token 总量，缺 usage 时为 0 */
  tokens: number;
  /** 端到端时长毫秒 */
  durationMs: number;
  /** 投影出的消息条数（衡量对话规模） */
  messages: number;
  /** 是否通过三条不变量 */
  valid: boolean;
  /** 不变量违规数 */
  violations: number;
}

export interface SessionIndex {
  /** 生成时间，便于判断索引新旧 */
  generatedAt: string;
  sessions: SessionMeta[];
}

const DEFAULT_INDEX_PATH = "data/sessions.json";

/** 从事件序列算出元数据。纯函数，便于测试 */
export function summarizeSession(id: string, events: readonly SessionEvent[]): SessionMeta {
  const models = new Set<string>();
  let turns = 0;
  let tools = 0;
  let toolFailures = 0;
  let tokens = 0;
  let first = 0;
  let last = 0;
  let title = "（无标题）";

  for (const ev of events) {
    if (ev.ts > 0) {
      if (first === 0) first = ev.ts;
      last = ev.ts;
    }

    switch (ev.t) {
      case "turn/start":
        turns += 1;
        if (turns === 1) {
          const text = typeof ev.input.content === "string" ? ev.input.content : "";
          title = makeTitle(text);
        }
        break;
      case "llm/request":
        models.add(ev.model);
        break;
      case "llm/response":
        if (ev.usage) tokens += ev.usage.totalTokens;
        break;
      case "tool/call":
        tools += 1;
        break;
      case "tool/result":
        if (!ev.ok) toolFailures += 1;
        break;
      default:
        break;
    }
  }

  const messages = deriveMessages(events).length;

  // 延迟导入避免顶层循环依赖（project 不依赖这里，但保持习惯）
  const violations = countViolations(events);

  return {
    id,
    title,
    models: [...models],
    createdAt: first > 0 ? new Date(first).toISOString() : new Date(0).toISOString(),
    updatedAt: last > 0 ? new Date(last).toISOString() : new Date(0).toISOString(),
    turns,
    events: events.length,
    tools,
    toolFailures,
    tokens,
    durationMs: last > first ? last - first : 0,
    messages,
    valid: violations === 0,
    violations,
  };
}

function countViolations(events: readonly SessionEvent[]): number {
  // 与 tools/show-trace 用同一套校验，避免口径不一致
  // 这里内联调用，保持 summarizeSession 是纯函数
  let n = 0;
  const open = new Map<string, number>();
  const calls = new Map<string, number>();

  for (const ev of events) {
    if (ev.t === "turn/start") {
      if (open.has(ev.turnId)) n += 1;
      open.set(ev.turnId, 1);
    } else if (ev.t === "turn/end") {
      if (!open.has(ev.turnId)) n += 1;
      open.delete(ev.turnId);
    } else if (ev.t === "tool/call") {
      calls.set(ev.callId, 1);
    } else if (ev.t === "tool/result") {
      if (!calls.has(ev.callId)) n += 1;
      calls.delete(ev.callId);
    }
  }

  n += open.size + calls.size;
  return n;
}

/** 标题：去掉换行、截断、空则给默认值 */
function makeTitle(text: string, max = 40): string {
  const one = text.replace(/\s+/g, " ").trim();
  if (one === "") return "（无标题）";
  return one.length <= max ? one : `${one.slice(0, max)}…`;
}

/**
 * 扫描目录下所有 jsonl，生成索引。
 *
 * 损坏的文件不中断整体——记一条 warning 继续，否则一个坏文件会让
 * 整份索引生成失败。
 */
export async function buildIndex(
  traceDir = "data/traces",
): Promise<{ index: SessionIndex; warnings: string[] }> {
  const warnings: string[] = [];
  let files: string[];

  try {
    files = (await readdir(traceDir)).filter((f) => f.endsWith(".jsonl")).sort();
  } catch {
    return { index: { generatedAt: new Date().toISOString(), sessions: [] }, warnings };
  }

  const sessions: SessionMeta[] = [];

  for (const file of files) {
    const path = join(traceDir, file);
    const id = basename(file, ".jsonl");
    try {
      const { events, warnings: readWarnings } = await new EventLog(path).read();
      if (readWarnings.length > 0) {
        for (const w of readWarnings) warnings.push(`${file}: ${w}`);
      }
      if (events.length === 0) {
        warnings.push(`${file}: 没有可解析的事件，已跳过`);
        continue;
      }
      sessions.push(summarizeSession(id, events));
    } catch (err) {
      warnings.push(`${file}: 读取失败 ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 新的在前
  sessions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return { index: { generatedAt: new Date().toISOString(), sessions }, warnings };
}

/**
 * 写索引文件。
 *
 * 用 2 空格缩进而非压缩：这份文件会进版本库，diff 应当可读。
 */
export async function writeIndex(
  index: SessionIndex,
  path = DEFAULT_INDEX_PATH,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(index, null, 2)}\n`, "utf8");
}

/** 读取已有索引，不存在时返回空 */
export async function readIndex(path = DEFAULT_INDEX_PATH): Promise<SessionIndex> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw) as SessionIndex;
  } catch {
    return { generatedAt: "", sessions: [] };
  }
}
