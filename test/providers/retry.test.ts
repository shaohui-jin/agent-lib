/**
 * retry.ts 测试。用注入的 sleep 避免真的等待。
 *
 * 重点验证三条判断：
 * - 只重试 retryable 的错误
 * - 已产出内容后不重试
 * - 退避是递增的，且有上限
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { LlmError, type ChatRequest, type ChatResponse, type Provider, type StreamChunk } from "../../src/providers/provider.ts";
import { RetryProvider, isRetryable } from "../../src/providers/retry.ts";

const request: ChatRequest = { model: "m", messages: [], tools: [] };

/** 造一个按剧本抛错/成功的 provider */
function scripted(steps: ("ok" | "fail-500" | "fail-400" | "fail-network" | "partial-then-fail")[]): {
  provider: Provider;
  calls: () => number;
} {
  let index = 0;
  return {
    calls: () => index,
    provider: {
      name: "scripted",
      async *stream(_req: ChatRequest): AsyncGenerator<StreamChunk, ChatResponse, undefined> {
        const step = steps[index] ?? "ok";
        index += 1;

        if (step === "fail-500") {
          throw new LlmError("上游 500", { code: "HTTP_500", status: 500, retryable: true });
        }
        if (step === "fail-400") {
          throw new LlmError("参数错误", { code: "HTTP_400", status: 400, retryable: false });
        }
        if (step === "fail-network") {
          const err = new TypeError("fetch failed");
          (err as { cause?: unknown }).cause = { code: "ECONNRESET" };
          throw err;
        }
        if (step === "partial-then-fail") {
          yield { type: "text", delta: "半截" };
          throw new LlmError("连接断了", { code: "TRUNCATED", retryable: true });
        }

        yield { type: "text", delta: "ok" };
        return { text: "ok", toolCalls: [] };
      },
    },
  };
}

async function drain(provider: Provider): Promise<{ text: string; chunks: number }> {
  const iter = provider.stream(request);
  let text = "";
  let chunks = 0;
  for (;;) {
    const next = await iter.next();
    if (next.done) return { text, chunks };
    chunks += 1;
    if (next.value.type === "text") text += next.value.delta;
  }
}

const noSleep = async () => {};

test("首次成功时不重试", async () => {
  const s = scripted(["ok"]);
  const provider = new RetryProvider(s.provider, { sleep: noSleep });

  const r = await drain(provider);
  assert.equal(r.text, "ok");
  assert.equal(s.calls(), 1);
});

test("可重试错误会重试并最终成功", async () => {
  const s = scripted(["fail-500", "ok"]);
  const retries: number[] = [];
  const provider = new RetryProvider(s.provider, {
    sleep: noSleep,
    onRetry: (info) => retries.push(info.attempt),
  });

  const r = await drain(provider);
  assert.equal(r.text, "ok");
  assert.equal(s.calls(), 2);
  assert.deepEqual(retries, [1]);
});

test("不可重试错误立即抛出", async () => {
  const s = scripted(["fail-400", "ok"]);
  const provider = new RetryProvider(s.provider, { sleep: noSleep });

  await assert.rejects(
    () => drain(provider),
    (err: unknown) => {
      assert.ok(err instanceof LlmError);
      assert.equal(err.status, 400);
      return true;
    },
  );
  assert.equal(s.calls(), 1, "400 不该重试");
});

test("网络瞬时错误被视为可重试", async () => {
  const s = scripted(["fail-network", "ok"]);
  const provider = new RetryProvider(s.provider, { sleep: noSleep });

  const r = await drain(provider);
  assert.equal(r.text, "ok");
  assert.equal(s.calls(), 2);
});

test("已产出内容后不重试（避免重复内容）", async () => {
  const s = scripted(["partial-then-fail", "ok"]);
  const provider = new RetryProvider(s.provider, { sleep: noSleep });

  await assert.rejects(() => drain(provider), /连接断了/);
  assert.equal(s.calls(), 1, "已经吐了内容就不该重试");
});

test("达到最大尝试次数后抛出最后的错误", async () => {
  const s = scripted(["fail-500", "fail-500", "fail-500", "ok"]);
  const provider = new RetryProvider(s.provider, { maxAttempts: 3, sleep: noSleep });

  await assert.rejects(() => drain(provider), /上游 500/);
  assert.equal(s.calls(), 3);
});

test("退避是递增的且不超过上限", async () => {
  const delays: number[] = [];
  const s = scripted(["fail-500", "fail-500", "fail-500", "ok"]);
  const provider = new RetryProvider(s.provider, {
    maxAttempts: 4,
    baseDelayMs: 100,
    maxDelayMs: 250,
    jitter: false,
    sleep: async (ms) => {
      delays.push(ms);
    },
  });

  await drain(provider);
  // 100 -> 200 -> 250（受上限约束）
  assert.deepEqual(delays, [100, 200, 250]);
});

test("抖动让延迟落在基线的 1~1.25 倍之间", async () => {
  const delays: number[] = [];
  const s = scripted(["fail-500", "fail-500", "fail-500", "ok"]);
  const provider = new RetryProvider(s.provider, {
    maxAttempts: 4,
    baseDelayMs: 100,
    jitter: true,
    sleep: async (ms) => {
      delays.push(ms);
    },
  });

  await drain(provider);
  assert.equal(delays[0]! >= 100 && delays[0]! <= 125, true, `首个延迟 ${delays[0]}`);
  assert.equal(delays[1]! >= 200 && delays[1]! <= 250, true, `第二个延迟 ${delays[1]}`);
});

test("已取消时不发起重试", async () => {
  const controller = new AbortController();
  controller.abort();

  const s = scripted(["fail-500", "ok"]);
  const provider = new RetryProvider(s.provider, { sleep: noSleep });

  await assert.rejects(
    () =>
      drain2(provider, {
        model: "m",
        messages: [],
        tools: [],
        signal: controller.signal,
      }),
    (err: unknown) => {
      assert.ok(err instanceof LlmError);
      assert.equal(err.code, "ABORTED");
      return true;
    },
  );
  assert.equal(s.calls(), 0, "已取消就不该发请求");
});

test("maxAttempts 为 1 时不重试", async () => {
  const s = scripted(["fail-500", "ok"]);
  const provider = new RetryProvider(s.provider, { maxAttempts: 1, sleep: noSleep });

  await assert.rejects(() => drain(provider), /上游 500/);
  assert.equal(s.calls(), 1);
});

test("isRetryable 对非 LlmError 判断网络码", () => {
  assert.equal(isRetryable(new LlmError("x", { code: "HTTP_500", retryable: true })), true);
  assert.equal(isRetryable(new LlmError("x", { code: "HTTP_400", retryable: false })), false);
  assert.equal(
    isRetryable(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } })),
    true,
  );
  assert.equal(isRetryable(new Error("ETIMEDOUT")), true);
  assert.equal(isRetryable(new Error("完全无关的错误")), false);
});

test("name 标明是包装过的", () => {
  const s = scripted(["ok"]);
  const provider = new RetryProvider(s.provider, { sleep: noSleep });
  assert.equal(provider.name, "scripted+retry");
});

async function drain2(provider: Provider, req: ChatRequest): Promise<void> {
  const iter = provider.stream(req);
  for (;;) {
    const next = await iter.next();
    if (next.done) return;
  }
}
