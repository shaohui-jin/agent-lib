/**
 * 从事件日志投影出模型历史。
 *
 * 这是「日志即事实源」的落点：模型看到的对话不是内存里维护的数组，
 * 而是每次从这里算出来的。好处是重放、恢复、评测、调试读同一份数据，
 * 不可能出现「日志记的和实际发的不一致」。
 *
 * 投影规则（顺序即语义，不可调整）：
 *
 *   turn/start     -> user 消息（该轮的输入）
 *   llm/response   -> assistant 消息（ok=false 的不投影，失败尝试不进历史）
 *   tool/result    -> tool 消息
 *
 * 刻意**不投影**的事件：step/start、step/end、tool/call、turn/end、llm/request。
 * 前四个是控制流，模型不需要看见；llm/request 是投影的**对照物**而非来源——
 * 拿它当来源会让「投影 == 请求」变成同义反复，断言就失去意义。
 */

import type { AssistantMessage, Message, ToolResultMessage } from "../core/messages.ts";
import type { SessionEvent } from "./events.ts";

export interface ProjectOptions {
  /**
   * 系统提示词。它不在事件流里，因为一轮之内恒定；
   * 传 undefined 表示不投影 system 消息（有些测试只需要对话部分）。
   */
  system?: string | undefined;
}

/** 投影结果，附带每条消息的来源事件下标，便于定位 */
export interface ProjectedMessage {
  message: Message;
  /** 产生这条消息的事件在数组中的下标；system 为 -1 */
  fromIndex: number;
}

/**
 * 把事件序列投影为模型历史。
 *
 * @param events 通常是「截止到某次 llm/request 之前的全部事件」
 */
export function deriveMessages(
  events: readonly SessionEvent[],
  options: ProjectOptions = {},
): Message[] {
  return describeMessages(events, options).map((p) => p.message);
}

/**
 * 与 deriveMessages 相同，但附带来源下标。
 * 调试「这条消息是哪来的」时用它。
 */
export function describeMessages(
  events: readonly SessionEvent[],
  options: ProjectOptions = {},
): ProjectedMessage[] {
  const out: ProjectedMessage[] = [];

  if (options.system !== undefined) {
    out.push({ message: { role: "system", content: options.system }, fromIndex: -1 });
  }

  /*
   * 先把每轮的「是否已结束」「是否有过成功响应」统计出来。
   *
   * 为什么要这个：一轮如果整体失败（上游 500、被取消），它的 user 输入
   * 留在历史里会变成一条「没人回答的提问」。下一轮再提问，模型就看到
   * 连续两条 user 消息，很可能去重复回答那条旧的。
   *
   * 但**不能简单地「没成功响应就丢」**：组装请求时本轮往往还没结束，
   * 此时必然还没有成功响应——那样会把当前这轮的提问也丢掉，请求里
   * 一条 user 都没有。所以判据是「已结束 且 从未成功」，两者同时成立才丢。
   */
  const turnState = new Map<string, { ended: boolean; hasOk: boolean }>();
  for (const ev of events) {
    if (ev.t === "turn/start") {
      if (!turnState.has(ev.turnId)) turnState.set(ev.turnId, { ended: false, hasOk: false });
    } else if (ev.t === "llm/response") {
      const s = turnState.get(ev.turnId);
      if (s && ev.ok) s.hasOk = true;
    } else if (ev.t === "turn/end") {
      const s = turnState.get(ev.turnId);
      if (s) s.ended = true;
    }
  }

  /** 这轮的提问是否该进历史 */
  const keepTurn = (turnId: string): boolean => {
    const s = turnState.get(turnId);
    if (!s) return true;
    // 进行中：保留（否则当前请求会丢掉自己的提问）
    if (!s.ended) return true;
    // 已结束：只有产出过成功响应才保留
    return s.hasOk;
  };

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;

    switch (ev.t) {
      case "turn/start":
        if (keepTurn(ev.turnId)) {
          out.push({ message: ev.input, fromIndex: i });
        }
        break;

      case "llm/response": {
        // 失败或中止的尝试不进入历史：模型不该看到自己上一次是怎么崩的
        if (!ev.ok) break;

        const msg: AssistantMessage = { role: "assistant", content: ev.text };
        if (ev.toolCalls.length > 0) msg.toolCalls = ev.toolCalls;
        if (ev.reasoning !== undefined) msg.reasoning = ev.reasoning;

        out.push({ message: msg, fromIndex: i });
        break;
      }

      case "tool/result": {
        const msg: ToolResultMessage = {
          role: "tool",
          toolCallId: ev.callId,
          content: ev.output,
        };
        out.push({ message: msg, fromIndex: i });
        break;
      }

      default:
        // 控制流事件，不投影
        break;
    }
  }

  return out;
}

/* ------------------------------------------------------------------ *
 * 不变量校验
 *
 * 这三个函数不是「顺手的工具」，而是这套设计能否成立的前提。
 * agent 主循环在开发模式下会调用它们（见 core/agent.ts）。
 * ------------------------------------------------------------------ */

export interface Violation {
  /** 违反的不变量名 */
  rule: "pairing" | "result-alignment" | "projection";
  message: string;
  /** 相关事件下标 */
  index?: number;
}

/**
 * 不变量 1：turn/start 与 turn/end 必须配对。
 * 未闭合的轮次说明进程在写入途中崩溃，日志仍可用但该轮不完整。
 */
