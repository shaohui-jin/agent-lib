/**
 * 重试：包装一个 Provider，对可重试的失败做指数退避。
 *
 * 三个必须做对的判断：
 *
 * 1. **只重试 `retryable` 的错误。** 429 与 5xx 可重试；400 是请求本身
 *    的问题（参数错、模型不存在），重试只会浪费配额。`LlmError.retryable`
 *    在 provider 层已经标好，这里只消费它。
 *
 * 2. **已经产出内容后不重试。** 流式响应中途断了，如果重试，调用方会
 *    收到「前半段 + 从头再来一遍」的拼接结果。这不是重试能解决的问题，
 *    必须如实失败。
 *
 * 3. **遵守取消信号。** 用户取消后不该再等退避。
 */

import { LlmError, type ChatRequest, type ChatResponse, type Provider, type StreamChunk } from "./provider.ts";

export interface RetryOptions {
  /** 总尝试次数（含首次），默认 3 */
  maxAttempts?: number;
  /** 首次退避毫秒，默认 500 */
  baseDelayMs?: number;
  /** 退避上限，默认 8000 */
  maxDelayMs?: number;
  /** 是否加随机抖动，默认开启。避免多客户端同时重试造成尖峰 */
  jitter?: boolean;
  /** 每次重试前回调，便于观测 */
  onRetry?: (info: RetryInfo) => void;
  /** 自定义 sleep，便于测试注入 */
  sleep?: (ms: number) => Promise<void>;
}

export interface RetryInfo {
  /** 即将进行的第几次尝试（从 1 开始计首次） */
  attempt: number;
  /** 触发重试的错误 */
  error: Error;
  /** 本次等待毫秒 */
  delayMs: number;
}

export class RetryProvider implements Provider {
  readonly name: string;
  readonly #inner: Provider;
  readonly #maxAttempts: number;
  readonly #baseDelayMs: number;
  readonly #maxDelayMs: number;
  readonly #jitter: boolean;
  readonly #onRetry: ((info: RetryInfo) => void) | undefined;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(inner: Provider, options: RetryOptions = {}) {
    this.#inner = inner;
    this.name = `${inner.name}+retry`;
    this.#maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.#baseDelayMs = options.baseDelayMs ?? 500;
    this.#maxDelayMs = options.maxDelayMs ?? 8000;
    this.#jitter = options.jitter ?? true;
    this.#onRetry = options.onRetry;
    this.#sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async *stream(request: ChatRequest): AsyncGenerator<StreamChunk, ChatResponse, undefined> {
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= this.#maxAttempts; attempt += 1) {
      if (request.signal?.aborted) {
        throw new LlmError("已取消", { code: "ABORTED", cause: lastError });
      }

      /*
       * 每次尝试都用新的生成器。关键在 emitted 标记：
       * 一旦已向调用方产出过任何增量，本次失败就不能重试——
       * 否则调用方会拿到重复内容。
       */
      let emitted = false;
      const iter = this.#inner.stream(request);

      try {
        for (;;) {
          const next = await iter.next();
          if (next.done) return next.value;
          emitted = true;
          yield next.value;
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        lastError = error;

        if (request.signal?.aborted) {
          throw new LlmError("已取消", { code: "ABORTED", cause: error });
        }

        if (emitted) {
          // 已产出内容，重试会造成重复。如实失败。
          throw error;
        }

        if (!isRetryable(error)) throw error;
        if (attempt >= this.#maxAttempts) throw error;

        const delayMs = this.#backoff(attempt);
        this.#onRetry?.({ attempt, error, delayMs });
        await this.#sleep(delayMs);
      }
    }

    throw lastError ?? new LlmError("重试耗尽", { code: "RETRY_EXHAUSTED" });
  }

  /** 指数退避 + 可选抖动 */
  #backoff(attempt: number): number {
    const base = Math.min(this.#baseDelayMs * 2 ** (attempt - 1), this.#maxDelayMs);
    if (!this.#jitter) return base;
    // 加 0~25% 抖动，避免多客户端同时重试
    return Math.round(base * (1 + Math.random() * 0.25));
  }
}

/** 判断一个错误是否值得重试 */
export function isRetryable(error: unknown): boolean {
  if (error instanceof LlmError) return error.retryable;

  // 网络层的常见瞬时错误（fetch 抛的是 TypeError，cause 里带 code）
  const code = (error as { cause?: { code?: string } })?.cause?.code;
  if (code && TRANSIENT_CODES.has(code)) return true;

  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_CODES.has(message);
}

/** 明确的瞬时网络错误。DNS 失败也算——可能是本地网络抖动 */
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export function withRetry(provider: Provider, options?: RetryOptions): Provider {
  return new RetryProvider(provider, options);
}
