/**
 * openai.ts 测试：用录制的 chunk 序列回放，不连真实网络。
 *
 * 重点全部是流式 tool_calls 聚合的四个硬约束，以及各种畸形流。
 * `sseEvents` 与 `SseParser` 已在 sse.test.ts 覆盖协议层，
 * 这里只管「协议事件 -> 领域对象」这一段。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OpenAiProvider,
  ToolCallAggregator,
  buildRequestBody,
  normalizeUsage,
  toWireMessage,
} from "../../src/providers/openai.ts";
import type { ChatRequest } from "../../src/providers/provider.ts";
import { LlmError } from "../../src/providers/provider.ts";
import type { Message } from "../../src/core/messages.ts";

/** 把若干 SSE 帧拼成 Response */
function sseResponse(frames: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      for (const f of frames) controller.enqueue(enc.encode(f));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function frame(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

async function collect(
  response: Response,
  request?: Partial<ChatRequest>,
): Promise<{ chunks: unknown[]; final: unknown }> {
  const provider = new OpenAiProvider({
    baseUrl: "https://example.invalid/v1",
    apiKey: "test-key",
    fetchImpl: async () => response,
  });

  const req: ChatRequest = {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    ...request,
  };

  const chunks: unknown[] = [];
  const iter = provider.stream(req);
  for (;;) {
    const next = await iter.next();
    if (next.done) return { chunks, final: next.value };
    chunks.push(next.value);
  }
}

/* ---------------- 纯文本流 ---------------- */

test("纯文本流：拼接内容", async () => {
  const response = sseResponse([
    frame({ choices: [{ index: 0, delta: { role: "assistant", content: "你" } }] }),
    frame({ choices: [{ index: 0, delta: { content: "好" } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ]);

  const { chunks, final } = await collect(response);
  const texts = (chunks as { type: string; delta?: string }[])
    .filter((c) => c.type === "text")
    .map((c) => c.delta)
    .join("");

  assert.equal(texts, "你好");
  assert.deepEqual((final as { text: string }).text, "你好");
  assert.equal((final as { finishReason: string }).finishReason, "stop");
});

test("reasoning_content 被识别为 reasoning 增量", async () => {
  const response = sseResponse([
    frame({ choices: [{ delta: { reasoning_content: "想一下" } }] }),
    frame({ choices: [{ delta: { content: "答案" } }] }),
    frame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ]);

  const { chunks, final } = await collect(response);
  const types = (chunks as { type: string }[]).map((c) => c.type);
  assert.ok(types.includes("reasoning"));
  assert.equal((final as { reasoning: string }).reasoning, "想一下");
  assert.equal((final as { text: string }).text, "答案");
});

test("部分厂商用 reasoning 字段而非 reasoning_content", async () => {
  const response = sseResponse([
    frame({ choices: [{ delta: { reasoning: "另一种写法" } }] }),
    frame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ]);

  const { final } = await collect(response);
  assert.equal((final as { reasoning: string }).reasoning, "另一种写法");
});

/* ---------------- tool_calls 聚合：核心 ---------------- */

test("tool_calls：arguments 按字符串拼接，不提前解析", async () => {
  const response = sseResponse([
    frame({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: "" } },
            ],
          },
        },
      ],
    }),
    frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] } }] }),
    frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] } }] }),
    frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    "data: [DONE]\n\n",
  ]);

  const { final } = await collect(response);
  const calls = (final as { toolCalls: { id: string; name: string; arguments: string }[] }).toolCalls;

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, "read_file");
  assert.equal(calls[0]!.arguments, '{"path":"a.ts"}');
  // 关键：拼出来必须是合法 JSON
  assert.deepEqual(JSON.parse(calls[0]!.arguments), { path: "a.ts" });
});

test("tool_calls：id 只在首块出现，后续空值不覆盖", async () => {
  const aggregator = new ToolCallAggregator();
  aggregator.apply({ index: 0, id: "call_abc", function: { name: "t", arguments: "" } });
  // 后续增量不带 id
  aggregator.apply({ index: 0, function: { arguments: '{"a"' } });
  aggregator.apply({ index: 0, function: { arguments: ":1}" } });

  const calls = aggregator.finalize();
  assert.equal(calls[0]!.id, "call_abc", "id 不能被后续空值冲掉");
  assert.equal(calls[0]!.name, "t");
  assert.equal(calls[0]!.arguments, '{"a":1}');
});

