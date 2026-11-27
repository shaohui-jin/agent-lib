/**
 * session-index.ts 测试。
 *
 * 重点：索引只是元数据，正文永远从 jsonl 读。所以断言要确认
 * 「索引里的数字与实际事件一致」，而不是「索引存了正文」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildIndex, readIndex, summarizeSession, writeIndex } from "../../src/trace/session-index.ts";
import type { SessionEvent } from "../../src/trace/events.ts";

/** 造一段两轮对话：第一轮调工具，第二轮直接答 */
function twoTurnEvents(): SessionEvent[] {
  return [
    {
      t: "turn/start",
      turnId: "t1",
      ts: 1000,
      input: { role: "user", content: "这个目录里有几个 test 文件？" },
    },
    { t: "step/start", turnId: "t1", step: 1, ts: 1100 },
    {
      t: "llm/request",
      turnId: "t1",
      step: 1,
      ts: 1200,
      model: "kilo-auto/free",
      messages: [{ role: "user", content: "这个目录里有几个 test 文件？" }],
      tools: [],
    },
    {
      t: "llm/response",
      turnId: "t1",
      step: 1,
      ts: 1300,
      ok: true,
      text: "",
      toolCalls: [{ id: "c1", name: "list_dir", arguments: '{"path":"."}' }],
      usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    },
    {
      t: "tool/call",
      turnId: "t1",
      step: 1,
      ts: 1400,
      callId: "c1",
      name: "list_dir",
      args: { path: "." },
    },
    {
      t: "tool/result",
      turnId: "t1",
      step: 1,
      ts: 1500,
      callId: "c1",
      ok: true,
      output: "共 10 项",
      ms: 13,
    },
    { t: "step/end", turnId: "t1", step: 1, ts: 1600 },
    { t: "step/start", turnId: "t1", step: 2, ts: 1700 },
    {
      t: "llm/request",
      turnId: "t1",
      step: 2,
      ts: 1800,
      model: "kilo-auto/free",
      messages: [],
      tools: [],
    },
    {
      t: "llm/response",
      turnId: "t1",
      step: 2,
      ts: 1900,
      ok: true,
      text: "有 15 个",
      toolCalls: [],
      usage: { promptTokens: 200, completionTokens: 30, totalTokens: 230 },
    },
    { t: "step/end", turnId: "t1", step: 2, ts: 2000 },
    { t: "turn/end", turnId: "t1", ts: 2100, reason: "final" },

    { t: "turn/start", turnId: "t2", ts: 3000, input: { role: "user", content: "我刚才问的什么？" } },
    { t: "step/start", turnId: "t2", step: 1, ts: 3100 },
    {
      t: "llm/request",
      turnId: "t2",
      step: 1,
      ts: 3200,
      model: "kilo-auto/free",
      messages: [],
      tools: [],
    },
    {
      t: "llm/response",
      turnId: "t2",
      step: 1,
      ts: 3300,
      ok: true,
      text: "你问有几个 test 文件",
      toolCalls: [],
      usage: { promptTokens: 300, completionTokens: 10, totalTokens: 310 },
    },
    { t: "step/end", turnId: "t2", step: 1, ts: 3400 },
    { t: "turn/end", turnId: "t2", ts: 3500, reason: "final" },
  ];
}

test("汇总出正确的统计", () => {
  const events = twoTurnEvents();
  const meta = summarizeSession("chat-1", events);

  assert.equal(meta.id, "chat-1");
  assert.equal(meta.turns, 2);
  assert.equal(meta.tools, 1);
  assert.equal(meta.toolFailures, 0);
  assert.equal(meta.events, events.length);
  assert.equal(meta.tokens, 120 + 230 + 310);
  assert.equal(meta.durationMs, 3500 - 1000);
  assert.deepEqual(meta.models, ["kilo-auto/free"]);
  assert.equal(meta.valid, true);
  assert.equal(meta.violations, 0);
});

test("标题取第一轮提问并截断", () => {
  const meta = summarizeSession("x", twoTurnEvents());
  assert.equal(meta.title, "这个目录里有几个 test 文件？");
});

test("标题过长时截断并加省略号", () => {
  const events: SessionEvent[] = [
    {
      t: "turn/start",
      turnId: "t1",
      ts: 1,
      input: { role: "user", content: "很".repeat(60) },
    },
  ];
  const meta = summarizeSession("x", events);
  assert.equal(meta.title.length, 41, "40 字 + 省略号");
  assert.ok(meta.title.endsWith("…"));
});

test("空提问给默认标题", () => {
  const events: SessionEvent[] = [
    { t: "turn/start", turnId: "t1", ts: 1, input: { role: "user", content: "   " } },
  ];
  assert.equal(summarizeSession("x", events).title, "（无标题）");
});

