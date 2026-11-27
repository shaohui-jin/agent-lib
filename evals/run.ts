/**
 * 评测入口。
 *
 *   node evals/run.ts                       # 跑全部用例
 *   node evals/run.ts --concurrency 1       # 串行，免费端点必备
 *   node evals/run.ts --only tool-          # 只跑 id 以此开头的
 *   node evals/run.ts --report reports/eval.md
 *
 * 硬规则：只有 AGENT_PROFILE=baseline 才会落盘 report.md。
 * 其他 profile 只在控制台打印临时结果——免费端点的模型名额会变，
 * 用它跑出来的数字不可复现，写进报表就是误导。
 */

import { parseArgs } from "node:util";
import { resolve, join } from "node:path";
import { createAgent } from "../src/core/agent.ts";
import { ToolRegistry } from "../src/core/registry.ts";
import { ToolPipeline, allowPaths, limitOutput, redactSecrets } from "../src/core/pipeline.ts";
import { LocalFs } from "../src/tools/local-fs.ts";
import { createListDirTool, createReadFileTool, createGrepTool } from "../src/tools/fs.ts";
import { OpenAiProvider } from "../src/providers/openai.ts";
import { withRetry } from "../src/providers/retry.ts";
import { EventLog } from "../src/trace/log.ts";
import { bootstrap, formatConfigError } from "../src/bootstrap.ts";
import {
  renderConsoleSummary,
  runEval,
  writeReport,
  type CaseResult,
  type EvalCase,
  type JudgeFn,
} from "../src/eval/runner.ts";
import { CASES, caseStats } from "./cases.ts";