test("tool_calls：多个调用按首次出现顺序输出", async () => {
  const aggregator = new ToolCallAggregator();
  // 故意让 index 1 先出现，验证按出现顺序而非数值排序
  aggregator.apply({ index: 1, id: "c2", function: { name: "b", arguments: "{}" } });
  aggregator.apply({ index: 0, id: "c1", function: { name: "a", arguments: "{}" } });

  const calls = aggregator.finalize();
  assert.deepEqual(calls.map((c) => c.id), ["c2", "c1"]);
});

test("tool_calls：同一 index 的增量复用同一 entry", async () => {
  const aggregator = new ToolCallAggregator();
  for (const piece of ['{"x"', ":", '"y"', "}"]) {
    aggregator.apply({ index: 0, id: "c1", function: { name: "t", arguments: piece } });
  }
  assert.equal(aggregator.size, 1, "不能因为多次增量就产生多个调用");
  assert.equal(aggregator.finalize()[0]!.arguments, '{"x":"y"}');
});

test("tool_calls：index 缺失时按出现顺序兜底", async () => {
  const aggregator = new ToolCallAggregator();
  // 类型上 index 必填，但上游可能真的不给，用 as 模拟
  aggregator.apply({ id: "c1", function: { name: "a", arguments: "{}" } } as never);
  aggregator.apply({ id: "c2", function: { name: "b", arguments: "{}" } } as never);

  const calls = aggregator.finalize();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.id), ["c1", "c2"]);
});

test("tool_calls：两个调用的参数交错下发也能正确隔离", async () => {
  const response = sseResponse([
    frame({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "c1", function: { name: "a", arguments: '{"x":' } },
              { index: 1, id: "c2", function: { name: "b", arguments: '{"y":' } },
            ],
          },
        },
      ],
    }),
    frame({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, function: { arguments: "1}" } },
              { index: 1, function: { arguments: '"z"}' } },
            ],
          },
        },
      ],
    }),
    frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    "data: [DONE]\n\n",
  ]);

  const { final } = await collect(response);
  const calls = (final as { toolCalls: { arguments: string }[] }).toolCalls;
  assert.deepEqual(JSON.parse(calls[0]!.arguments), { x: 1 });
  assert.deepEqual(JSON.parse(calls[1]!.arguments), { y: "z" });
});

/* ---------------- usage 与 finish 的顺序 ---------------- */

test("usage 在末尾独立块出现时仍被捕获", async () => {
  // 这是最容易被漏掉的情况：choices 为空，只有 usage
  const response = sseResponse([
    frame({ choices: [{ delta: { content: "x" }, finish_reason: "stop" }] }),
    frame({
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    "data: [DONE]\n\n",
  ]);

  const { final } = await collect(response);
  const usage = (final as { usage: { totalTokens: number } }).usage;
  assert.equal(usage.totalTokens, 15, "见到 finish 后不能立刻收工");
});

test("usage 的缓存与推理明细被归一化", async () => {
  const response = sseResponse([
    frame({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 60 },
        completion_tokens_details: { reasoning_tokens: 8 },
      },
    }),
    "data: [DONE]\n\n",
  ]);

  const { final } = await collect(response);
  assert.deepEqual((final as { usage: unknown }).usage, {
    promptTokens: 100,
    completionTokens: 20,
    totalTokens: 120,
    cachedTokens: 60,
    reasoningTokens: 8,
  });
});

test("normalizeUsage 对缺失字段补 0", () => {
  assert.deepEqual(normalizeUsage({}), {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  });
});

/* ---------------- 畸形流与错误 ---------------- */