test("工具失败被单独计数", () => {
  const events = twoTurnEvents();
  const idx = events.findIndex((e) => e.t === "tool/result");
  events[idx] = { ...(events[idx] as Extract<SessionEvent, { t: "tool/result" }>), ok: false };

  const meta = summarizeSession("x", events);
  assert.equal(meta.tools, 1);
  assert.equal(meta.toolFailures, 1);
});

test("轮次未闭合时标记为无效", () => {
  const events = twoTurnEvents().filter((e) => e.t !== "turn/end");
  const meta = summarizeSession("x", events);
  assert.equal(meta.valid, false);
  assert.ok(meta.violations > 0);
});

test("孤立 tool/result 被计入违规", () => {
  const events = twoTurnEvents().filter((e) => e.t !== "tool/call");
  const meta = summarizeSession("x", events);
  assert.equal(meta.valid, false);
  assert.ok(meta.violations > 0);
});

test("messages 数与投影结果一致", () => {
  const events = twoTurnEvents();
  const meta = summarizeSession("x", events);
  // Q1 -> assistant(调工具) -> tool -> assistant(答15个) -> Q2 -> assistant(答刚才问的)
  assert.equal(meta.messages, 6);
});

test("createdAt / updatedAt 来自首末事件", () => {
  const meta = summarizeSession("x", twoTurnEvents());
  assert.equal(meta.createdAt, new Date(1000).toISOString());
  assert.equal(meta.updatedAt, new Date(3500).toISOString());
});

/* ---------------- 扫目录 ---------------- */

async function withTraceDir(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "agent-lib-idx-"));
  await mkdir(dir, { recursive: true });
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("扫描多个 jsonl 生成索引", async () => {
  await withTraceDir(async (dir) => {
    const a = twoTurnEvents();
    await writeFile(join(dir, "chat-a.jsonl"), a.map((e) => JSON.stringify(e)).join("\n") + "\n");
    await writeFile(join(dir, "chat-b.jsonl"), JSON.stringify(a[0]!) + "\n");

    const { index, warnings } = await buildIndex(dir);
    assert.deepEqual(warnings, []);
    assert.equal(index.sessions.length, 2);
    // 新的在前
    assert.equal(index.sessions[0]!.id.length > 0, true);
  });
});

test("目录不存在时返回空索引而不抛错", async () => {
  const { index, warnings } = await buildIndex("不存在的目录");
  assert.deepEqual(index.sessions, []);
  assert.deepEqual(warnings, []);
});

test("损坏文件被跳过并给出警告，不影响其它文件", async () => {
  await withTraceDir(async (dir) => {
    await writeFile(join(dir, "good.jsonl"), JSON.stringify(twoTurnEvents()[0]!) + "\n");
    await writeFile(join(dir, "bad.jsonl"), "这不是 JSON\n");

    const { index, warnings } = await buildIndex(dir);
    assert.equal(index.sessions.length, 1, "好文件仍被收录");
    assert.equal(index.sessions[0]!.id, "good");
    assert.ok(warnings.length > 0, "坏文件要有警告");
  });
});

test("空文件被跳过", async () => {
  await withTraceDir(async (dir) => {
    await writeFile(join(dir, "empty.jsonl"), "");
    const { index, warnings } = await buildIndex(dir);
    assert.deepEqual(index.sessions, []);
    assert.ok(warnings.some((w) => w.includes("没有可解析的事件")));
  });
});

test("非 jsonl 文件被忽略", async () => {
  await withTraceDir(async (dir) => {
    await writeFile(join(dir, "notes.txt"), "忽略我");
    await writeFile(join(dir, "real.jsonl"), JSON.stringify(twoTurnEvents()[0]!) + "\n");

    const { index } = await buildIndex(dir);
    assert.equal(index.sessions.length, 1);
  });
});

/* ---------------- 读写索引 ---------------- */

test("写入后能读回", async () => {
  await withTraceDir(async (dir) => {
    const path = join(dir, "sessions.json");
    const index = { generatedAt: "2026-11-27T00:00:00Z", sessions: [summarizeSession("a", twoTurnEvents())] };
    await writeIndex(index, path);

    const back = await readIndex(path);
    assert.equal(back.sessions.length, 1);
    assert.equal(back.sessions[0]!.id, "a");
  });
});

test("索引文件不存在时返回空结构", async () => {
  const back = await readIndex("根本不存在.json");
  assert.deepEqual(back.sessions, []);
});

test("索引是 2 空格缩进（可读 diff）", async () => {
  await withTraceDir(async (dir) => {
    const path = join(dir, "s.json");
    await writeIndex({ generatedAt: "t", sessions: [] }, path);
    const { readFile } = await import("node:fs/promises");
    const raw = await readFile(path, "utf8");
    assert.ok(raw.includes('  "generatedAt"'), "应带缩进");
    assert.ok(raw.endsWith("\n"), "末尾应有换行");
  });
});
