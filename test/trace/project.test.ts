/**
 * project.ts 的测试。
 *
 * 重点不是「正常情况能投影出消息」，而是**三条不变量真的能抓到错误**。
 * 一个永远返回空数组的校验器比没有校验器更糟——它给人虚假的安全感。
 * 所以每个 check 函数都有「正例」和「故意弄坏的反例」两组测试。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Message, ToolCall } from "../../src/core/messages.ts";
import type { SessionEvent } from "../../src/trace/events.ts";
import {
  checkProjectionMatchesRequests,
  checkToolResultAlignment,
  checkTurnPairing,
  deriveMessages,
  describeMessages,
  validate,
} from "../../src/trace/project.ts";

/** 构造一段完整的一轮：用户提问 -> 模型调工具 -> 工具返回 -> 模型作答 */
function buildHappyTurn(): SessionEvent[] {
  const userMsg: Message = { role: "user", content: "读一下 a.ts" };
  const sys: Message = { role: "system", content: "你是助手" };
  const call: ToolCall = { id: "call_1", name: "read_file", arguments: '{"path":"a.ts"}' };

  const evs: SessionEvent[] = [];
  let i = 0;
  const ts = () => (i += 1);

  evs.push({ t: "turn/start", turnId: "t1", ts: ts(), input: { role: "user", content: "读一下 a.ts" } });
  evs.push({ t: "step/start", turnId: "t1", step: 1, ts: ts() });

  // 第 1 次请求：只有 system + user
  evs.push({
    t: "llm/request",
    turnId: "t1",
    step: 1,
    ts: ts(),
    model: "test-model",
    messages: [sys, userMsg],
    tools: [],
  });
  evs.push({
    t: "llm/response",
    turnId: "t1",
    step: 1,
    ts: ts(),
    ok: true,
    text: "",
    toolCalls: [call],
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  });

  evs.push({
    t: "tool/call",
    turnId: "t1",
    step: 1,
    ts: ts(),
    callId: "call_1",
    name: "read_file",
    args: { path: "a.ts" },
  });
  evs.push({
    t: "tool/result",
    turnId: "t1",
    step: 1,
    ts: ts(),
    callId: "call_1",
    ok: true,
    output: "export const a = 1;",
    ms: 3,
  });
  evs.push({ t: "step/end", turnId: "t1", step: 1, ts: ts() });

  evs.push({ t: "step/start", turnId: "t1", step: 2, ts: ts() });

  // 第 2 次请求：system + user + assistant(带 toolCalls) + tool
  evs.push({
    t: "llm/request",
    turnId: "t1",
    step: 2,
    ts: ts(),
    model: "test-model",
    messages: [
      sys,
      userMsg,
      { role: "assistant", content: "", toolCalls: [call] },
      { role: "tool", toolCallId: "call_1", content: "export const a = 1;" },
    ],
    tools: [],
  });
  evs.push({
    t: "llm/response",
    turnId: "t1",
    step: 2,
    ts: ts(),
    ok: true,
    text: "a.ts 里只有一个常量。",
    toolCalls: [],
  });
  evs.push({ t: "step/end", turnId: "t1", step: 2, ts: ts() });
  evs.push({ t: "turn/end", turnId: "t1", ts: ts(), reason: "final" });

  return evs;
}

test("投影出正确的消息序列", () => {
  const events = buildHappyTurn();
  const messages = deriveMessages(events, { system: "你是助手" });

  // system + user + assistant(调工具) + tool(结果) + assistant(最终回答) = 5
  assert.equal(messages.length, 5);
  assert.deepEqual(messages[0], { role: "system", content: "你是助手" });
  assert.deepEqual(messages[1], { role: "user", content: "读一下 a.ts" });
  assert.equal(messages[2]!.role, "assistant");
  assert.deepEqual(messages[3], {
    role: "tool",
    toolCallId: "call_1",
    content: "export const a = 1;",
  });
  assert.deepEqual(messages[4], {
    role: "assistant",
    content: "a.ts 里只有一个常量。",
  });
});

test("不传 system 时不投影 system 消息", () => {
  const messages = deriveMessages(buildHappyTurn());
  assert.equal(messages[0]!.role, "user");
});

test("控制流事件不出现在投影里", () => {
  const messages = deriveMessages(buildHappyTurn(), { system: "你是助手" });
  for (const m of messages) {
    assert.equal(
      m.role === "system" || m.role === "user" || m.role === "assistant" || m.role === "tool",
      true,
    );
  }
  // 两步各一次 llm/request，但控制流事件都不该出现：
  // system + user + assistant + tool + assistant = 5
  assert.equal(messages.length, 5);
});

