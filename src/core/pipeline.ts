/**
 * 工具执行流水线：pre-execute → execute → post-execute。
 *
 * 为什么要有这两个钩子（而不是把逻辑塞进每个工具）：
 *
 * - 策略是**横切关注点**。审批、限流、脱敏、日志不能要求每个工具各自实现一遍，
 *   否则新增工具时必然漏。有了钩子，「能不能插策略」就从脚本变成了库。
 * - 工具作者只该关心「这个工具做什么」，不该关心「谁有权调用」「日志怎么脱敏」。
 *
 * 借鉴 DSH 的 tools/pre-execute → tools/execute → tools/post-execute，
 * 但只做最小版：两个钩子，一个责任链。
 */

import type { ToolCall } from "./messages.ts";
import type { ToolContext, ToolExecResult, ToolRegistry } from "./registry.ts";
import { resolve } from "node:path";

/** preExecute 的裁决 */
export type PreDecision =
  /** 放行 */
  | { action: "allow" }
  /** 拒绝本次调用，理由会回灌给模型 */
  | { action: "deny"; reason: string }
  /** 改写参数。改写后的参数重新走 parse 校验 */
  | { action: "rewrite"; args: unknown };

export interface ToolHook {
  /** 钩子名，用于日志与排查 */
  name: string;
  /**
   * 是否作用于该次调用。不实现表示作用于全部。
   * 让同一个钩子可以只管 fs 类工具，不碰 http。
   */
  match?: (call: ToolCall) => boolean;
  /** 执行前裁决：审批、限流、参数改写 */
  preExecute?: (call: ToolCall, ctx: ToolContext) => Promise<PreDecision> | PreDecision;
  /** 执行后变换：裁剪、脱敏、格式统一 */
  postExecute?: (
    call: ToolCall,
    output: string,
    ctx: ToolContext,
  ) => Promise<string> | string;
}

export interface PipelineOptions {
  registry: ToolRegistry;
  hooks?: readonly ToolHook[];
}

/** 带钩子的执行器 */
export class ToolPipeline {
  readonly #registry: ToolRegistry;
  readonly #hooks: readonly ToolHook[];

  constructor(options: PipelineOptions) {
    this.#registry = options.registry;
    this.#hooks = options.hooks ?? [];
  }

  get size(): number {
    return this.#registry.size;
  }

  get registry(): ToolRegistry {
    return this.#registry;
  }

  /** 给模型看的工具描述。转发给内层 registry */
  schemas() {
    return this.#registry.schemas();
  }

  /** 按名判断是否存在 */
  has(name: string): boolean {
    return this.#registry.has(name);
  }

  /**
   * 执行一次调用，依次经过 pre → execute → post。
   *
   * 与 ToolRegistry.execute 一样，**所有失败都转成 ok=false 的结果**，
   * 不抛出。拒绝（deny）也是结果，因为模型需要知道为什么被拒绝。
   */
  async execute(call: ToolCall, ctx: ToolContext = {}): Promise<ToolExecResult> {
    const startedAt = performance.now();
    const elapsed = () => Math.round(performance.now() - startedAt);
    const applicable = this.#hooks.filter((h) => !h.match || h.match(call));

    // ---- pre-execute ----
    let effectiveArgs: unknown | undefined;
    let rewritten = false;

    for (const hook of applicable) {
      if (!hook.preExecute) continue;
      let decision: PreDecision;
      try {
        decision = await hook.preExecute(call, ctx);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          output: `Error: 工具调用被前置检查中断（${hook.name}）：${message}`,
          ms: elapsed(),
        };
      }

      if (decision.action === "deny") {
        return {
          ok: false,
          output: `Error: 工具调用被拒绝${hook.name === "default" ? "" : `（${hook.name}）`}：${decision.reason}`,
          ms: elapsed(),
        };
      }
      if (decision.action === "rewrite") {
        effectiveArgs = decision.args;
        rewritten = true;
      }
    }

    // ---- execute ----
    let result: ToolExecResult;

    if (rewritten) {
      // 参数被改写时，不能用原来的字符串再 parse 一遍，
      // 要让 registry 用新参数直接执行。这里复用一个内部入口。
      result = await this.#registry.executeWithArgs(call, effectiveArgs, ctx);
    } else {
      result = await this.#registry.execute(call, ctx);
    }

