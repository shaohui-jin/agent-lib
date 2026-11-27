/**
 * OpenAI 兼容 provider。
 *
 * 这是整个项目最难的一块，难在**流式 tool_calls 的聚合**。四条硬约束，
 * 每条都是别人的血泪：
 *
 * 1. `arguments` 全程是**原始 JSON 字符串**，流式片段必须字符串拼接。
 *    任何提前 JSON.parse 都会在分片处失败（如 `{"pa` + `th":"a.ts"}`）。
 * 2. `index` 必须**按首次出现顺序**分配，同一 block 的所有增量复用同一 index。
 *    index 是上游给的，但上游可能乱序下发，所以要维护"首次见到"的顺序。
 * 3. `id` / `name` **只在第一个 chunk 出现**，后续增量不带。
 *    如果每块都覆盖，后面的空值会把前面的好值冲掉。
 * 4. `usage` 必须在 `finish` 之前发出，`finish` 之后不能再发任何东西。
 *    部分上游会在末尾单独补一个只带 usage 的 chunk（choices 为空），
 *    所以不能见到首个 finish_reason 就收工。
 */

import { SseParser, type SseEvent } from "./sse.ts";
import type { Message, ToolCall, ToolSchema, Usage } from "../core/messages.ts";
import {
  LlmError,
  type ChatRequest,
  type ChatResponse,
  type Provider,
  type StreamChunk,
} from "./provider.ts";

export interface OpenAiProviderOptions {
  baseUrl: string;
  apiKey: string;
  /** 额外请求头 */
  headers?: Record<string, string>;
  /** 是否在请求里带 stream_options.include_usage，默认 true */
  includeUsage?: boolean;
  /** 自定义 fetch，便于测试注入 */
  fetchImpl?: typeof fetch;
  /** 请求超时毫秒（非流式阶段），默认 60s。流式读取不受此限制 */
  timeoutMs?: number;
}

