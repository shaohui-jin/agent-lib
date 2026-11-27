/**
 * 多轮对话测试。
 *
 * 这是之前测试的盲区：所有用例都是单轮 run()，因此「第二次 run 会不会
 * 丢掉第一轮历史」这个问题从未被验证。实际上原来确实会丢——agents.ts
 * 里 events 是局部数组，每次 run 都从空开始。
 *
 * 每条断言都对应一个具体会坏的地方。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../../src/core/agent.ts";
import { FakeProvider, type StepScript } from "../../src/core/fake-provider.ts";
import { ToolRegistry, defineTool } from "../../src/core/registry.ts";
import { EventLog } from "../../src/trace/log.ts";
import { checkProjectionMatchesRequests, checkTurnPairing, validate } from "../../src/trace/project.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "agent-lib-multiturn-"));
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
  strict?: boolean;
}): { agent: Agent; provider: FakeProvider } {
  const provider = new FakeProvider({ script: opts.script });
  const agent = new Agent({
    provider,
    model: "test-model",
    log: opts.log,
    system: "你是助手",
    ...(opts.tools ? { tools: opts.tools } : {}),
    strict: opts.strict ?? true,
  });
  return { agent, provider };
}

test("第二轮请求包含第一轮的 user 与 assistant", async () => {
  await withTempDir(async (dir) => {
    const { agent, provider } = makeAgent({
      script: [
        { kind: "text", text: "第一轮回答" },
        { kind: "text", text: "第二轮回答" },
      ],
      log: new EventLog(join(dir, "trace.jsonl")),
    });

    await agent.run({ input: "第一个问题" });
    await agent.run({ input: "第二个问题" });

    const second = provider.requests[1]!;
    const roles = second.messages.map((m) => m.role);

    // system + 第一轮 user + 第一轮 assistant + 第二轮 user
    assert.deepEqual(roles, ["system", "user", "assistant", "user"]);

    const texts = second.messages.map((m) => ("content" in m ? m.content : ""));
    assert.ok(texts.includes("第一个问题"), "第一轮的提问必须还在");
    assert.ok(texts.includes("第一轮回答"), "第一轮的回答必须还在");
    assert.ok(texts.includes("第二个问题"), "第二轮提问必须在末尾");
  });
});

test("第三轮的 messages 长度持续增长", async () => {
  await withTempDir(async (dir) => {
    const { agent, provider } = makeAgent({
      script: [
        { kind: "text", text: "A1" },
        { kind: "text", text: "A2" },
        { kind: "text", text: "A3" },
      ],
      log: new EventLog(join(dir, "trace.jsonl")),
    });

    await agent.run({ input: "Q1" });
    await agent.run({ input: "Q2" });
    await agent.run({ input: "Q3" });

    const lengths = provider.requests.map((r) => r.messages.length);
    // 1: system+Q1 = 2；2: +A1+Q2 = 4；3: +A2+Q3 = 6
    assert.deepEqual(lengths, [2, 4, 6], `实际：${lengths.join(",")}`);
  });
});

test("第二轮的 turnId 不与第一轮重复", async () => {
  await withTempDir(async (dir) => {
    const { agent } = makeAgent({
      script: [
        { kind: "text", text: "A" },
        { kind: "text", text: "B" },
      ],
      log: new EventLog(join(dir, "trace.jsonl")),
    });

    const r1 = await agent.run({ input: "Q1" });
    const r2 = await agent.run({ input: "Q2" });

    assert.notEqual(r1.turnId, r2.turnId, "两轮的 turnId 必须不同");
  });
});

test("两轮后日志仍通过全部不变量", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "trace.jsonl");
    const log = new EventLog(path);
    const { agent } = makeAgent({
      script: [
        { kind: "text", text: "A1" },
        { kind: "text", text: "A2" },
      ],
      log,
    });

    await agent.run({ input: "Q1" });
    await agent.run({ input: "Q2" });
    await log.flush();

    const { events, warnings } = await new EventLog(path).read();
    assert.deepEqual(warnings, []);
    assert.deepEqual(checkTurnPairing(events), [], "轮次必须配对且无重复");
    assert.deepEqual(checkProjectionMatchesRequests(events), [], "每次请求都必须等于投影");
    assert.deepEqual(validate(events), []);
  });
});

test("RunResult.events 只含本轮事件，不含历史", async () => {
  await withTempDir(async (dir) => {
    const { agent } = makeAgent({
      script: [
        { kind: "text", text: "A1" },
        { kind: "text", text: "A2" },
      ],
      log: new EventLog(join(dir, "trace.jsonl")),
    });

    const r1 = await agent.run({ input: "Q1" });
    const r2 = await agent.run({ input: "Q2" });

    // 两轮事件数应相同（单步），而不是第二轮翻倍
    assert.equal(r1.events.length, r2.events.length, "第二轮不该带上第一轮的事件");
    assert.equal(r1.events.filter((e) => e.t === "turn/start").length, 1);
    assert.equal(r2.events.filter((e) => e.t === "turn/start").length, 1);
  });
});

test("history() 返回全部轮次", async () => {
  await withTempDir(async (dir) => {
    const { agent } = makeAgent({
      script: [
        { kind: "text", text: "A1" },
        { kind: "text", text: "A2" },
      ],
      log: new EventLog(join(dir, "trace.jsonl")),
    });

    await agent.run({ input: "Q1" });
    await agent.run({ input: "Q2" });

    const history = await agent.history();
    const turnStarts = history.filter((e) => e.t === "turn/start");
    assert.equal(turnStarts.length, 2, "历史里应有两次轮次开始");
  });
});

test("多轮下工具调用结果也保留在后续请求里", async () => {
  await withTempDir(async (dir) => {
    const tools = new ToolRegistry().register(
      defineTool({
        name: "read_file",
        description: "读文件",
        parameters: { type: "object" },
        parse: (raw) => raw as { path: string },
        execute: async () => "文件内容 XYZ",
      }),
    );

    const { agent, provider } = makeAgent({
      script: [
        // 第一轮：调工具再作答
        { kind: "tools", calls: [{ id: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }] },
        { kind: "text", text: "第一轮看到了 XYZ" },
        // 第二轮：直接作答
        { kind: "text", text: "第二轮回答" },
      ],
      log: new EventLog(join(dir, "trace.jsonl")),
      tools,
    });

    await agent.run({ input: "读 a.ts" });
    await agent.run({ input: "刚才读到了什么？" });

    // 第二轮的请求里应包含第一轮的 tool 消息
    const secondTurnRequest = provider.requests[2]!;
    const toolMsgs = secondTurnRequest.messages.filter((m) => m.role === "tool");
    assert.equal(toolMsgs.length, 1, "第一轮的工具结果必须保留");
    if (toolMsgs[0]!.role === "tool") {
      assert.match(toolMsgs[0]!.content, /XYZ/);
    }
  });
});

test("新建 Agent 用同一日志文件能接上已有历史", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "trace.jsonl");

    // 第一个 Agent 跑一轮
    const first = makeAgent({
      script: [{ kind: "text", text: "来自第一个 Agent" }],
      log: new EventLog(path),
    });
    await first.agent.run({ input: "问题一" });
    await new EventLog(path).flush();

    // 换一个全新的 Agent 实例，仍指向同一日志
    const second = makeAgent({
      script: [{ kind: "text", text: "来自第二个 Agent" }],
      log: new EventLog(path),
    });
    await second.agent.run({ input: "问题二" });

    const req = second.provider.requests[0]!;
    const texts = req.messages.map((m) => ("content" in m ? m.content : ""));
    assert.ok(texts.includes("问题一"), "新实例也要能读到旧历史");
    assert.ok(texts.includes("来自第一个 Agent"));
  });
});

test("中途失败的一轮不污染下一轮的历史", async () => {
  await withTempDir(async (dir) => {
    const { agent, provider } = makeAgent({
      script: [
        { kind: "text", text: "A1" },
        { kind: "error", error: new Error("上游炸了") },
        { kind: "text", text: "A3" },
      ],
      log: new EventLog(join(dir, "trace.jsonl")),
    });

    await agent.run({ input: "Q1" });
    const r2 = await agent.run({ input: "Q2" });
    assert.equal(r2.reason, "error");

    const r3 = await agent.run({ input: "Q3" });
    assert.equal(r3.reason, "final");

    // 第三次请求：system + Q1 + A1 + Q3（失败那轮的 response 不投影）
    const req3 = provider.requests[2]!;
    const roles = req3.messages.map((m) => m.role);
    assert.deepEqual(roles, ["system", "user", "assistant", "user"]);
    const texts = req3.messages.map((m) => ("content" in m ? m.content : ""));
    assert.ok(!texts.some((t) => t === ""), "不该留下空的 assistant 消息");
  });
});