    // ---- post-execute ----
    // 失败的结果也要过 postExecute：脱敏规则对错误消息同样适用
    let output = result.output;
    for (const hook of applicable) {
      if (!hook.postExecute) continue;
      try {
        output = await hook.postExecute(call, output, ctx);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // 后置钩子失败不该丢掉工具的真实输出，但要让调用方知道
        return {
          ok: false,
          output: `Error: 工具输出后处理失败（${hook.name}）：${message}\n原始输出：${truncate(output, 500)}`,
          ms: elapsed(),
        };
      }
    }

    return { ok: result.ok, output, ms: elapsed() };
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/* ------------------------------------------------------------------ *
 * 内置钩子
 * ------------------------------------------------------------------ */

/**
 * 路径白名单：只允许访问指定根目录下的文件。
 *
 * 注意这里做了**路径解析**而不只是字符串比较：模型给"."或"a.ts"这类
 * 相对路径是正常用法，直接比对字符串会全部拒绝。所以先相对 cwd 解析
 * 成绝对路径，再判断是否在允许范围内。
 *
 * 局限（必须在文档里说清）：它挡不住 TOCTOU 竞态与硬链接，
 * 真正的安全边界要靠进程级沙箱。这一层防的是「模型猜错路径或被诱导」。
 */
export function allowPaths(roots: readonly string[], cwd?: string): ToolHook {
  const base = cwd ?? process.cwd();
  const normalized = roots.map((r) => normalizeAbs(resolve(base, r)));

  return {
    name: "allowPaths",
    // 只管带 path 参数的工具
    match: (call) => {
      try {
        const args = JSON.parse(call.arguments) as Record<string, unknown>;
        return typeof args.path === "string";
      } catch {
        return false;
      }
    },
    preExecute: (call) => {
      const args = JSON.parse(call.arguments) as { path: string };
      const abs = normalizeAbs(resolve(base, args.path));

      if (!normalized.some((root) => isSubPath(abs, root))) {
        return {
          action: "deny",
          reason: `路径 "${args.path}" 不在允许范围内（允许：${roots.join(", ")}）`,
        };
      }
      return { action: "allow" };
    },
  };
}

/** 归一成绝对路径形式：统一分隔符，去掉末尾斜杠 */
function normalizeAbs(p: string): string {
  const s = p.replace(/\\/g, "/");
  return s.length > 1 ? s.replace(/\/+$/, "") : s;
}

/** child 是否在 parent 之内（含相等） */
function isSubPath(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}/`);
}

/** 输出体积上限：超出则截断并说明 */
export function limitOutput(maxChars: number): ToolHook {
  return {
    name: "limitOutput",
    postExecute: (_call, output) => {
      if (output.length <= maxChars) return output;
      return `${output.slice(0, maxChars)}\n…（输出被截断，原始长度 ${output.length} 字符）`;
    },
  };
}

/** 密钥掩码：防泄漏进模型上下文 */
export function redactSecrets(patterns: readonly RegExp[] = DEFAULT_SECRET_PATTERNS): ToolHook {
  return {
    name: "redactSecrets",
    postExecute: (_call, output) => {
      let out = output;
      for (const re of patterns) {
        out = out.replace(re, (match) => maskSecret(match));
      }
      return out;
    },
  };
}

/** 常见密钥形态。宁可按误报处理，也不要泄漏 */
export const DEFAULT_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(sk-[A-Za-z0-9_-]{16,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
  /\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g,
  // 形如 api_key = "..." / token: "..." 的赋值
  /\b(api[_-]?key|token|secret|password)\s*[:=]\s*["']([^"']{8,})["']/gi,
];

function maskSecret(match: string): string {
  if (match.length <= 8) return "***";
  return `${match.slice(0, 4)}***${match.slice(-2)}`;
}

/** 只读模式：把有副作用的工具挡掉 */
export function readOnly(deniedTools: readonly string[]): ToolHook {
  const denied = new Set(deniedTools);
  return {
    name: "readOnly",
    match: (call) => denied.has(call.name),
    preExecute: (call) => ({
      action: "deny",
      reason: `当前为只读模式，工具 "${call.name}" 不可用`,
    }),
  };
}