test("失败的响应不进入历史", () => {
  const events = buildHappyTurn();
  // 插入一条失败响应，模型不该看到它
  events.splice(5, 0, {
    t: "llm/response",
    turnId: "t1",
    step: 1,
    ts: 99,
    ok: false,
    text: "",
    toolCalls: [],
    error: "rate limited",
  });

  const messages = deriveMessages(events, { system: "你是助手" });
  // 仍然是 5 条，失败响应被跳过
  assert.equal(messages.length, 5);
  // 助手消息恰有两条：一条调工具（content 为空）、一条最终作答
  const assistants = messages.filter((m) => m.role === "assistant");
  assert.equal(assistants.length, 2, "失败响应不该额外产出 assistant 消息");
  assert.equal(assistants[1]!.content, "a.ts 里只有一个常量。");
});

test("describeMessages 给出来源下标", () => {
  const events = buildHappyTurn();
  const projected = describeMessages(events, { system: "你是助手" });

  assert.equal(projected[0]!.fromIndex, -1); // system
  assert.equal(projected[1]!.fromIndex, 0); // turn/start
  assert.equal(events[projected[1]!.fromIndex]!.t, "turn/start");

  const toolMsg = projected.find((p) => p.message.role === "tool")!;
  assert.equal(events[toolMsg.fromIndex]!.t, "tool/result");
});

test("reasoning 被透传到 assistant 消息", () => {
  const events: SessionEvent[] = [
    { t: "turn/start", turnId: "t1", ts: 1, input: { role: "user", content: "q" } },
    {
      t: "llm/response",
      turnId: "t1",
      step: 1,
      ts: 2,
      ok: true,
      text: "答案",
      toolCalls: [],
      reasoning: "先想一下",
    },
  ];
  const messages = deriveMessages(events);
  const assistant = messages[1]!;
  assert.equal(assistant.role, "assistant");
  if (assistant.role === "assistant") assert.equal(assistant.reasoning, "先想一下");
});

/* ---------------- 不变量 1：轮次配对 ---------------- */

test("checkTurnPairing：正常轮次无违规", () => {
  assert.deepEqual(checkTurnPairing(buildHappyTurn()), []);
});

test("checkTurnPairing：未闭合的轮次被抓到", () => {
  const events = buildHappyTurn();
  events.pop(); // 去掉 turn/end
  const v = checkTurnPairing(events);
  assert.equal(v.length, 1);
  assert.equal(v[0]!.rule, "pairing");
  assert.match(v[0]!.message, /未闭合/);
});

test("checkTurnPairing：有结束无开始被抓到", () => {
  const events: SessionEvent[] = [{ t: "turn/end", turnId: "ghost", ts: 1, reason: "final" }];
  const v = checkTurnPairing(events);
  assert.equal(v.length, 1);
  assert.match(v[0]!.message, /有结束无开始/);
});

/* ---------------- 不变量 2：工具结果对齐 ---------------- */

test("checkToolResultAlignment：正常配对无违规", () => {
  assert.deepEqual(checkToolResultAlignment(buildHappyTurn()), []);
});

test("checkToolResultAlignment：缺少 result 被抓到", () => {
  const events = buildHappyTurn().filter((e) => e.t !== "tool/result");
  const v = checkToolResultAlignment(events);
  assert.equal(v.length, 1);
  assert.equal(v[0]!.rule, "result-alignment");
  assert.match(v[0]!.message, /缺少 result/);
});

test("checkToolResultAlignment：孤立 result 被抓到", () => {
  const events = buildHappyTurn().filter((e) => e.t !== "tool/call");
  const v = checkToolResultAlignment(events);
  assert.equal(v.length, 1);
  assert.match(v[0]!.message, /找不到对应的 call/);
});

test("checkToolResultAlignment：失败的结果也算配对", () => {
  // 关键：工具失败时仍要落 tool/result（ok=false），否则模型看到残缺历史
  const events = buildHappyTurn();
  const idx = events.findIndex((e) => e.t === "tool/result");
  events[idx] = {
    ...(events[idx] as Extract<SessionEvent, { t: "tool/result" }>),
    ok: false,
    output: "Error: file not found",
  };
  assert.deepEqual(checkToolResultAlignment(events), []);
});

/* ---------------- 不变量 3：投影 == 请求 ---------------- */

test("checkProjectionMatchesRequests：一致的日志无违规", () => {
  assert.deepEqual(checkProjectionMatchesRequests(buildHappyTurn()), []);
});

test("checkProjectionMatchesRequests：请求被篡改时能抓到", () => {
  const events = buildHappyTurn();
  const reqIdx = events.findIndex((e) => e.t === "llm/request" && e.step === 2);
  const req = events[reqIdx] as Extract<SessionEvent, { t: "llm/request" }>;
  // 篡改请求里的 tool 结果内容，投影出来的却是原文
  events[reqIdx] = {
    ...req,
    messages: req.messages.map((m) =>
      m.role === "tool" ? { ...m, content: "被偷偷改过" } : m,
    ),
  };

  const v = checkProjectionMatchesRequests(events);
  assert.equal(v.length, 1, "篡改必须被抓到");
  assert.equal(v[0]!.rule, "projection");
  assert.match(v[0]!.message, /content 不同/);
});

