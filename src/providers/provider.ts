/**
 * Provider 接口：主循环通过它调模型。
 *
 * 定义成一个窄接口而非具体实现，是为了让主循环**可以用假 provider 测试**。
 * 这一点很重要——如果要连真实网络才能测循环，循环的边界条件基本测不到。
 */

import type { Message, ToolCall, ToolSchema, Usage } from "../core/messages.ts";

export interface ChatRequest {
  model: string;
  messages: Message[];
  tools: ToolSchema[];
  /** 温度等参数原样透传 */
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

/** 流式增量 */
export type StreamChunk =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  /** 工具调用参数增量。index 按首次出现顺序分配 */
  | { type: "tool-call-delta"; index: number; id?: string; name?: string; argumentsDelta: string }
  | { type: "usage"; usage: Usage };

/** 一次完整响应的聚合结果 */
export interface ChatResponse {
  text: string;
  reasoning?: string;
  toolCalls: ToolCall[];
  usage?: Usage;
  /** 上游返回的 finish_reason，如 "stop" / "tool_calls" / "length" */
  finishReason?: string;
}

/** 上游错误，带稳定 code 便于上层分类处理 */
export class LlmError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(
    message: string,
    options: { code: string; status?: number; retryable?: boolean; cause?: unknown },
  ) {
    super(message, { cause: options.cause });
    this.name = "LlmError";
    this.code = options.code;
    if (options.status !== undefined) this.status = options.status;
    this.retryable = options.retryable ?? false;
  }
}

export interface Provider {
  readonly name: string;
  /**
   * 发起一次请求。
   *
   * 错误处理有且只有两条合法路径，消费者都要处理：
   * - **抛出** `LlmError`：传输与协议层失败（连接断、HTTP 5xx、JSON 解析失败）
   * - **正常结束但内容表示失败**：由 finishReason 表达（如 "length"）
   *
   * 选择依据：能否确定「请求未生效」。能确定的抛（可安全重试），
   * 不确定的走 finishReason（可能已扣费）。
   */
  stream(request: ChatRequest): AsyncGenerator<StreamChunk, ChatResponse, undefined>;
}