export class OpenAiProvider implements Provider {
  readonly name = "openai";
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #headers: Record<string, string>;
  readonly #includeUsage: boolean;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: OpenAiProviderOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#apiKey = options.apiKey;
    this.#headers = options.headers ?? {};
    this.#includeUsage = options.includeUsage ?? true;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 60_000;
  }

  async *stream(request: ChatRequest): AsyncGenerator<StreamChunk, ChatResponse, undefined> {
    const body = buildRequestBody(request, this.#includeUsage);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);

    // 外部取消要透传到 fetch
    const onAbort = () => controller.abort();
    request.signal?.addEventListener("abort", onAbort, { once: true });

    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.#apiKey}`,
          accept: "text/event-stream",
          ...this.#headers,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      if (request.signal?.aborted) {
        throw new LlmError("已取消", { code: "ABORTED", cause: err });
      }
      throw new LlmError(`连接失败：${errText(err)}`, {
        code: "TRANSPORT",
        retryable: true,
        cause: err,
      });
    }

    // 连接建立后可以取消超时：流式响应可能很长，不该被首字节超时杀掉
    clearTimeout(timer);

    try {
      if (!response.ok) {
        const detail = await safeText(response);
        throw new LlmError(`上游返回 ${response.status}：${truncate(detail, 500)}`, {
          code: `HTTP_${response.status}`,
          status: response.status,
          // 429 与 5xx 可重试；4xx（除 429）是请求本身的问题
          retryable: response.status === 429 || response.status >= 500,
        });
      }

      if (!response.body) {
        throw new LlmError("上游返回空响应体", { code: "EMPTY_BODY" });
      }

      // `return yield*` 是必须的：只写 `yield*` 会丢掉内部生成器的返回值，
      // 让外层生成器以 undefined 结束，调用方拿不到最终响应。
      return yield* this.#parseStream(response.body, request);
    } finally {
      request.signal?.removeEventListener("abort", onAbort);
    }
  }

  async *#parseStream(
    body: ReadableStream<Uint8Array>,
    request: ChatRequest,
  ): AsyncGenerator<StreamChunk, ChatResponse, undefined> {
    const aggregator = new ToolCallAggregator();
    let text = "";
    let reasoning = "";
    let usage: Usage | undefined;
    let finishReason: string | undefined;
    let sawDone = false;

    /*
     * 用迭代器手动推进，而不是 `for await`。
     *
     * 原因：取消必须能**打断正在等待的 read()**。若用 `for await`，
     * 取消只在「下一条事件到达时」才被检查——上游卡住不发数据时，
     * 取消要等到超时甚至永远等待。手动 race 一个 abort promise 才能及时退出。
     */
    const parser = new SseParser();
    const reader = body.getReader();
    const abortPromise = request.signal
      ? new Promise<never>((_, reject) => {
          const onAbort = () =>
            reject(new LlmError("已取消", { code: "ABORTED" }));
          if (request.signal!.aborted) onAbort();
          else request.signal!.addEventListener("abort", onAbort, { once: true });
        })
      : undefined;

    try {
      let pending: SseEvent[] = [];

      for (;;) {
        if (pending.length === 0) {
          const read = reader.read();
          const result = abortPromise ? await Promise.race([read, abortPromise]) : await read;

          if (result.done) {
            pending = parser.end();
            if (pending.length === 0) break;
          } else if (result.value) {
            pending = parser.push(result.value);
            if (pending.length === 0) continue;
          }
        }

        const event = pending.shift()!;

        // [DONE] 是 OpenAI 方言，由 provider 层识别（解析器只管 SSE 协议）
        if (event.data.trim() === "[DONE]") {
          sawDone = true;
          break;
        }

        let payload: ChatCompletionChunk;
        try {
          payload = JSON.parse(event.data) as ChatCompletionChunk;
        } catch {
          // 单个坏块不该毁掉整个流：跳过并继续
          continue;
        }

        // 上游可能在流里塞错误对象
        if (payload.error) {
          throw new LlmError(
            `上游报告错误：${payload.error.message ?? JSON.stringify(payload.error)}`,
            { code: "UPSTREAM_ERROR", retryable: false },
          );
        }

        if (payload.usage) usage = normalizeUsage(payload.usage);

        const choice = payload.choices?.[0];
        if (!choice) {
          // 只有 usage 的收尾块：记录后继续，不要在这里收工
          continue;
        }

        const delta = choice.delta;
        if (delta?.content) {
          text += delta.content;
          yield { type: "text", delta: delta.content };
        }

        // 推理模型的思维链。DeepSeek 用 reasoning_content，部分厂商用 reasoning
        const reasoningDelta = delta?.reasoning_content ?? delta?.reasoning;
        if (reasoningDelta) {
          reasoning += reasoningDelta;
          yield { type: "reasoning", delta: reasoningDelta };
        }

        if (delta?.tool_calls) {
          for (const tc of delta.tool_calls) {
            const chunk = aggregator.apply(tc);
            if (chunk) yield chunk;
          }
        }

        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }

    if (request.signal?.aborted) {
      throw new LlmError("已取消", { code: "ABORTED" });
    }

    // 没有任何终止信号，说明连接被提前掐断
    if (!sawDone && finishReason === undefined) {
      throw new LlmError("流在未收到终止信号前中断（可能连接被掐断）", {
        code: "TRUNCATED_STREAM",
        retryable: true,
      });
    }

    const toolCalls = aggregator.finalize();
    const out: ChatResponse = { text, toolCalls };
    if (reasoning) out.reasoning = reasoning;
    if (usage) out.usage = usage;
    if (finishReason) out.finishReason = finishReason;
    return out;
  }
}

/** 便捷包装，与 sse.ts 的 sseEvents 同名以免混淆 */
/* ------------------------------------------------------------------ *
 * tool_calls 聚合：本文件的核心
 * ------------------------------------------------------------------ */

interface RawToolCallDelta {
  index: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

/**
 * 按 index 聚合流式 tool_calls。
 *
 * 三个必须守住的点：
 * - `arguments` 是字符串拼接，绝不 parse
 * - `id` / `name` 只在首个增量出现，后续不能覆盖成空
 * - index 缺失时按"首次出现顺序"兜底分配
 */
export class ToolCallAggregator {
  /** 按首次出现顺序的 index */
  readonly #order: number[] = [];
  readonly #calls = new Map<number, { id: string; name: string; args: string }>();
  /** 未见过的 index 用来兜底分配的游标 */
  #nextFallback = 0;

