/**
 * 评测执行器：跑数据集、并发控制、失败重试、生成报表。
 *
 * 一条硬规则：**只有 baseline profile 才允许写 report.md**。
 * 免费/临时端点的模型名单与额度随时变，用它跑出来的数字不可复现，
 * 公布出去就是误导。违规时只在控制台打印临时结果。
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SessionEvent } from "../trace/events.ts";
import type { GradeResult, Grader, JudgeFn } from "./graders.ts";
export type { JudgeFn } from "./graders.ts";
import { grade } from "./graders.ts";

export interface EvalCase {
  /** 用例 ID，报表里用来定位 */
  id: string;
  /** 问给 Agent 的问题 */
  question: string;
  /** 评分规则，全部通过才算通过 */
  graders: Grader[];
  /** 该用例的资料目录（可选，相对 datadir） */
  dir?: string;
  /** 期望的结束原因，默认 final */
  expectReason?: string;
}

export interface CaseResult {
  id: string;
  question: string;
  passed: boolean;
  grades: { grader: Grader; result: GradeResult }[];
  /** 步数 */
  steps: number;
  /** 工具调用次数 */
  toolCalls: number;
  /** token 总量（缺 usage 时为 0） */
  tokens: number;
  /** 端到端耗时毫秒 */
  ms: number;
  /** 结束原因 */
  reason: string;
  /** 最终回答 */
  text: string;
  /** 运行层面的错误 */
  error?: string;
}

export interface RunAgentFn {
  (question: string, dir: string | undefined): Promise<{
    events: SessionEvent[];
    text: string;
    reason: string;
    steps: number;
  }>;
}

export interface RunEvalOptions {
  cases: readonly EvalCase[];
  runAgent: RunAgentFn;
  /** 资料根目录 */
  dataDir: string;
  /** 并发数，默认 2（免费端点限流严格） */
  concurrency?: number;
  /** 单个用例的额外重试次数，默认 0。只对运行失败重试，不重试评分失败 */
  retries?: number;
  /** 进度回调 */
  onProgress?: (done: number, total: number, result: CaseResult) => void;
  /** LLM 评判函数 */
  judge?: JudgeFn;
}

export interface EvalSummary {
  results: CaseResult[];
  total: number;
  passed: number;
  /** 通过率 0-1 */
  passRate: number;
  avgSteps: number;
  avgToolCalls: number;
  avgTokens: number;
  avgMs: number;
  /** 失败用例的 ID */
  failures: string[];
}

export async function runEval(options: RunEvalOptions): Promise<EvalSummary> {
  const { cases, runAgent, dataDir, judge } = options;
  const concurrency = Math.max(1, options.concurrency ?? 2);
  const retries = Math.max(0, options.retries ?? 0);

  const results: CaseResult[] = new Array(cases.length);
  let done = 0;

  // 简单的并发池：每次取一个未处理的下标
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, cases.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= cases.length) return;

      const result = await runOne(cases[index]!, { runAgent, dataDir, retries, judge });
      results[index] = result;
      done += 1;
      options.onProgress?.(done, cases.length, result);
    }
  });

  await Promise.all(workers);
  return summarize(results);
}

async function runOne(
  evalCase: EvalCase,
  ctx: { runAgent: RunAgentFn; dataDir: string; retries: number; judge?: JudgeFn | undefined },
): Promise<CaseResult> {
  const startedAt = Date.now();
  let lastError: string | undefined;

  for (let attempt = 0; attempt <= ctx.retries; attempt += 1) {
    try {
      const run = await ctx.runAgent(evalCase.question, evalCase.dir);

      const grades: { grader: Grader; result: GradeResult }[] = [];
      for (const grader of evalCase.graders) {
        const result = await grade(
          grader,
          { events: run.events, text: run.text, reason: run.reason },
          { ...(ctx.judge ? { judge: ctx.judge } : {}), question: evalCase.question },
        );
        grades.push({ grader, result });
      }

      const expectReason = evalCase.expectReason ?? "final";
      const reasonOk = run.reason === expectReason;
      const allGradersOk = grades.every((g) => g.result.passed);

      const out: CaseResult = {
        id: evalCase.id,
        question: evalCase.question,
        passed: reasonOk && allGradersOk,
        grades,
        steps: run.steps,
        toolCalls: run.events.filter((e) => e.t === "tool/call").length,
        tokens: sumTokens(run.events),
        ms: Date.now() - startedAt,
        reason: run.reason,
        text: run.text,
      };

      if (!reasonOk) {
        out.error = `结束原因 ${run.reason}，期望 ${expectReason}`;
      }
      return out;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      // 运行失败才重试；评分失败不重试（那是模型能力问题，不是偶发）
      if (attempt < ctx.retries) {
        await delay(500 * (attempt + 1));
      }
    }
  }

  return {
    id: evalCase.id,
    question: evalCase.question,
    passed: false,
    grades: [],
    steps: 0,
    toolCalls: 0,
    tokens: 0,
    ms: Date.now() - startedAt,
    reason: "error",
    text: "",
    error: lastError ?? "未知错误",
  };
}