const SYSTEM_PROMPT = `你是一个研究助理。用工具获取真实信息，不要凭记忆猜测文件内容。

工作方式：
- 目录结构用 list_dir；定位内容用 grep；确认后读 read_file。
- 如果工具报错，先判断路径或参数是不是写错了，改正后再试。
- 相对路径以资料目录为基准，"." 就是资料目录根。

重要：
- 如果问题不需要看文件就能回答（闲聊、算术、常识），直接回答，不要调用工具。
- 回答用中文，简洁，给出具体依据（路径、数字、函数名）。`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      concurrency: { type: "string", default: "2" },
      only: { type: "string" },
      report: { type: "string", default: join("reports", "eval.md") },
      json: { type: "string" },
      retries: { type: "string", default: "0" },
      "max-steps": { type: "string" },
      list: { type: "boolean", default: false },
    },
  });

  if (values.list) {
    const stats = caseStats();
    console.log(`共 ${CASES.length} 条用例：`);
    for (const [kind, count] of Object.entries(stats)) {
      console.log(`  ${kind}: ${count}`);
    }
    console.log("");
    for (const c of CASES) console.log(`  ${c.id.padEnd(28)} ${c.question}`);
    return;
  }

  let boot;
  try {
    boot = bootstrap();
  } catch (err) {
    console.error(formatConfigError(err));
    process.exit(1);
  }
  const { config } = boot;

  const dataDir = resolve("evals/data");
  const only = values.only;
  const cases = only ? CASES.filter((c) => c.id.includes(only)) : CASES;

  if (cases.length === 0) {
    console.error(`没有匹配 "${only}" 的用例`);
    process.exit(1);
  }

  console.log(`评测开始：${cases.length} 条用例`);
  console.log(boot.summary);
  console.log("");

  // 网络层重试（429/5xx/瞬时错误）。与用例级重试是两回事：
  // 这里重试单次请求，不重跑整个用例，避免把「模型答错」误当成偶发。
  const provider = withRetry(
    new OpenAiProvider({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
    }),
    { maxAttempts: config.maxAttempts },
  );

  // 每条用例独立工具集：根目录随用例变化
  const runAgent = async (question: string, dir: string | undefined) => {
    const root = dir ? resolve(dataDir, dir) : dataDir;
    const fs = new LocalFs({ roots: [root] });
    const registry = new ToolRegistry()
      .register(createReadFileTool(fs, root))
      .register(createListDirTool(fs, root))
      .register(createGrepTool(fs, root));

    const pipeline = new ToolPipeline({
      registry,
      hooks: [allowPaths([root], root), limitOutput(8000), redactSecrets()],
    });

    const log = new EventLog(
      join("reports", "traces", `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jsonl`),
    );

    const agent = createAgent({
      provider,
      model: config.model,
      log,
      system: SYSTEM_PROMPT,
      tools: pipeline,
      maxSteps: values["max-steps"] ? Number(values["max-steps"]) : config.maxSteps,
      strict: false,
    });

    const result = await agent.run({ input: question });
    return {
      events: result.events,
      text: result.text,
      reason: result.reason,
      steps: result.steps,
    };
  };

  // LLM 评判：用同一个 provider，避免额外配置
  const judge: JudgeFn = async (input) => {
    const agent = createAgent({
      provider,
      model: config.model,
      log: new EventLog(join("reports", "traces", `judge-${Date.now()}.jsonl`)),
      system: "你是严格的评分员。只回答 PASS 或 FAIL，然后一行理由。",
    });
    const result = await agent.run({
      input: `问题：${input.question}

回答：${input.answer}

评分标准：${input.rubric}

只输出一行：PASS 或 FAIL，后跟一行理由。`,
    });
    const pass = /^\s*PASS/i.test(result.text) || /\bPASS\b/.test(result.text.slice(0, 20));
    return { pass, reason: result.text.slice(0, 300) };
  };

  const startedAt = Date.now();
  const summary = await runEval({
    cases,
    runAgent,
    dataDir,
    concurrency: Number(values.concurrency),
    retries: Number(values.retries),
    judge,
    onProgress: (done, total, result) => {
      const mark = result.passed ? "✓" : "✗";
      const detail = result.passed ? "" : ` — ${failureReason(result)}`;
      console.log(`[${done}/${total}] ${mark} ${result.id} (${result.ms}ms)${detail}`);
    },
  });

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`\n完成，用时 ${elapsed}s\n`);

  const meta = {
    profile: config.profile,
    model: config.model,
    timestamp: new Date().toISOString(),
    baseUrl: config.baseUrl,
  };

  const reportPath = resolve(values.report);
  const written = await writeReport(summary, meta, reportPath);

  if (written.written) {
    console.log(renderConsoleSummary(summary, meta));
    console.log(`\n报表已写入：${reportPath}`);
  } else {
    console.log(renderConsoleSummary(summary, meta));
    console.log(`\n${written.reason}`);
    console.log("要生成正式报表，请用 AGENT_PROFILE=baseline 并配置自有 key 的官方端点。");
  }

  /*
   * 结构化输出，供面板与静态站使用。
   *
   * 必须带上 profile 与 model：没有模型版本的评测结果不可复现，
   * 也不能当基线展示。这条限制在 renderReport 里已有，这里同样贯彻。
   */
  if (values.json) {
    const { writeFile, mkdir } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    const out = {
      ranAt: meta.timestamp,
      profile: meta.profile,
      model: meta.model,
      baseUrl: meta.baseUrl,
      baseline: written.written,
      total: summary.total,
      passed: summary.passed,
      passRate: summary.passRate,
      avgSteps: summary.avgSteps,
      avgToolCalls: summary.avgToolCalls,
      avgTokens: summary.avgTokens,
      avgMs: summary.avgMs,
      failures: summary.failures,
      cases: summary.results.map((r) => ({
        id: r.id,
        question: r.question,
        passed: r.passed,
        reason: r.reason,
        steps: r.steps,
        toolCalls: r.toolCalls,
        tokens: r.tokens,
        ms: r.ms,
        text: r.text,
        ...(r.error ? { error: r.error } : {}),
        failedGraders: r.grades
          .filter((g) => !g.result.passed)
          .map((g) => ({ type: g.grader.type, detail: g.result.detail ?? "" })),
      })),
    };

    const jsonPath = resolve(values.json);
    await mkdir(dirname(jsonPath), { recursive: true });
    await writeFile(jsonPath, `${JSON.stringify(out, null, 2)}\n`, "utf8");
    console.log(`\n结构化结果已写入：${jsonPath}`);
  }

  if (summary.passRate < 1) process.exitCode = 1;
}

function failureReason(result: CaseResult): string {
  if (result.error) return result.error;
  const failed = result.grades.filter((g) => !g.result.passed);
  if (failed.length === 0) return "未知";
  return failed.map((g) => g.result.detail ?? g.grader.type).join("; ");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : String(err));
  process.exit(1);
});
