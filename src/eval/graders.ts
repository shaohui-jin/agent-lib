/**
 * 评分器：判断一次运行是否完成了用例目标。
 *
 * 四种类型覆盖实际需要。每个评分器只关心「这一项通过没有」，
 * 不关心怎么跑——所以它们能被任何 runner 复用。
 */

import { validate as validateSchema } from "../core/schema.ts";
import type { SessionEvent } from "../trace/events.ts";

export interface GradeContext {
  /** 本轮产生的全部事件 */
  events: readonly SessionEvent[];
  /** 最终回复文本 */
  text: string;
  /** 结束原因 */
  reason: string;
}

export interface GradeResult {
  passed: boolean;
  /** 失败原因，写给人看 */
  detail?: string;
}

export type Grader =
  /** 最终文本必须包含这些子串（全部） */
  | { type: "contains"; all: string[] }
  /** 最终文本必须包含任一子串 */
  | { type: "contains-any"; any: string[] }
  /** 最终文本必须匹配正则 */
  | { type: "matches"; pattern: string }
  /** 最终文本经 JSON.parse 后必须符合 schema */
  | { type: "json-schema"; schema: Record<string, unknown> }
  /** 必须（或必须不）调用指定工具 */
  | { type: "tool-usage"; expect: "call" | "not-call"; tool: string }
  /** 必须调用过工具，且调用次数在范围内 */
  | { type: "tool-count"; min?: number; max?: number }
  /**
   * 由另一个模型判断。需要 runner 注入评判函数，
   * 因为评分器本身不该依赖 provider。
   */
  | { type: "llm-judge"; rubric: string };

export type JudgeFn = (input: {
  question: string;
  answer: string;
  rubric: string;
}) => Promise<{ pass: boolean; reason: string }>;

export async function grade(
  grader: Grader,
  ctx: GradeContext,
  options: { judge?: JudgeFn; question?: string } = {},
): Promise<GradeResult> {
  switch (grader.type) {
    case "contains": {
      const missing = grader.all.filter((s) => !ctx.text.includes(s));
      return missing.length === 0
        ? { passed: true }
        : { passed: false, detail: `回答缺少：${missing.map((s) => `"${s}"`).join(", ")}` };
    }

    case "contains-any": {
      const hit = grader.any.some((s) => ctx.text.includes(s));
      return hit
        ? { passed: true }
        : { passed: false, detail: `回答不含任何期望内容：${grader.any.join(" / ")}` };
    }

    case "matches": {
      let re: RegExp;
      try {
        re = new RegExp(grader.pattern);
      } catch {
        return { passed: false, detail: `评分用的正则本身非法：${grader.pattern}` };
      }
      return re.test(ctx.text)
        ? { passed: true }
        : { passed: false, detail: `回答不匹配 /${grader.pattern}/` };
    }

    case "json-schema": {
      let parsed: unknown;
      try {
        parsed = JSON.parse(extractJson(ctx.text));
      } catch {
        return { passed: false, detail: "回答里找不到合法 JSON" };
      }
      const result = validateSchema(parsed, grader.schema as never);
      return result.ok
        ? { passed: true }
        : { passed: false, detail: `JSON 不符合 schema：${JSON.stringify(result.issues)}` };
    }

    case "tool-usage": {
      const called = ctx.events.some((e) => e.t === "tool/call" && e.name === grader.tool);
      if (grader.expect === "call" && !called) {
        return { passed: false, detail: `没有调用工具 ${grader.tool}` };
      }
      if (grader.expect === "not-call" && called) {
        return { passed: false, detail: `不该调用工具 ${grader.tool}，但调用了` };
      }
      return { passed: true };
    }

    case "tool-count": {
      const count = ctx.events.filter((e) => e.t === "tool/call").length;
      if (grader.min !== undefined && count < grader.min) {
        return { passed: false, detail: `工具调用 ${count} 次，少于下限 ${grader.min}` };
      }
      if (grader.max !== undefined && count > grader.max) {
        return { passed: false, detail: `工具调用 ${count} 次，超过上限 ${grader.max}` };
      }
      return { passed: true };
    }

    case "llm-judge": {
      if (!options.judge) {
        return { passed: false, detail: "用例需要 LLM 评判，但 runner 未提供 judge" };
      }
      const verdict = await options.judge({
        question: options.question ?? "",
        answer: ctx.text,
        rubric: grader.rubric,
      });
      return verdict.pass
        ? { passed: true }
        : { passed: false, detail: `评判不通过：${verdict.reason}` };
    }
  }
}

/** 从可能带 markdown 包裹的文本中抽出 JSON */
export function extractJson(text: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  if (fenced?.[1]) return fenced[1].trim();

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) return text.slice(start, end + 1);

  return text;
}
