/**
 * 流式增量测试。
 *
 * 重点验证三件事：
 * - onDelta 收到的增量拼接后等于最终文本（不多不少）
 * - 不传 onDelta 时行为与之前完全一致（向后兼容）
 * - 有工具调用时，增量仍然只对应文字部分
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type StreamDelta } from "../../src/core/agent.ts";
import { FakeProvider, type StepScript } from "../../src/core/fake-provider.ts";
import { ToolRegistry, defineTool } from "../../src/core/registry.ts";
import { EventLog } from "../../src/trace/log.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "agent-lib-stream-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeAgent(opts: {
  script: StepScript[];
  log: EventLog;
  tools?: ToolRegistry;
}): { agent: Agent; provider: FakeProvider } {
  const provider = new FakeProvider({ script: opts.script });
  const agent = new Agent({
    provider,
    model: "test-model",
    log: opts.log,
    system: "你是助手",
    ...(opts.tools ? { tools: opts.tools } : {}),
  });
  return { agent, provider };
}

/** 收集 text 类增量并拼接 */
function textOf(deltas: StreamDelta[]): string {
  return deltas
    .filter((d): d is { kind: "text"; delta: string } => d.kind === "text")
    .map((d) => d.delta)
    .join("");
}

test("onDelta 收到的文本拼接后等于最终文本", async () => {
  await withTempDir(async (dir) => {
    const answer = "这是一段比较长的回答，会被切分成多个小块流式返回。";
    const { agent } = makeAgent({
      script: [{ kind: "text", text: answer }],
      log: new EventLog(join(dir, "t.jsonl")),
    });

    const deltas: StreamDelta[] = [];
    const result = await agent.run({
      input: "问题",
      onDelta: (d) => deltas.push(d),
    });

    assert.equal(result.text, answer);
    assert.equal(textOf(deltas), answer, "增量拼接必须等于最终文本");
  });
});

test("确实分了多块，而不是一次性给全文", async () => {
  await withTempDir(async (dir) => {
    const answer = "一二三四五六七八九十".repeat(3);
    const { agent } = makeAgent({
      script: [{ kind: "text", text: answer }],
      log: new EventLog(join(dir, "t.jsonl")),
    });

    const deltas: StreamDelta[] = [];
    await agent.run({ input: "问题", onDelta: (d) => deltas.push(d) });

    assert.ok(deltas.length > 1, `应该有多块增量，实际 ${deltas.length} 块`);
  });
});

test("reasoning 也通过 onDelta 转发", async () => {
  await withTempDir(async (dir) => {
    const { agent } = makeAgent({
      script: [{ kind: "text", text: "答案", reasoning: "先想一想" }],
      log: new EventLog(join(dir, "t.jsonl")),
    });

    const deltas: StreamDelta[] = [];
    await agent.run({ input: "问题", onDelta: (d) => deltas.push(d) });

    const reasoning = deltas
      .filter((d): d is { kind: "reasoning"; delta: string } => d.kind === "reasoning")
      .map((d) => d.delta)
      .join("");
    assert.equal(reasoning, "先想一想");
  });
});

test("不传 onDelta 时行为不变（向后兼容）", async () => {
  await withTempDir(async (dir) => {
    const { agent } = makeAgent({
      script: [{ kind: "text", text: "答案" }],
      log: new EventLog(join(dir, "t.jsonl")),
    });

    const result = await agent.run({ input: "问题" });
    assert.equal(result.text, "答案");
    assert.equal(result.reason, "final");
  });
});

test("有工具调用时，文字增量只对应文字部分", async () => {
  await withTempDir(async (dir) => {
    const tools = new ToolRegistry().register(
      defineTool({
        name: "read_file",
        description: "读文件",
        parameters: { type: "object" },
        parse: (raw) => raw as { path: string },
        execute: async () => "文件内容",
      }),
    );

    const { agent } = makeAgent({
      script: [
        { kind: "tools", calls: [{ id: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }] },
        { kind: "text", text: "读到了内容" },
      ],
      log: new EventLog(join(dir, "t.jsonl")),
      tools,
    });

    const deltas: StreamDelta[] = [];
    const result = await agent.run({ input: "读 a.ts", onDelta: (d) => deltas.push(d) });

    assert.equal(result.text, "读到了内容");
    // 只有第二步有文字，第一步是纯工具调用
    assert.equal(textOf(deltas), "读到了内容");
  });
});

test("onDelta 抛错不会中断主流程", async () => {
  await withTempDir(async (dir) => {
    const { agent } = makeAgent({
      script: [{ kind: "text", text: "答案" }],
      log: new EventLog(join(dir, "t.jsonl")),
    });

    /*
     * 展示层出问题不该让 Agent 跑不完——流式输出是锦上添花，
     * UI 坏了，回答本身仍然应该完成并落盘。
     */
    let calls = 0;
    const result = await agent.run({
      input: "问题",
      onDelta: () => {
        calls += 1;
        throw new Error("展示层坏了");
      },
    });

    assert.equal(result.text, "答案", "主流程必须仍然完成");
    assert.equal(result.reason, "final");
    assert.ok(calls > 0, "回调确实被调用过");
  });
});

test("多轮对话每轮都收到自己的增量", async () => {
  await withTempDir(async (dir) => {
    const log = new EventLog(join(dir, "t.jsonl"));
    const { agent } = makeAgent({
      script: [
        { kind: "text", text: "第一轮" },
        { kind: "text", text: "第二轮" },
      ],
      log,
    });

    const first: StreamDelta[] = [];
    await agent.run({ input: "Q1", onDelta: (d) => first.push(d) });

    const second: StreamDelta[] = [];
    await agent.run({ input: "Q2", onDelta: (d) => second.push(d) });

    assert.equal(textOf(first), "第一轮");
    assert.equal(textOf(second), "第二轮");
  });
});
