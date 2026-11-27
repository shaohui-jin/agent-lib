/**
 * 消息与工具调用的规范类型。
 *
 * 这些类型是「模型看见的世界」——它们既用于组装请求，也是日志投影的产物。
 * 刻意保持与 OpenAI 协议同构，但不依赖其 SDK 类型（零依赖原则）。
 */

export interface TextPart {
  type: "text";
  text: string;
}

export interface ImagePart {
  type: "image";
  /** data: URL 或 http(s) URL */
  url: string;
}

export type ContentPart = TextPart | ImagePart;

export interface SystemMessage {
  role: "system";
  content: string;
}

export interface UserMessage {
  role: "user";
  content: string | ContentPart[];
}

export interface AssistantMessage {
  role: "assistant";
  /** 纯文本回复；有工具调用时可能为空串 */
  content: string;
  toolCalls?: ToolCall[];
  /** 推理模型的思维链，仅透传不消费 */
  reasoning?: string;
}

export interface ToolResultMessage {
  role: "tool";
  toolCallId: string;
  content: string;
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage;

/** 模型请求的一次工具调用 */
export interface ToolCall {
  id: string;
  name: string;
  /**
   * 原始 JSON 字符串。
   *
   * 刻意不做解析后存储：流式增量必须以字符串拼接，任何提前 parse
   * 都会在分片处失败。解析推迟到工具执行前（core/tool.ts 的 parse）。
   */
  arguments: string;
}

/** 单次请求的 token 用量，来自上游 usage 字段 */
export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** 缓存命中的输入 token，部分厂商提供 */
  cachedTokens?: number;
  /** 推理 token，部分厂商提供 */
  reasoningTokens?: number;
}

/** 工具的 JSON Schema 描述，用于组装请求 */
export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
