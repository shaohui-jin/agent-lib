/**
 * 重放一个 trace 文件：不重新调用模型，只把记录过的事件按时间顺序读出来。
 *
 * 这是「日志即事实源」最直接的可视化——你看到的对话就是从这份文件
 * 推导出来的，不是另存的一份聊天记录。
 *
 * 用法：
 *   node scripts/tools/show-trace.ts traces/chat-xxx.jsonl
 *   node scripts/tools/show-trace.ts traces/chat-xxx.jsonl --json    # 打印原始事件
 *   node scripts/tools/show-trace.ts traces/chat-xxx.jsonl --stats   # 只看统计
 */

import { resolve } from "node:path";
import { EventLog } from "../../src/trace/log.ts";
import { deriveMessages, validate } from "../../src/trace/project.ts";
import type { SessionEvent } from "../../src/trace/events.ts";

const argv = process.argv.slice(2);
const file = argv.find((a) => !a.startsWith("--"));
const asJson = argv.includes("--json");
const statsOnly = argv.includes("--stats");

if (!file) {
  console.error(`用法：node scripts/tools/show-trace.ts <trace.jsonl> [--json] [--stats]`);
  process.exit(1);
}

const path = resolve(file);
const log = new EventLog(path);
const { events, warnings } = await log.read();

if (events.length === 0 && warnings.length === 0) {
  console.error(`文件不存在或为空：${path}`);
  process.exit(1);
}

if (asJson) {
  for (const ev of events) console.log(JSON.stringify(ev));
  process.exit(0);
}

const meta = collectMeta(events);

console.log("");
console.log("Trace 重放");
console.log("─".repeat(72));
console.log(`  文件    ${path}`);
console.log(`  事件    ${events.length} 条`);
if (meta.turns > 0) console.log(`  轮次    ${meta.turns}`);
if (meta.models.size > 0) console.log(`  模型    ${[...meta.models].join(", ")}`);
console.log(`  tokens  ${meta.tokens}`);
console.log(`  工具    ${meta.toolCalls} 次调用，${meta.toolFailures} 次失败`);
console.log(`  耗时    ${(meta.durationMs / 1000).toFixed(1)}s`);
console.log("─".repeat(72));

if (warnings.length > 0) {
  console.log("");
  console.log("读取警告：");
  for (const w of warnings) console.log(`  ${w}`);
}

if (!statsOnly) {
  console.log("");
  console.log("对话（由事件投影得出，非另存的聊天记录）");
  console.log("─".repeat(72));

  const messages = deriveMessages(events);
  for (const m of messages) {
    const label = m.role.padEnd(9);
    let body = "";
    if (m.role === "assistant") {
      const parts: string[] = [];
      if (m.content) parts.push(m.content);
      for (const c of m.toolCalls ?? []) parts.push(`[调用 ${c.name}(${c.arguments})]`);
      body = parts.join(" ");
    } else if (m.role === "tool") {
      body = `[${m.toolCallId}] ${m.content}`;
    } else if (typeof m.content === "string") {
      body = m.content;
    } else {
      body = JSON.stringify(m.content);
    }
    console.log(`${label} ${body.replace(/\s+/g, " ").slice(0, 200)}`);
  }

  console.log("");
  console.log("工具执行明细");
  console.log("─".repeat(72));
  const results = events.filter(
    (e): e is Extract<SessionEvent, { t: "tool/result" }> => e.t === "tool/result",
  );
  if (results.length === 0) {
    console.log("  （本轮没有工具调用）");
  } else {
    for (const r of results) {
      const mark = r.ok ? "✓" : "✗";
      console.log(`  ${mark} ${r.ms}ms  ${r.output.replace(/\s+/g, " ").slice(0, 140)}`);
    }
  }
}

console.log("");
console.log("不变量校验");
console.log("─".repeat(72));
const violations = validate(events);
if (violations.length === 0) {
  console.log("  全部通过：轮次配对、工具结果对齐、投影等于请求");
} else {
  for (const v of violations) {
    console.log(`  ✗ [${v.rule}] ${v.message}`);
  }
  process.exitCode = 1;
}
console.log("");

function collectMeta(events: readonly SessionEvent[]): {
  turns: number;
  models: Set<string>;
  tokens: number;
  toolCalls: number;
  toolFailures: number;
  durationMs: number;
} {
  const models = new Set<string>();
  let tokens = 0;
  let toolCalls = 0;
  let toolFailures = 0;
  let turns = 0;
  let first = 0;
  let last = 0;

  for (const e of events) {
    if (e.ts > 0) {
      if (first === 0) first = e.ts;
      last = e.ts;
    }
    switch (e.t) {
      case "turn/start":
        turns += 1;
        break;
      case "llm/request":
        models.add(e.model);
        break;
      case "llm/response":
        if (e.usage) tokens += e.usage.totalTokens;
        break;
      case "tool/call":
        toolCalls += 1;
        break;
      case "tool/result":
        if (!e.ok) toolFailures += 1;
        break;
      default:
        break;
    }
  }

  return {
    turns,
    models,
    tokens,
    toolCalls,
    toolFailures,
    durationMs: last > first ? last - first : 0,
  };
}
