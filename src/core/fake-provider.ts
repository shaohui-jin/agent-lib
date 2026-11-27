/**
 * 用假 provider 驱动主循环。
 *
 * 存在理由：如果测试要连真实网络，循环的边界条件（步数上限、取消、
 * 工具报错、provider 抛错）基本测不到——你不会为了测「第 9 步会停」
 * 真的去跑 9 次请求。
 *
 * 这个假 provider 按脚本回放，可精确控制每一步返回什么。
 */

import type { ChatRequest, ChatResponse, Provider, StreamChunk } from "../providers/provider.ts";
import { LlmError } from "../providers/provider.ts";
import type { ToolCall } from "./messages.ts";

/** 一步的剧本：要么返回文本，要么返回工具调用，要么抛错 */
export type StepScript =
  | { kind: "text"; text: string; reasoning?: string }
  | { kind: "tools"; calls: { id: string; name: string; arguments: string }[] }
  | { kind: "error"; error: Error }
  | { kind: "hang" };

export interface FakeProviderOptions {
  /** 按顺序回放的剧本 */
  script: StepScript[];
  /** 每次请求后回调，便于断言请求内容 */
  onRequest?: (request: ChatRequest, callIndex: number) => void;
}

export class FakeProvider implements Provider {
  readonly name = "fake";
  readonly requests: ChatRequest[] = [];
  readonly #options: FakeProviderOptions;
  #index = 0;

  constructor(options: FakeProviderOptions) {
    this.#options = options;
  }

  /** 已收到的请求数 */
  get callCount(): number {
    return this.requests.length;
  }

  get remaining(): number {
    return this.#options.script.length - this.#index;
  }

  async *stream(request: ChatRequest): AsyncGenerator<StreamChunk, ChatResponse, undefined> {
    const callIndex = this.#index;
    this.#index += 1;
    this.requests.push(request);
    this.#options.onRequest?.(request, callIndex);

    const step = this.#options.script[callIndex];
    if (!step) {
      throw new LlmError(`剧本已用尽（第 ${callIndex + 1} 次请求）`, {
        code: "SCRIPT_EXHAUSTED",
      });
    }

    if (step.kind === "error") throw step.error;

    if (step.kind === "hang") {
      // 一直等到被取消。reject 后函数不会继续，但 TS 不知道，
      // 所以显式 throw 让类型收窄生效。
      throw await new Promise<never>((_, reject) => {
        const onAbort = () => reject(new LlmError("已取消", { code: "ABORTED" }));
        if (request.signal?.aborted) return onAbort();
        request.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }

    if (step.kind === "text") {
      // 先吐 reasoning 增量，再吐正文——与真实模型顺序一致
      if (step.reasoning !== undefined) {
        for (const ch of chunkString(step.reasoning, 3)) {
          yield { type: "reasoning", delta: ch };
        }
      }
      // 拆成小段，模拟真实流式
      for (const ch of chunkString(step.text, 3)) {
        yield { type: "text", delta: ch };
      }
      const out: ChatResponse = { text: step.text, toolCalls: [], finishReason: "stop" };
      if (step.reasoning !== undefined) out.reasoning = step.reasoning;
      out.usage = usageFor(request, step.text);
      return out;
    }

    // tools：按真实协议分片——id/name 只在首块，arguments 逐段下发
    const toolCalls: ToolCall[] = step.calls.map((c) => ({
      id: c.id,
      name: c.name,
      arguments: c.arguments,
    }));

    for (let i = 0; i < step.calls.length; i += 1) {
      const c = step.calls[i]!;
      yield {
        type: "tool-call-delta",
        index: i,
        id: c.id,
        name: c.name,
        argumentsDelta: "",
      };
    }
    // 参数分段下发，模拟被切成多块
    for (let i = 0; i < step.calls.length; i += 1) {
      const c = step.calls[i]!;
      for (const piece of chunkString(c.arguments, 8)) {
        yield { type: "tool-call-delta", index: i, argumentsDelta: piece };
      }
    }

    const out: ChatResponse = { text: "", toolCalls, finishReason: "tool_calls" };
    out.usage = usageFor(request, "");
    return out;
  }
}

function* chunkString(text: string, size: number): Generator<string> {
  for (let i = 0; i < text.length; i += size) yield text.slice(i, i + size);
}

/** 造一个稳定可算的 usage，便于断言 */
function usageFor(request: ChatRequest, text: string): {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
} {
  const promptChars = request.messages.reduce((n, m) => n + JSON.stringify(m).length, 0);
  const promptTokens = Math.ceil(promptChars / 4);
  const completionTokens = Math.ceil(text.length / 4);
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}