  /**
   * 应用一个增量，返回需要下发的 StreamChunk（通常是 tool-call-delta）。
   * 返回 undefined 表示这个增量没有需要下发的信息。
   */
  apply(tc: RawToolCallDelta): StreamChunk | undefined {
    const index = typeof tc.index === "number" ? tc.index : this.#fallbackIndex();

    let entry = this.#calls.get(index);
    if (!entry) {
      entry = { id: "", name: "", args: "" };
      this.#calls.set(index, entry);
      this.#order.push(index);
    }

    // id / name 只在首次出现时写入。后续增量若带空值，不能覆盖已有的好值。
    if (tc.id && !entry.id) entry.id = tc.id;
    const nameDelta = tc.function?.name;
    if (nameDelta && !entry.name) entry.name = nameDelta;

    const argDelta = tc.function?.arguments ?? "";
    entry.args += argDelta;

    return {
      type: "tool-call-delta",
      index,
      ...(tc.id ? { id: tc.id } : {}),
      ...(nameDelta ? { name: nameDelta } : {}),
      argumentsDelta: argDelta,
    };
  }

  /** 按首次出现顺序返回聚合结果 */
  finalize(): ToolCall[] {
    return this.#order.map((index) => {
      const entry = this.#calls.get(index)!;
      return { id: entry.id, name: entry.name, arguments: entry.args };
    });
  }

  /** 兜底：上游没给 index 时按出现顺序分配 */
  #fallbackIndex(): number {
    const i = this.#nextFallback;
    this.#nextFallback += 1;
    return i;
  }

  /** 已聚合的调用数，供测试断言 */
  get size(): number {
    return this.#calls.size;
  }
}

/* ------------------------------------------------------------------ *
 * 请求构造与响应类型
 * ------------------------------------------------------------------ */

export function buildRequestBody(request: ChatRequest, includeUsage: boolean): unknown {
  const body: Record<string, unknown> = {
    model: request.model,
    messages: request.messages.map(toWireMessage),
    stream: true,
  };

  if (request.tools.length > 0) {
    body.tools = request.tools.map(toWireTool);
    body.tool_choice = "auto";
  }
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
  if (includeUsage) body.stream_options = { include_usage: true };

  return body;
}

interface WireMessage {
  role: string;
  content: string | unknown[];
  tool_calls?: unknown[];
  tool_call_id?: string;
  reasoning_content?: string;
}

/**
 * 内部消息 -> 协议消息。
 *
 * 几个容易错的地方：
 * - assistant 带 toolCalls 时，`content` 必须是字符串（部分上游不接受 null）
 * - tool 消息需要 `tool_call_id`
 * - `reasoning_content` 不该回传给上游（会污染上下文），所以不透传
 */
export function toWireMessage(message: Message): WireMessage {
  switch (message.role) {
    case "system":
      return { role: "system", content: message.content };

    case "user":
      return { role: "user", content: message.content };

    case "assistant": {
      const out: WireMessage = { role: "assistant", content: message.content };
      if (message.toolCalls && message.toolCalls.length > 0) {
        out.tool_calls = message.toolCalls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: c.arguments },
        }));
      }
      return out;
    }

    case "tool":
      return {
        role: "tool",
        content: message.content,
        tool_call_id: message.toolCallId,
      };
  }
}

function toWireTool(tool: ToolSchema): unknown {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}

interface ChatCompletionChunk {
  choices?: {
    index?: number;
    delta?: {
      role?: string;
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: RawToolCallDelta[];
    };
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  } | null;
  error?: { message?: string; type?: string; code?: string } | null;
}

export function normalizeUsage(raw: NonNullable<ChatCompletionChunk["usage"]>): Usage {
  const out: Usage = {
    promptTokens: raw.prompt_tokens ?? 0,
    completionTokens: raw.completion_tokens ?? 0,
    totalTokens: raw.total_tokens ?? 0,
  };
  const cached = raw.prompt_tokens_details?.cached_tokens;
  if (typeof cached === "number") out.cachedTokens = cached;
  const reasoning = raw.completion_tokens_details?.reasoning_tokens;
  if (typeof reasoning === "number") out.reasoningTokens = reasoning;
  return out;
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}
