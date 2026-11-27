/**
 * context.ts 的测试。
 *
 * 重点在裁剪的两个陷阱：
 * 1. 丢弃边界落在 assistant(toolCalls) 与 tool(result) 之间 -> 产生悬空 tool 消息
 * 2. system 消息永远不能被丢（它定义行为）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Message, ToolCall } from "../../src/core/messages.ts";
import {
  estimateMessageTokens,
  estimateTextTokens,
  estimateTokens,
  repairToolPairing,
  trimToBudget,
} from "../../src/core/context.ts";

const sys: Message = { role: "system", content: "你是助手" };
const call = (id: string): ToolCall => ({ id, name: "read_file", arguments: '{"path":"a.ts"}' });

test("estimateTextTokens：空串为 0", () => {
  assert.equal(estimateTextTokens(""), 0);
});

test("estimateTextTokens：按比率向上取整", () => {
  // 默认 2.5 字符/token
  assert.equal(estimateTextTokens("abcde", 2.5), 2);
  assert.equal(estimateTextTokens("abcdef", 2.5), 3);
});

test("estimateTextTokens：不区分语言（已知简化）", () => {
  // 按字符数估算，不区分中英。这是刻意的简化：真实差异要靠
  // model 级的字符/token 比率表，而不是把 tokenizer 引进来。
  const zh = estimateTextTokens("你好世界");
  const en = estimateTextTokens("abcd");
  assert.equal(zh, en);
});

test("estimateMessageTokens：包含工具调用参数", () => {
  const withCalls: Message = {
    role: "assistant",
    content: "",
    toolCalls: [{ id: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }],
  };
  const withoutCalls: Message = { role: "assistant", content: "" };

  assert.ok(
    estimateMessageTokens(withCalls) > estimateMessageTokens(withoutCalls),
    "工具调用参数是真实 token 消耗，不能忽略",
  );
});

test("estimateTokens：累加所有消息", () => {
  const messages: Message[] = [sys, { role: "user", content: "hi" }];
  const total = estimateTokens(messages);
  assert.equal(total, estimateMessageTokens(sys) + estimateMessageTokens(messages[1]!));
});

test("trimToBudget：未超预算时不裁剪", () => {
  const messages: Message[] = [sys, { role: "user", content: "hi" }];
  const result = trimToBudget(messages, { limit: 10_000 });

  assert.equal(result.strategy, "none");
  assert.equal(result.dropped, 0);
  assert.equal(result.messages.length, messages.length);
  assert.equal(result.overBudget, false);
});

test("trimToBudget：从最旧丢弃，保留最近消息", () => {
  const messages: Message[] = [
    sys,
    { role: "user", content: "一".repeat(100) },
    { role: "assistant", content: "二".repeat(100) },
    { role: "user", content: "最近的问题" },
  ];

  const before = estimateTokens(messages);
  const result = trimToBudget(messages, { limit: Math.floor(before / 2) });

  assert.ok(result.dropped > 0, "应丢弃了一些消息");
  assert.equal(result.messages[0], sys, "system 必须保留");
  // 最后一条必须在
  assert.deepEqual(result.messages.at(-1), { role: "user", content: "最近的问题" });
  assert.ok(result.estimatedTokens < before);
});

test("trimToBudget：system 消息永不被丢弃", () => {
  const messages: Message[] = [
    sys,
    { role: "user", content: "x".repeat(10_000) },
  ];
  const result = trimToBudget(messages, { limit: 1, keepAtLeast: 0 });

  assert.equal(result.messages[0], sys, "即便超预算也不能丢 system");
});

test("trimToBudget：reserveForResponse 收缩可用预算", () => {
  const messages: Message[] = [sys, { role: "user", content: "x".repeat(100) }];
  const noReserve = trimToBudget(messages, { limit: 1000 });
  const withReserve = trimToBudget(messages, { limit: 1000, reserveForResponse: 5000 });

  assert.equal(noReserve.strategy, "none");
  // 预留超出总预算时必然超
  assert.equal(withReserve.overBudget, true);
});

test("trimToBudget：keepAtLeast 兜底时报告 overBudget", () => {
  const messages: Message[] = [
    sys,
    { role: "user", content: "x".repeat(5000) },
  ];
  const result = trimToBudget(messages, { limit: 10, keepAtLeast: 1 });

  assert.equal(result.overBudget, true);
  assert.equal(result.strategy, "keep-tail-over-budget");
  assert.ok(result.messages.length >= 2, "system + 至少一条");
});

test("trimToBudget 不做摘要改写：保留的消息内容原样", () => {
  const messages: Message[] = [
    sys,
    { role: "user", content: "重要内容不能改" },
    { role: "assistant", content: "y".repeat(500) },
  ];
  const result = trimToBudget(messages, { limit: 50 });
  // 没被丢的消息必须一字不改
  for (const m of result.messages) {
    if (m.role === "user") assert.ok(m.content === "重要内容不能改");
  }
});

/* ---------------- repairToolPairing ---------------- */

