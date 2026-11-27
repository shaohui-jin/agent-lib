/**
 * 上下文预算估算与裁剪。
 *
 * 刻意**不引 tokenizer**（见教程 00）：不同模型切分规则不同，手写的一定不准。
 * 这里做两件事，各自用不同精度：
 *
 * - **预算估算**用近似值 + 安全余量。目的是「不超上下文」，不需要精确到个位。
 * - **记账**完全交给上游的 usage 字段（见 trace/recorder.ts），零近似。
 *
 * 若将来需要更准的估算，正确做法是按 model 查询字符/token 比率表，
 * 而不是引入一个 tokenizer 依赖。
 */

import type { Message } from "./messages.ts";

/**
 * 默认估算比率：每 token 约 2.5 个字符（中英混排的经验值）。
 *
 * 中文字符通常 1 token ≈ 1~1.5 字符，英文约 1 token ≈ 4 字符。
 * 取 2.5 是偏保守的折中——宁可多算，不要少算。
 */
export const DEFAULT_CHARS_PER_TOKEN = 2.5;

/** 每条消息的固定开销（role、分隔符等），多数协议约 4 token */
export const MESSAGE_OVERHEAD_TOKENS = 4;

export interface EstimateOptions {
  charsPerToken?: number;
  /** 每条消息的额外开销 */
  messageOverhead?: number;
}

/** 粗略估算一段文本的 token 数 */
export function estimateTextTokens(
  text: string,
  charsPerToken: number = DEFAULT_CHARS_PER_TOKEN,
): number {
  if (text === "") return 0;
  return Math.ceil(text.length / charsPerToken);
}

/** 估算单条消息的 token 数 */
export function estimateMessageTokens(
  message: Message,
  options: EstimateOptions = {},
): number {
  const { charsPerToken = DEFAULT_CHARS_PER_TOKEN, messageOverhead = MESSAGE_OVERHEAD_TOKENS } =
    options;

  let chars = 0;

  switch (message.role) {
    case "system":
    case "tool":
      chars = message.content.length;
      break;

    case "user":
      chars =
        typeof message.content === "string"
          ? message.content.length
          : message.content.reduce(
              (n, p) => n + (p.type === "text" ? p.text.length : 0),
              0,
            );
      break;

    case "assistant":
      chars = message.content.length;
      // 工具调用的参数是真实 token 消耗，不能忽略
      for (const call of message.toolCalls ?? []) {
        chars += call.name.length + call.arguments.length;
      }
      if (message.reasoning) chars += message.reasoning.length;
      break;
  }

  return messageOverhead + Math.ceil(chars / charsPerToken);
}

/** 估算整个历史的 token 数 */
export function estimateTokens(
  messages: readonly Message[],
  options: EstimateOptions = {},
): number {
  let total = 0;
  for (const m of messages) total += estimateMessageTokens(m, options);
  return total;
}

export interface TrimOptions extends EstimateOptions {
  /** 上下文窗口上限（token） */
  limit: number;
  /**
   * 为本次响应预留的 token。裁剪目标是 limit - reserve，
   * 否则历史刚好填满时模型没有空间输出。
   */
  reserveForResponse?: number;
  /**
   * 至少保留多少条最近消息（不论是否超限）。
   * 保证模型总能看到最近的上下文，即使它们自己就超了预算。
   */
  keepAtLeast?: number;
}

export interface TrimResult {
  messages: Message[];
  /** 被丢弃的消息条数 */
  dropped: number;
  /** 裁剪后的估算 token 数 */
  estimatedTokens: number;
  /** 说明用了哪种策略；none 表示没裁剪 */
  strategy: "none" | "drop-oldest" | "keep-tail-over-budget";
  /** 裁剪后仍超预算（keepAtLeast 兜底所致），调用方应据此警告或拒绝 */
  overBudget: boolean;
}

/**
 * 从最旧的消息开始丢弃，直到落入预算。
 *
 * 刻意**不做摘要压缩**（compaction）——那是 M4 的事。这里只做机械裁剪，
 * 因为「静默改写历史」会破坏「模型可见即已记录」这条不变量：
 * 如果历史被改写过，日志与请求就对不上了。
 *
 * 裁剪的正确做法是**丢弃 + 在日志里记一条裁剪事件**，而不是改写。
 * 目前连记录都没做，属于已知缺口（见教程 04 的「还没解决什么」）。
 */
export function trimToBudget(
  messages: readonly Message[],
  options: TrimOptions,
): TrimResult {
  const { limit, reserveForResponse = 0, keepAtLeast = 1 } = options;
  const budget = Math.max(0, limit - reserveForResponse);
  const estimated = estimateTokens(messages, options);

  if (estimated <= budget) {
    return {
      messages: [...messages],
      dropped: 0,
      estimatedTokens: estimated,
      strategy: "none",
      overBudget: false,
    };
  }

  // 从头开始丢。system 消息永远保留（位置 0），因为它定义行为
  const system = messages[0]?.role === "system" ? messages[0] : undefined;
  const rest = system ? messages.slice(1) : messages.slice();
  const systemTokens = system ? estimateMessageTokens(system, options) : 0;

  let current = estimated;
  let start = 0;

  // 逐条从最旧丢弃，直到落入预算
  while (current > budget && rest.length - start > keepAtLeast) {
    const dropped = rest[start]!;
    current -= estimateMessageTokens(dropped, options);
    start += 1;
  }

  const kept = rest.slice(start);
  const out = system ? [system, ...kept] : kept;
  const finalTokens = systemTokens + estimateTokens(kept, options);
  const hitFloor = finalTokens > budget;

  return {
    messages: out,
    dropped: start,
    estimatedTokens: finalTokens,
    // keepAtLeast 兜底时，保留数量已到下限，仍然超预算
    strategy: hitFloor ? "keep-tail-over-budget" : "drop-oldest",
    overBudget: hitFloor,
  };
}

/**
 * 修复工具调用与结果的对齐。
 *
 * 裁剪有个危险的副作用：如果丢弃的边界正好落在「assistant 调了工具」
 * 和「tool 返回结果」之间，留下的历史就变成「有工具消息但没有对应的
 * assistant 调用」，多数厂商直接 400。
 *
 * 这个函数把这种悬空消息清掉。它是裁剪的**必要配套**，不是可选优化。
 */
export function repairToolPairing(messages: readonly Message[]): Message[] {
  const out: Message[] = [];
  /** 当前开放的 toolCallId 集合；tool 消息必须落在其中 */
  let open = new Set<string>();

  for (const m of messages) {
    if (m.role === "assistant") {
      const ids = (m.toolCalls ?? []).map((c) => c.id);
      out.push(m);
      open = new Set(ids);
      continue;
    }

    if (m.role === "tool") {
      if (open.has(m.toolCallId)) {
        out.push(m);
        open.delete(m.toolCallId);
      }
      // 悬空的 tool 消息直接丢弃：没有对应的 assistant 调用，发出去必报错
      continue;
    }

    // system / user 打断工具序列时，之前未完成的调用已无意义
    out.push(m);
    open = new Set();
  }

  return out;
}
