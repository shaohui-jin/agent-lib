/**
 * Agent 主循环：turn / step 状态机。
 *
 * 结构：
 *
 *   turn   = 一次用户输入触发的完整交互
 *   step   = 一次模型请求 + 它触发的所有工具执行
 *
 *   一个 turn 包含 0 到多个 step，直到模型给出不含工具调用的回复，
 *   或触发停止条件（maxSteps / aborted / error）。
 *
 * 核心原则：**每一步都先写日志，再从日志投影历史**。
 * 不存在「内存里维护一份 messages 顺便写日志」这种写法——那会有两套真相。
 */

import type { AssistantMessage, Message, ToolCall, ToolSchema, UserMessage } from "./messages.ts";
import { trimToBudget, repairToolPairing } from "./context.ts";
import { LlmError, type ChatRequest, type ChatResponse, type Provider, type StreamChunk } from "../providers/provider.ts";
import type { SessionEvent, TurnEndReason } from "../trace/events.ts";
import type { EventLog } from "../trace/log.ts";
import { deriveMessages, validate } from "../trace/project.ts";
import type { ToolExecResult, ToolContext } from "./registry.ts";

/** Agent 需要的最小工具能力。ToolRegistry 与 ToolPipeline 都满足 */
export interface ToolExecutor {
  readonly size: number;
  schemas(): ToolSchema[];
  execute(call: ToolCall, ctx?: ToolContext): Promise<ToolExecResult>;
}

export interface AgentOptions {
  provider: Provider;
  model: string;
  log: EventLog;
  /** 系统提示词；每轮恒定 */
  system?: string;
  /** 工具执行器；ToolRegistry 或 ToolPipeline */
  tools?: ToolExecutor;
  /** 单轮最大步数，默认 8 */
  maxSteps?: number;
  /** 上下文窗口 token 上限；不传表示不裁剪 */
  contextLimit?: number;
  /** 为响应预留的 token */
  reserveForResponse?: number;
  /**
   * 开发模式：每步之后校验不变量。生产环境应关闭
   * （投影是 O(n)，大日志下会明显变慢）。
   */
  strict?: boolean;
}

/**
 * 流式增量。只用于实时展示，**不进日志**。
 *
 * 为什么不复用 SessionEvent：事件是事实源，每个 token 都写一条会让日志
 * 膨胀几十倍，还会稀释「投影 == 请求」的语义。过程数据走独立通道。
 */
export type StreamDelta =
  | { kind: "text"; delta: string }
  | { kind: "reasoning"; delta: string };

export interface RunInput {
  /** 用户输入。字符串会被包成 UserMessage */
  input: string | UserMessage;
  /** 取消信号 */
  signal?: AbortSignal;
  /** 每产生一条事件时的回调，用于实时展示控制流与工具结果 */
  onEvent?: (event: SessionEvent) => void;
  /** 流式增量回调，只用于实时展示，不进日志 */
  onDelta?: (delta: StreamDelta) => void;
}

export interface RunResult {
  turnId: string;
  /** 最终回复文本；未正常结束时为空串 */
  text: string;
  reason: TurnEndReason;
  /** 本轮消耗的步数 */
  steps: number;
  /** 本轮所有事件（已落盘） */
  events: SessionEvent[];
  /** reason === "error" 时的错误 */
  error?: Error;
}

export class Agent {
  readonly #provider: Provider;
  readonly #model: string;
  readonly #log: EventLog;
  readonly #system: string | undefined;
  readonly #tools: ToolExecutor | undefined;
  readonly #maxSteps: number;
  readonly #contextLimit: number | undefined;
  readonly #reserveForResponse: number;
  readonly #strict: boolean;

  #turnSeq = 0;

  constructor(options: AgentOptions) {
    this.#provider = options.provider;
    this.#model = options.model;
    this.#log = options.log;
    this.#system = options.system;
    this.#tools = options.tools;
    this.#maxSteps = options.maxSteps ?? 8;
    this.#contextLimit = options.contextLimit;
    this.#reserveForResponse = options.reserveForResponse ?? 0;
    this.#strict = options.strict ?? false;
  }