test("坏 JSON 块被跳过，不影响后续", async () => {
  const response = sseResponse([
    "data: {这不是JSON\n\n",
    frame({ choices: [{ delta: { content: "正常" }, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ]);

  const { final } = await collect(response);
  assert.equal((final as { text: string }).text, "正常");
});

test("流里的 error 对象被转成 LlmError", async () => {
  const response = sseResponse([frame({ error: { message: "配额不足" } })]);

  await assert.rejects(
    () => collect(response),
    (err: unknown) => {
      assert.ok(err instanceof LlmError);
      assert.match(err.message, /配额不足/);
      return true;
    },
  );
});

test("未收到终止信号的截断流报错且可重试", async () => {
  // 只有内容没有 finish_reason / [DONE]
  const response = sseResponse([frame({ choices: [{ delta: { content: "半截" } }] })]);

  await assert.rejects(
    () => collect(response),
    (err: unknown) => {
      assert.ok(err instanceof LlmError);
      assert.equal(err.code, "TRUNCATED_STREAM");
      assert.equal(err.retryable, true);
      return true;
    },
  );
});

test("HTTP 429 标记为可重试", async () => {
  const provider = new OpenAiProvider({
    baseUrl: "https://x.invalid/v1",
    apiKey: "k",
    fetchImpl: async () => new Response("rate limited", { status: 429 }),
  });

  await assert.rejects(
    () => collect2(provider),
    (err: unknown) => {
      assert.ok(err instanceof LlmError);
      assert.equal(err.status, 429);
      assert.equal(err.retryable, true);
      return true;
    },
  );
});

test("HTTP 400 标记为不可重试", async () => {
  const provider = new OpenAiProvider({
    baseUrl: "https://x.invalid/v1",
    apiKey: "k",
    fetchImpl: async () => new Response("bad request", { status: 400 }),
  });

  await assert.rejects(
    () => collect2(provider),
    (err: unknown) => {
      assert.ok(err instanceof LlmError);
      assert.equal(err.retryable, false);
      return true;
    },
  );
});

test("连接失败标记为可重试", async () => {
  const provider = new OpenAiProvider({
    baseUrl: "https://x.invalid/v1",
    apiKey: "k",
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });

  await assert.rejects(
    () => collect2(provider),
    (err: unknown) => {
      assert.ok(err instanceof LlmError);
      assert.equal(err.code, "TRANSPORT");
      assert.equal(err.retryable, true);
      return true;
    },
  );
});

async function collect2(provider: OpenAiProvider): Promise<void> {
  const iter = provider.stream({ model: "m", messages: [], tools: [] });
  for (;;) {
    const next = await iter.next();
    if (next.done) return;
  }
}

/* ---------------- 请求构造 ---------------- */

test("请求体包含 stream 与 tools", () => {
  const body = buildRequestBody(
    {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "t", description: "d", parameters: { type: "object" } }],
    },
    true,
  ) as Record<string, unknown>;

  assert.equal(body.stream, true);
  assert.equal(body.model, "m");
  assert.deepEqual(body.tool_choice, "auto");
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal((body.tools as unknown[]).length, 1);
});

test("无工具时不发 tools 字段", () => {
  const body = buildRequestBody(
    { model: "m", messages: [], tools: [] },
    false,
  ) as Record<string, unknown>;

  assert.equal(body.tools, undefined);
  assert.equal(body.stream_options, undefined);
});

test("assistant 带 toolCalls 时转成协议格式", () => {
  const wire = toWireMessage({
    role: "assistant",
    content: "",
    toolCalls: [{ id: "c1", name: "f", arguments: '{"a":1}' }],
  });

  assert.equal(wire.content, "", "content 必须是字符串而非 null");
  assert.deepEqual((wire.tool_calls as unknown[])[0], {
    id: "c1",
    type: "function",
    function: { name: "f", arguments: '{"a":1}' },
  });
});

test("tool 消息带 tool_call_id", () => {
  const wire = toWireMessage({ role: "tool", toolCallId: "c1", content: "结果" });
  assert.equal(wire.role, "tool");
  assert.equal(wire.tool_call_id, "c1");
});

test("reasoning 不回传给上游", () => {
  const wire = toWireMessage({
    role: "assistant",
    content: "答案",
    reasoning: "内部思考",
  });
  assert.equal(wire.reasoning_content, undefined, "思维链不该进上下文");
  assert.equal(JSON.stringify(wire).includes("内部思考"), false);
});

test("多模态 user 消息原样传递", () => {
  const wire = toWireMessage({
    role: "user",
    content: [
      { type: "text", text: "看图" },
      { type: "image", url: "https://x/y.png" },
    ],
  });
  assert.ok(Array.isArray(wire.content));
});

/* ---------------- 取消 ---------------- */

test("取消信号中断流（上游卡住不发数据时也能退出）", async () => {
  const controller = new AbortController();
  const provider = new OpenAiProvider({
    baseUrl: "https://x.invalid/v1",
    apiKey: "k",
    fetchImpl: async () => {
      // 返回一个发了一条就再也不动的流，模拟上游卡住
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(frame({ choices: [{ delta: { content: "a" } }] })));
        },
      });
      return new Response(body, { status: 200 });
    },
  });

  const iter = provider.stream({
    model: "m",
    messages: [],
    tools: [],
    signal: controller.signal,
  });

  // 拿到第一条增量后立刻取消，再推进迭代器——必须抛 ABORTED 而不是永远挂住
  const first = await iter.next();
  assert.equal(first.done, false);
  controller.abort();

  await assert.rejects(
    () => iter.next(),
    (err: unknown) => {
      assert.ok(err instanceof LlmError);
      assert.equal(err.code, "ABORTED");
      return true;
    },
  );
});