test("checkProjectionMatchesRequests：漏记事件时能抓到", () => {
  const events = buildHappyTurn();
  // 删掉 tool/result：请求里还有那条 tool 消息，但投影就少了一条
  const idx = events.findIndex((e) => e.t === "tool/result");
  events.splice(idx, 1);

  const v = checkProjectionMatchesRequests(events);
  assert.ok(v.length >= 1, "漏记事件必须被抓到");
  assert.equal(v[0]!.rule, "projection");
  assert.match(v[0]!.message, /条消息/);
});

test("checkProjectionMatchesRequests：toolCalls 差异能定位到具体字段", () => {
  const events = buildHappyTurn();
  const reqIdx = events.findIndex((e) => e.t === "llm/request" && e.step === 2);
  const req = events[reqIdx] as Extract<SessionEvent, { t: "llm/request" }>;

  events[reqIdx] = {
    ...req,
    messages: req.messages.map((m) =>
      m.role === "assistant" && m.toolCalls
        ? { ...m, toolCalls: [{ ...m.toolCalls[0]!, name: "别的工具" }] }
        : m,
    ),
  };

  const v = checkProjectionMatchesRequests(events);
  assert.equal(v.length, 1);
  assert.match(v[0]!.message, /toolCalls\[0\]\.name 不同/);
});

/* ---------------- 汇总 ---------------- */

test("validate 汇总全部不变量", () => {
  const events = buildHappyTurn().filter((e) => e.t !== "tool/result");
  events.pop(); // 同时去掉 turn/end

  const v = validate(events);
  const rules = new Set(v.map((x) => x.rule));
  assert.ok(rules.has("pairing"), "应报告未闭合轮次");
  assert.ok(rules.has("result-alignment"), "应报告缺少 result");
});

test("投影是纯函数：同样输入多次调用结果相同", () => {
  const events = buildHappyTurn();
  const a = deriveMessages(events, { system: "你是助手" });
  const b = deriveMessages(events, { system: "你是助手" });
  assert.deepEqual(a, b);
  // 且不修改原事件
  assert.equal(events.length, buildHappyTurn().length);
});

/* ---------------- 失败轮次的提问不该进历史 ---------------- */

test("进行中的轮次必须保留提问（组装请求时还没有成功响应）", () => {
  // 这是最容易写错的地方：若判据是「没成功响应就丢」，组装当前请求时
  // 必然还没有响应，会把当前提问一起丢掉，导致请求里一条 user 都没有。
  const events: SessionEvent[] = [
    { t: "turn/start", turnId: "t1", ts: 1, input: { role: "user", content: "刚问的问题" } },
    { t: "step/start", turnId: "t1", step: 1, ts: 2 },
  ];

  const messages = deriveMessages(events);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0], { role: "user", content: "刚问的问题" });
});

test("已结束且全程失败的轮次，提问不进历史", () => {
  const events: SessionEvent[] = [
    { t: "turn/start", turnId: "t1", ts: 1, input: { role: "user", content: "会失败的问题" } },
    { t: "step/start", turnId: "t1", step: 1, ts: 2 },
    {
      t: "llm/response",
      turnId: "t1",
      step: 1,
      ts: 3,
      ok: false,
      text: "",
      toolCalls: [],
      error: "500",
    },
    { t: "turn/end", turnId: "t1", ts: 4, reason: "error" },
  ];

  assert.deepEqual(deriveMessages(events), [], "否则下一轮会出现连续两条 user");
});

test("失败轮次之后的新轮次只看到自己的提问", () => {
  const events: SessionEvent[] = [
    { t: "turn/start", turnId: "t1", ts: 1, input: { role: "user", content: "失败的" } },
    { t: "llm/response", turnId: "t1", step: 1, ts: 2, ok: false, text: "", toolCalls: [] },
    { t: "turn/end", turnId: "t1", ts: 3, reason: "error" },
    { t: "turn/start", turnId: "t2", ts: 4, input: { role: "user", content: "新的" } },
  ];

  const messages = deriveMessages(events);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0], { role: "user", content: "新的" });
});

test("部分失败但最终成功的轮次，提问保留", () => {
  const events: SessionEvent[] = [
    { t: "turn/start", turnId: "t1", ts: 1, input: { role: "user", content: "问" } },
    { t: "llm/response", turnId: "t1", step: 1, ts: 2, ok: false, text: "", toolCalls: [] },
    { t: "llm/response", turnId: "t1", step: 1, ts: 3, ok: true, text: "答", toolCalls: [] },
    { t: "turn/end", turnId: "t1", ts: 4, reason: "final" },
  ];

  const messages = deriveMessages(events);
  assert.equal(messages.length, 2);
  assert.equal(messages[0]!.role, "user");
  assert.equal(messages[1]!.role, "assistant");
});