  /** 执行一轮完整交互 */
  async run(input: RunInput): Promise<RunResult> {
    const provider = this.#provider;
    const model = this.#model;
    const log = this.#log;
    const system = this.#system;
    const tools = this.#tools;
    const maxSteps = this.#maxSteps;
    const strict = this.#strict;

    /*
     * 先把本会话已有的事件读回来，再追加本轮事件。
     *
     * 关键：历史跨轮保留必须真的来自日志。若只在内存里累积，
     * 进程重启或外部追加就会让内存与磁盘分叉——那违反「日志即事实源」，
     * 也正是本项目要避免的两套真相。
     *
     * 代价是每次 run 多一次全量读。对话场景（几十轮、日志几 MB）可接受；
     * 追求更快应做增量投影，但那会引入缓存一致性问题，暂不做。
     */
    const prior = await log.read();
    const events: SessionEvent[] = [...prior.events];
    const priorCount = events.length;

    // 轮次编号接着历史续，而不是从 1 重来——否则第二轮仍叫 turn-1，
    // 日志里出现重复 ID，checkTurnPairing 会把它们判成「重复开始」。
    const priorTurns = new Set<string>();
    for (const e of events) {
      if (e.t === "turn/start") priorTurns.add(e.turnId);
    }
    let turnSeq = this.#turnSeq;
    let turnId: string;
    do {
      turnSeq += 1;
      turnId = `turn-${turnSeq}`;
    } while (priorTurns.has(turnId));
    this.#turnSeq = turnSeq;

    const userMessage: UserMessage =
      typeof input.input === "string"
        ? { role: "user", content: input.input }
        : input.input;

    /** 写一条事件：落盘 + 收集 + 回调 */
    const emit = async (event: SessionEvent): Promise<void> => {
      events.push(event);
      await log.append(event);
      input.onEvent?.(event);
    };

    const startedAt = Date.now();
    await emit({ t: "turn/start", turnId, ts: startedAt, input: userMessage });

    let reason: TurnEndReason = "error";
    let finalText = "";
    let steps = 0;
    let caught: Error | undefined;

    try {
      for (let step = 1; step <= maxSteps; step += 1) {
        // 取消检查放在步首：已经发出的请求不打断，避免半截响应污染日志
        if (input.signal?.aborted) {
          reason = "aborted";
          break;
        }

        steps = step;
        await emit({ t: "step/start", turnId, step, ts: Date.now() });

        // ---- 组装请求：历史从日志投影，不是内存数组 ----
        let messages = deriveMessages(events.slice(0, -1), { system });

        if (this.#contextLimit !== undefined) {
          const trimmed = trimToBudget(messages, {
            limit: this.#contextLimit,
            reserveForResponse: this.#reserveForResponse,
          });
          messages = repairToolPairing(trimmed.messages);
        }

        const toolSchemas = tools?.schemas() ?? [];
        const request: ChatRequest = {
          model,
          messages,
          tools: toolSchemas,
        };
        if (input.signal) request.signal = input.signal;

        // 记下「实际发出去的东西」——这是「投影 == 请求」断言能成立的前提
        await emit({
          t: "llm/request",
          turnId,
          step,
          ts: Date.now(),
          model,
          messages,
          tools: toolSchemas,
        });

        // ---- 调模型 ----
        let result: ChatResponse;
        try {
          result = await consumeStream(provider.stream(request), input.onDelta);
        } catch (err) {
          // 取消导致的错误不算失败
          if (input.signal?.aborted) {
            reason = "aborted";
            break;
          }
          const message = err instanceof Error ? err.message : String(err);
          await emit({
            t: "llm/response",
            turnId,
            step,
            ts: Date.now(),
            ok: false,
            text: "",
            toolCalls: [],
            error: message,
          });
          throw err;
        }

        await emit({
          t: "llm/response",
          turnId,
          step,
          ts: Date.now(),
          ok: true,
          text: result.text,
          toolCalls: result.toolCalls,
          ...(result.reasoning !== undefined ? { reasoning: result.reasoning } : {}),
          ...(result.usage !== undefined ? { usage: result.usage } : {}),
        });

        // ---- 没有工具调用 = 本轮结束 ----
        if (result.toolCalls.length === 0) {
          finalText = result.text;
          reason = "final";
          break;
        }

        // ---- 执行工具 ----
        if (!tools || tools.size === 0) {
          // 模型要调工具但没注册任何工具：当成错误，别静默忽略
          throw new LlmError("模型请求调用工具，但当前 Agent 未注册任何工具", {
            code: "TOOLS_UNAVAILABLE",
          });
        }

        await this.#executeTools({
          turnId,
          step,
          toolCalls: result.toolCalls,
          registry: tools,
          emit,
          signal: input.signal,
        });

        // 步数用完但仍有工具调用：交给循环外判断
        if (step === maxSteps) {
          reason = "maxSteps";
        }
      }