/* ---------------- 真实形态的整体回放 ---------------- */

test("回放一次真实的两工具调用流", async () => {
  const response = sseResponse([
    frame({ choices: [{ index: 0, delta: { role: "assistant", content: "" } }] }),
    frame({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "call_A", type: "function", function: { name: "read_file", arguments: "" } },
            ],
          },
        },
      ],
    }),
    frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path"' } }] } }] }),
    frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"a.ts"}' } }] } }] }),
    frame({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 1, id: "call_B", type: "function", function: { name: "list_dir", arguments: '{"path":"."}' } },
            ],
          },
        },
      ],
    }),
    frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    frame({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } }),
    "data: [DONE]\n\n",
  ]);

  const { final } = await collect(response);
  const f = final as {
    toolCalls: { id: string; name: string; arguments: string }[];
    usage: { totalTokens: number };
    finishReason: string;
  };

  assert.equal(f.toolCalls.length, 2);
  assert.deepEqual(f.toolCalls[0], {
    id: "call_A",
    name: "read_file",
    arguments: '{"path":"a.ts"}',
  });
  assert.deepEqual(f.toolCalls[1], { id: "call_B", name: "list_dir", arguments: '{"path":"."}' });
  assert.equal(f.usage.totalTokens, 70);
  assert.equal(f.finishReason, "tool_calls");
});

test("CRLF 行尾的流也能解析", async () => {
  const response = sseResponse([
    `data: ${JSON.stringify({ choices: [{ delta: { content: "crlf" }, finish_reason: "stop" }] })}\r\n\r\n`,
    "data: [DONE]\r\n\r\n",
  ]);

  const { final } = await collect(response);
  assert.equal((final as { text: string }).text, "crlf");
});

test("中文内容被切在字节中间仍正确", async () => {
  // 构造一个包含中文的流，并逐字节投喂
  const full = [
    frame({ choices: [{ delta: { content: "中文测试" } }] }),
    frame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ].join("");

  const bytes = new TextEncoder().encode(full);
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const b of bytes) c.enqueue(new Uint8Array([b]));
      c.close();
    },
  });

  const provider = new OpenAiProvider({
    baseUrl: "https://x.invalid/v1",
    apiKey: "k",
    fetchImpl: async () => new Response(body, { status: 200 }),
  });

  let final: unknown;
  const iter = provider.stream({ model: "m", messages: [], tools: [] });
  for (;;) {
    const n = await iter.next();
    if (n.done) {
      final = n.value;
      break;
    }
  }

  assert.equal((final as { text: string }).text, "中文测试");
});

test("空 tools 数组的消息也能构造", () => {
  const messages: Message[] = [{ role: "user", content: "hi" }];
  const body = buildRequestBody({ model: "m", messages, tools: [] }, false) as {
    messages: unknown[];
  };
  assert.equal(body.messages.length, 1);
});