export function checkTurnPairing(events: readonly SessionEvent[]): Violation[] {
  const violations: Violation[] = [];
  const open = new Map<string, number>();

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    if (ev.t === "turn/start") {
      if (open.has(ev.turnId)) {
        violations.push({
          rule: "pairing",
          message: `轮次 ${ev.turnId} 重复开始`,
          index: i,
        });
      }
      open.set(ev.turnId, i);
    } else if (ev.t === "turn/end") {
      if (!open.has(ev.turnId)) {
        violations.push({
          rule: "pairing",
          message: `轮次 ${ev.turnId} 有结束无开始`,
          index: i,
        });
      }
      open.delete(ev.turnId);
    }
  }

  for (const [turnId, index] of open) {
    violations.push({
      rule: "pairing",
      message: `轮次 ${turnId} 未闭合（可能进程被强杀）`,
      index,
    });
  }

  return violations;
}

/**
 * 不变量 2：每个 tool/call 必须有对应的 tool/result，且 id 对得上。
 *
 * 这条最重要——缺一条 result，模型下一轮就会看到「assistant 要调工具
 * 但没人给结果」的残缺历史，多数厂商会直接返回 400。
 */
export function checkToolResultAlignment(events: readonly SessionEvent[]): Violation[] {
  const violations: Violation[] = [];
  /** callId -> 是否已见到 result */
  const pending = new Map<string, number>();

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;

    if (ev.t === "tool/call") {
      if (pending.has(ev.callId)) {
        violations.push({
          rule: "result-alignment",
          message: `tool/call ${ev.callId} 重复`,
          index: i,
        });
      }
      pending.set(ev.callId, i);
    } else if (ev.t === "tool/result") {
      if (!pending.has(ev.callId)) {
        violations.push({
          rule: "result-alignment",
          message: `tool/result ${ev.callId} 找不到对应的 call`,
          index: i,
        });
      }
      pending.delete(ev.callId);
    }
  }

  for (const [callId, index] of pending) {
    violations.push({
      rule: "result-alignment",
      message: `tool/call ${callId} 缺少 result（模型将看到残缺历史）`,
      index,
    });
  }

  return violations;
}

/**
 * 不变量 3：投影结果必须等于当次真实请求的 messages。
 *
 * 这是整份日志可信的保证。它成立，「日志即事实源」才不是一个口号；
 * 它不成立，说明投影逻辑漏了某种事件，或请求被某处篡改过。
 *
 * 逐条比对而非比对序列化字符串：后者对字段顺序敏感，会有假阳性。
 */
export function checkProjectionMatchesRequests(events: readonly SessionEvent[]): Violation[] {
  const violations: Violation[] = [];
  let system: string | undefined;

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    if (ev.t !== "llm/request") continue;

    // 从该请求的消息里确认 system 提示词，再用它投影前序事件
    const sysMsg = ev.messages.find((m) => m.role === "system");
    system = sysMsg && sysMsg.role === "system" ? sysMsg.content : undefined;

    const expected = deriveMessages(events.slice(0, i), { system });
    const actual = ev.messages;

    if (expected.length !== actual.length) {
      violations.push({
        rule: "projection",
        message: `投影得到 ${expected.length} 条消息，请求中有 ${actual.length} 条`,
        index: i,
      });
      continue;
    }

    for (let k = 0; k < expected.length; k += 1) {
      const diff = firstDifference(expected[k]!, actual[k]!);
      if (diff) {
        violations.push({
          rule: "projection",
          message: `第 ${k} 条消息不一致：${diff}`,
          index: i,
        });
        break;
      }
    }
  }

  return violations;
}

/** 找出两条消息的第一处差异，用于给出可读的报错 */
function firstDifference(a: Message, b: Message): string | undefined {
  if (a.role !== b.role) return `role 不同（投影 ${a.role} / 请求 ${b.role}）`;

  if (a.role === "tool" && b.role === "tool") {
    if (a.toolCallId !== b.toolCallId) return `toolCallId 不同`;
    if (a.content !== b.content) return `content 不同`;
    return undefined;
  }

  if (a.role === "assistant" && b.role === "assistant") {
    if (a.content !== b.content) return `content 不同`;
    const ac = a.toolCalls ?? [];
    const bc = b.toolCalls ?? [];
    if (ac.length !== bc.length) return `toolCalls 数量不同（${ac.length} / ${bc.length}）`;
    for (let i = 0; i < ac.length; i += 1) {
      const x = ac[i]!;
      const y = bc[i]!;
      if (x.id !== y.id) return `toolCalls[${i}].id 不同`;
      if (x.name !== y.name) return `toolCalls[${i}].name 不同`;
      if (x.arguments !== y.arguments) return `toolCalls[${i}].arguments 不同`;
    }
    if (a.reasoning !== b.reasoning) return `reasoning 不同`;
    return undefined;
  }

  // system / user：逐字比对 content
  const as = contentToString(a);
  const bs = contentToString(b);
  return as === bs ? undefined : `content 不同`;
}

function contentToString(m: Message): string {
  const c = (m as { content: unknown }).content;
  return typeof c === "string" ? c : JSON.stringify(c);
}

/** 一次性跑全部不变量，返回汇总 */
export function validate(events: readonly SessionEvent[]): Violation[] {
  return [
    ...checkTurnPairing(events),
    ...checkToolResultAlignment(events),
    ...checkProjectionMatchesRequests(events),
  ];
}