      // 步数耗尽且没有显式结束
      if (reason === "error" && steps >= maxSteps) reason = "maxSteps";
    } catch (err) {
      caught = err instanceof Error ? err : new Error(String(err));
      if (input.signal?.aborted) {
        reason = "aborted";
        caught = undefined;
      } else {
        reason = "error";
      }
    }

    await emit({ t: "turn/end", turnId, ts: Date.now(), reason });

    /*
     * strict 校验放在这里而非 catch 之前：它检查的是「日志自洽性」，
     * 与本轮是否成功无关。失败的轮次同样要求日志完整（有 turn/end、
     * 无孤立 tool/call），所以无论 reason 是什么都要校验。
     */
    if (strict) {
      const violations = validate(events);
      if (violations.length > 0) {
        const detail = violations.map((v) => `[${v.rule}] ${v.message}`).join("; ");
        const err = new Error(`日志不变量被破坏：${detail}`);
        // 已经捕获了原始错误时，保留它作为 cause
        if (caught) (err as Error & { cause?: unknown }).cause = caught;
        throw err;
      }
    }

    // events 现在含历史 + 本轮。对外只返回本轮，避免调用方重复处理旧事件。
    const turnEvents = events.slice(priorCount);
    const out: RunResult = { turnId, text: finalText, reason, steps, events: turnEvents };
    if (caught) out.error = caught;

    return out;
  }

  /** 读取本会话到目前为止的全部事件（供调试与 UI 使用） */
  async history(): Promise<SessionEvent[]> {
    const { events } = await this.#log.read();
    return events;
  }

  /** 并发执行一批工具调用，结果按原始顺序落日志 */
  async #executeTools(args: {
    turnId: string;
    step: number;
    toolCalls: ToolCall[];
    registry: ToolExecutor;
    emit: (event: SessionEvent) => Promise<void>;
    signal: AbortSignal | undefined;
  }): Promise<void> {
    const { turnId, step, toolCalls, registry, emit, signal } = args;

    // 先按顺序记下全部 call，再并发执行。若边执行边记录，
    // 日志里的 call 顺序会取决于完成速度，无法复现。
    for (const call of toolCalls) {
      await emit({
        t: "tool/call",
        turnId,
        step,
        ts: Date.now(),
        callId: call.id,
        name: call.name,
        args: safeParse(call.arguments),
      });
    }

    const results = await Promise.all(
      toolCalls.map((call) => registry.execute(call, { signal })),
    );

    // 结果按调用顺序写，与 call 一一对应
    for (let i = 0; i < toolCalls.length; i += 1) {
      const call = toolCalls[i]!;
      const r = results[i]!;
      await emit({
        t: "tool/result",
        turnId,
        step,
        ts: Date.now(),
        callId: call.id,
        ok: r.ok,
        output: r.output,
        ms: r.ms,
      });
    }
  }
}

/**
 * 把 provider 的生成器跑完，沿途转发流式增量，返回最终值。
 *
 * 只转发 text / reasoning：
 * - tool-call-delta 不转发。provider 已把分片聚合成完整调用，
 *   主循环再聚一遍就是两套真相；UI 上也没有价值，参数拼完才知道是什么。
 *
 * 这里**不做增量聚合**（那是 provider 的职责），只做转发。
 */
async function consumeStream(
  iter: AsyncGenerator<StreamChunk, ChatResponse, undefined>,
  onDelta?: (delta: StreamDelta) => void,
): Promise<ChatResponse> {
  for (;;) {
    const next = await iter.next();
    if (next.done) return next.value;

    const chunk = next.value;
    if (!onDelta) continue;

    /*
     * 展示层的回调抛错不该让 Agent 跑不完。
     * 流式输出是「锦上添花」——UI 坏了，回答本身仍然应该完成并落盘。
     * 所以这里吞掉异常，而不是让它冒到 run()。
     */
    try {
      if (chunk.type === "text") onDelta({ kind: "text", delta: chunk.delta });
      else if (chunk.type === "reasoning") onDelta({ kind: "reasoning", delta: chunk.delta });
    } catch {
      // 忽略：展示失败不影响主流程
    }
  }
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** 便捷工厂 */
export function createAgent(options: AgentOptions): Agent {
  return new Agent(options);
}

export type { Message, AssistantMessage };