test("repairToolPairing：完整序列不变", () => {
  const messages: Message[] = [
    sys,
    { role: "user", content: "读文件" },
    { role: "assistant", content: "", toolCalls: [call("c1")] },
    { role: "tool", toolCallId: "c1", content: "内容" },
    { role: "assistant", content: "好了" },
  ];
  assert.deepEqual(repairToolPairing(messages), messages);
});

test("repairToolPairing：丢弃悬空的 tool 消息", () => {
  // 裁剪把 assistant(toolCalls) 丢了，只剩 tool -> 发出去必 400
  const messages: Message[] = [
    sys,
    { role: "user", content: "读文件" },
    { role: "tool", toolCallId: "c1", content: "内容" },
  ];
  const repaired = repairToolPairing(messages);

  assert.equal(repaired.length, 2);
  assert.ok(!repaired.some((m) => m.role === "tool"), "悬空 tool 必须被清掉");
});

test("repairToolPairing：只清没有对应调用的那条，其余保留", () => {
  const messages: Message[] = [
    sys,
    { role: "assistant", content: "", toolCalls: [call("c1"), call("c2")] },
    { role: "tool", toolCallId: "c1", content: "一" },
    { role: "tool", toolCallId: "orphan", content: "无主的" },
    { role: "tool", toolCallId: "c2", content: "二" },
  ];
  const repaired = repairToolPairing(messages);

  assert.equal(repaired.filter((m) => m.role === "tool").length, 2);
  assert.ok(!repaired.some((m) => m.role === "tool" && m.toolCallId === "orphan"));
});

test("repairToolPairing：assistant 无 toolCalls 时清空开放集合", () => {
  const messages: Message[] = [
    { role: "assistant", content: "", toolCalls: [call("c1")] },
    { role: "assistant", content: "我改主意了" },
    { role: "tool", toolCallId: "c1", content: "迟到的结果" },
  ];
  const repaired = repairToolPairing(messages);

  assert.equal(repaired.length, 2, "迟到的结果应被丢弃");
  assert.ok(!repaired.some((m) => m.role === "tool"));
});

test("裁剪 + 修复：组合使用不产生非法序列", () => {
  // 构造一个会被裁在「调用」与「结果」之间的场景
  const messages: Message[] = [
    sys,
    { role: "user", content: "u".repeat(400) },
    { role: "assistant", content: "", toolCalls: [call("c1")] },
    { role: "tool", toolCallId: "c1", content: "r".repeat(400) },
    { role: "user", content: "最新问题" },
  ];

  const trimmed = trimToBudget(messages, { limit: 120, keepAtLeast: 2 });
  const repaired = repairToolPairing(trimmed.messages);

  // 修复后不存在「tool 消息前面没有对应 assistant 调用」的情况
  let open = new Set<string>();
  for (const m of repaired) {
    if (m.role === "assistant") open = new Set((m.toolCalls ?? []).map((c) => c.id));
    else if (m.role === "tool") {
      assert.ok(open.has(m.toolCallId), `tool ${m.toolCallId} 没有对应的调用，会导致 400`);
      open.delete(m.toolCallId);
    }
  }
});
