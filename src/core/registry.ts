/**
 * 工具注册表：按名分发，带执行超时与错误回灌。
 *
 * 关键约定：**工具错误不抛出，而是作为结果文本返回给模型。**
 *
 * 模型看到 `Error: file not found` 往往能自我纠正（换个路径再试），
 * 而抛出异常会让整个 turn 直接失败。这是 Agent 与普通函数调用的核心差别——
 * 错误是模型可以处理的输入，不是程序崩溃。
 */

import type { ToolCall, ToolSchema } from "./messages.ts";

export interface ToolContext {
  /** 取消信号。显式允许 undefined，便于直接透传可选的 signal */
  signal?: AbortSignal | undefined;
}

export interface ToolDefinition<A = unknown> {
  name: string;
  description: string;
  /** 给模型看的 JSON Schema */
  parameters: Record<string, unknown>;
  /** 运行时校验 + 类型收窄。失败应抛错，会被转成错误结果 */
  parse: (raw: unknown) => A;
  /** 执行。抛出的异常会被捕获并转成错误结果 */
  execute: (args: A, ctx: ToolContext) => Promise<string>;
  /** 超时毫秒数，默认 30s */
  timeoutMs?: number;
}

export interface ToolExecResult {
  ok: boolean;
  output: string;
  /** 执行耗时 */
  ms: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

export class ToolRegistry {
  readonly #tools = new Map<string, ToolDefinition<unknown>>();
  readonly #timeoutMs: number;

  constructor(options: { timeoutMs?: number } = {}) {
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  register<A>(definition: ToolDefinition<A>): this {
    if (this.#tools.has(definition.name)) {
      throw new Error(`工具 ${definition.name} 已注册`);
    }
    this.#tools.set(definition.name, definition as ToolDefinition<unknown>);
    return this;
  }

  get size(): number {
    return this.#tools.size;
  }

  has(name: string): boolean {
    return this.#tools.has(name);
  }

  /** 给模型看的工具描述 */
  schemas(): ToolSchema[] {
    return [...this.#tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  /**
   * 执行一次工具调用。
   *
   * 三种失败都转成 ok=false 的结果，而不是抛出：
   * 1. 工具不存在（模型幻觉出一个工具名）
   * 2. 参数校验失败（模型给的 JSON 不合 schema）
   * 3. 执行抛错 / 超时
   */
  async execute(call: ToolCall, ctx: ToolContext = {}): Promise<ToolExecResult> {
    const startedAt = performance.now();
    const elapsed = () => Math.round(performance.now() - startedAt);

    const tool = this.#tools.get(call.name);
    if (!tool) return this.#unknownTool(call, elapsed);

    // 参数解析：模型可能给出不完整或非法的 JSON
    let rawArgs: unknown;
    try {
      rawArgs = JSON.parse(call.arguments);
    } catch {
      return {
        ok: false,
        output: `Error: 工具 "${call.name}" 的参数不是合法 JSON：${truncate(call.arguments, 200)}`,
        ms: elapsed(),
      };
    }

    return this.#run(tool, call, rawArgs, ctx, elapsed);
  }

  /**
   * 用已解析的参数执行。供流水线的 rewrite 分支使用——
   * 参数被钩子改写后，不能拿原始字符串再 parse 一遍。
   */
  async executeWithArgs(
    call: ToolCall,
    args: unknown,
    ctx: ToolContext = {},
  ): Promise<ToolExecResult> {
    const startedAt = performance.now();
    const elapsed = () => Math.round(performance.now() - startedAt);

    const tool = this.#tools.get(call.name);
    if (!tool) return this.#unknownTool(call, elapsed);

    return this.#run(tool, call, args, ctx, elapsed);
  }

  #unknownTool(call: ToolCall, elapsed: () => number): ToolExecResult {
    const available = [...this.#tools.keys()].join(", ") || "（无）";
    return {
      ok: false,
      output: `Error: 不存在名为 "${call.name}" 的工具。可用工具：${available}`,
      ms: elapsed(),
    };
  }

  async #run(
    tool: ToolDefinition<unknown>,
    call: ToolCall,
    rawArgs: unknown,
    ctx: ToolContext,
    elapsed: () => number,
  ): Promise<ToolExecResult> {
    let args: unknown;
    try {
      args = tool.parse(rawArgs);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        output: `Error: 工具 "${call.name}" 的参数校验失败：${message}`,
        ms: elapsed(),
      };
    }

    // 执行 + 超时 + 取消
    const timeoutMs = tool.timeoutMs ?? this.#timeoutMs;
    try {
      const output = await withTimeout(tool.execute(args, ctx), timeoutMs, ctx.signal);
      return { ok: true, output, ms: elapsed() };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `Error: ${message}`, ms: elapsed() };
    }
  }
}

/** 超时 + 外部取消。两者都以抛错的形式表达，由调用方转成错误结果 */
async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new Error("已取消");

  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`执行超时（${timeoutMs}ms）`)), timeoutMs);
    // unref 让进程不被这个定时器拖住
    timer.unref?.();

    if (signal) {
      onAbort = () => reject(new Error("已取消"));
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });

  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…（共 ${text.length} 字符）`;
}

/** 便捷定义函数，保留参数类型 */
export function defineTool<A>(definition: ToolDefinition<A>): ToolDefinition<A> {
  return definition;
}
