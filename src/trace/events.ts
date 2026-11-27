/**
 * 会话事件：系统的唯一事实源。
 *
 * 设计不变量（比任何实现细节都重要）：
 *
 * 1. **模型可见即已记录。** 任何进入模型上下文的输入，必须先有对应事件。
 *    历史不是内存里的数组，而是每次从这份日志投影出来的（见 project.ts）。
 *
 * 2. **append-only。** 事件只追加，从不修改或删除。这让重放、恢复、
 *    评测、调试读的是同一份数据，不可能出现日志与真实行为不一致。
 *
 * 为什么把「请求本身」也记下来（llm/request）：如果只记响应，投影出的历史
 * 永远是「我们认为发出去的」，而无法证明「实际发出去的是什么」。
 * 记下请求才能让 S8 那条「投影 == 请求」的断言成立。
 */

import type { Message, ToolCall, ToolSchema, Usage, UserMessage } from "../core/messages.ts";

/** 一轮终止的原因 */
export type TurnEndReason = "final" | "maxSteps" | "aborted" | "error";

export type SessionEvent =
  /** 一轮开始，携带触发它的用户输入 */
  | { t: "turn/start"; turnId: string; ts: number; input: UserMessage }
  /** 一步开始。一步 = 一次模型请求 + 它触发的工具调用 */
  | { t: "step/start"; turnId: string; step: number; ts: number }
  /** 实际发给模型的完整请求，是「模型可见即已记录」的落点 */
  | {
      t: "llm/request";
      turnId: string;
      step: number;
      ts: number;
      model: string;
      messages: Message[];
      tools: ToolSchema[];
    }
  /** 模型响应。失败时 ok=false，text/toolCalls 为空 */
  | {
      t: "llm/response";
      turnId: string;
      step: number;
      ts: number;
      ok: boolean;
      text: string;
      toolCalls: ToolCall[];
      reasoning?: string;
      usage?: Usage;
      /** ok=false 时的错误描述 */
      error?: string;
    }
  /** 即将执行一次工具调用。与 tool/result 必须成对 */
  | {
      t: "tool/call";
      turnId: string;
      step: number;
      ts: number;
      callId: string;
      name: string;
      /** 已解析的参数，便于人工阅读；原始字符串在 llm/response 里 */
      args: unknown;
    }
  /**
   * 工具执行结果。**失败也要落一条**（ok=false + output 为错误文本），
   * 否则投影时会出现「有 call 无 result」的缺口，模型会看到不完整的对话。
   */
  | {
      t: "tool/result";
      turnId: string;
      step: number;
      ts: number;
      callId: string;
      ok: boolean;
      output: string;
      ms: number;
    }
  | { t: "step/end"; turnId: string; step: number; ts: number }
  | { t: "turn/end"; turnId: string; ts: number; reason: TurnEndReason };

/** 事件类型的字面量联合，便于 narrowing 与校验 */
export type SessionEventType = SessionEvent["t"];

const KNOWN_TYPES: ReadonlySet<string> = new Set<SessionEventType>([
  "turn/start",
  "step/start",
  "llm/request",
  "llm/response",
  "tool/call",
  "tool/result",
  "step/end",
  "turn/end",
]);

/** 运行时类型守卫，用于读取日志时拒绝脏数据 */
export function isSessionEvent(value: unknown): value is SessionEvent {
  if (typeof value !== "object" || value === null) return false;
  const t = (value as { t?: unknown }).t;
  return typeof t === "string" && KNOWN_TYPES.has(t);
}