function sumTokens(events: readonly SessionEvent[]): number {
  let total = 0;
  for (const e of events) {
    if (e.t === "llm/response" && e.usage) total += e.usage.totalTokens;
  }
  return total;
}

function summarize(results: readonly CaseResult[]): EvalSummary {
  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const avg = (pick: (r: CaseResult) => number) =>
    total === 0 ? 0 : results.reduce((n, r) => n + pick(r), 0) / total;

  return {
    results: [...results],
    total,
    passed,
    passRate: total === 0 ? 0 : passed / total,
    avgSteps: round(avg((r) => r.steps)),
    avgToolCalls: round(avg((r) => r.toolCalls)),
    avgTokens: Math.round(avg((r) => r.tokens)),
    avgMs: Math.round(avg((r) => r.ms)),
    failures: results.filter((r) => !r.passed).map((r) => r.id),
  };
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/* ------------------------------------------------------------------ *
 * 报表
 * ------------------------------------------------------------------ */

export interface ReportMeta {
  /** profile 名。只有 baseline 允许落盘 */
  profile: string;
  /** 精确的模型版本号 */
  model: string;
  /** ISO 时间戳 */
  timestamp: string;
  baseUrl: string;
}

/** 只有 baseline 能产出正式报表 */
export function canWriteReport(meta: ReportMeta): boolean {
  return meta.profile === "baseline";
}

/** 生成 markdown 报表。表头强制带模型版本与日期 */
export function renderReport(summary: EvalSummary, meta: ReportMeta): string {
  const lines: string[] = [];

  lines.push("# 评测报表");
  lines.push("");
  lines.push(`- 模型：\`${meta.model}\``);
  lines.push(`- 端点：${meta.baseUrl}`);
  lines.push(`- profile：${meta.profile}`);
  lines.push(`- 时间：${meta.timestamp}`);
  lines.push("");

  lines.push("## 汇总");
  lines.push("");
  lines.push("| 指标 | 值 |");
  lines.push("| --- | --- |");
  lines.push(`| 用例数 | ${summary.total} |`);
  lines.push(`| 通过 | ${summary.passed} |`);
  lines.push(`| 通过率 | ${(summary.passRate * 100).toFixed(1)}% |`);
  lines.push(`| 平均步数 | ${summary.avgSteps} |`);
  lines.push(`| 平均工具调用 | ${summary.avgToolCalls} |`);
  lines.push(`| 平均 token | ${summary.avgTokens} |`);
  lines.push(`| 平均耗时 | ${summary.avgMs}ms |`);
  lines.push("");

  lines.push("## 用例明细");
  lines.push("");
  lines.push("| ID | 通过 | 步数 | 工具 | token | 耗时 | 原因 |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const r of summary.results) {
    lines.push(
      `| ${r.id} | ${r.passed ? "通过" : "失败"} | ${r.steps} | ${r.toolCalls} | ${r.tokens} | ${r.ms}ms | ${r.reason} |`,
    );
  }
  lines.push("");

  if (summary.failures.length > 0) {
    lines.push("## 失败详情");
    lines.push("");
    for (const r of summary.results) {
      if (r.passed) continue;
      lines.push(`### ${r.id}`);
      lines.push("");
      lines.push(`问题：${r.question}`);
      if (r.error) lines.push(`错误：${r.error}`);
      for (const g of r.grades) {
        if (g.result.passed) continue;
        lines.push(`- 评分失败（${g.grader.type}）：${g.result.detail ?? ""}`);
      }
      lines.push("");
      lines.push("回答：");
      lines.push("```");
      lines.push(r.text.slice(0, 1000) || "（空）");
      lines.push("```");
      lines.push("");
    }
  }

  return lines.join("\n");
}

/**
 * 写报表。非 baseline 时拒绝落盘，只返回 false 并说明。
 *
 * 这条规则写进代码而非文档：公布的数字必须能被第三方用同一 model
 * 版本重跑出来，而免费端点的模型名单会变。
 */
export async function writeReport(
  summary: EvalSummary,
  meta: ReportMeta,
  path: string,
): Promise<{ written: boolean; reason?: string }> {
  if (!canWriteReport(meta)) {
    return {
      written: false,
      reason: `profile 为 "${meta.profile}"，只有 baseline 允许写正式报表。数字不可复现，已跳过落盘。`,
    };
  }

  const markdown = renderReport(summary, meta);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, markdown, "utf8");
  return { written: true };
}

/** 控制台临时摘要，供非 baseline 使用 */
export function renderConsoleSummary(summary: EvalSummary, meta: ReportMeta): string {
  const lines = [
    `临时结果（profile=${meta.profile}，不是正式基线）`,
    `模型：${meta.model}`,
    `通过 ${summary.passed}/${summary.total}（${(summary.passRate * 100).toFixed(1)}%）`,
    `平均步数 ${summary.avgSteps}，工具 ${summary.avgToolCalls}，token ${summary.avgTokens}，耗时 ${summary.avgMs}ms`,
  ];
  if (summary.failures.length > 0) lines.push(`失败：${summary.failures.join(", ")}`);
  return lines.join("\n");
}
