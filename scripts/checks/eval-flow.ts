/**
 * 评测流程自检：用假 provider 验证 runner / graders / 报表，
 * 不依赖真实 API。
 *
 * 这也验证了那条硬规则：非 baseline 时拒绝写 report.md。
 */

import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canWriteReport,
  renderConsoleSummary,
  renderReport,
  runEval,
  writeReport,
  type EvalCase,
} from "../../src/eval/runner.ts";
import { extractJson, grade } from "../../src/eval/graders.ts";
import type { SessionEvent } from "../../src/trace/events.ts";

function mkEvents(toolCalls: { name: string }[] = []): SessionEvent[] {
  const out: SessionEvent[] = [
    { t: "turn/start", turnId: "t1", ts: 1, input: { role: "user", content: "q" } },
  ];
  for (let i = 0; i < toolCalls.length; i += 1) {
    out.push({
      t: "tool/call",
      turnId: "t1",
      step: 1,
      ts: 2 + i,
      callId: `c${i}`,
      name: toolCalls[i]!.name,
      args: {},
    });
    out.push({
      t: "tool/result",
      turnId: "t1",
      step: 1,
      ts: 3 + i,
      callId: `c${i}`,
      ok: true,
      output: "ok",
      ms: 1,
    });
  }
  out.push({ t: "turn/end", turnId: "t1", ts: 99, reason: "final" });
  return out;
}

const checks: [string, boolean][] = [];
const check = (name: string, ok: boolean) => checks.push([name, ok]);

/* ---------------- graders ---------------- */

const baseCtx = { events: mkEvents(), text: "答案是 391", reason: "final" };

check("contains 通过", (await grade({ type: "contains", all: ["391"] }, baseCtx)).passed);
check(
  "contains 失败时指出缺什么",
  !(await grade({ type: "contains", all: ["999"] }, baseCtx)).passed,
);
check(
  "contains-any 命中任一即可",
  (await grade({ type: "contains-any", any: ["888", "391"] }, baseCtx)).passed,
);
check("matches 正则通过", (await grade({ type: "matches", pattern: "\\d{3}" }, baseCtx)).passed);
check(
  "tool-count 上限",
  !(await grade({ type: "tool-count", max: 0 }, { ...baseCtx, events: mkEvents([{ name: "grep" }]) }))
    .passed,
);
check(
  "tool-usage not-call 生效",
  (await grade(
    { type: "tool-usage", expect: "not-call", tool: "grep" },
    { ...baseCtx, events: mkEvents([{ name: "list_dir" }]) },
  )).passed,
);
check(
  "tool-usage call 生效",
  (await grade(
    { type: "tool-usage", expect: "call", tool: "grep" },
    { ...baseCtx, events: mkEvents([{ name: "grep" }]) },
  )).passed,
);

// JSON schema 评分
const jsonCtx = { events: mkEvents(), text: '结果：```json\n{"port": 8080}\n```', reason: "final" };
check(
  "json-schema 从 markdown 里抽 JSON",
  (await grade(
    {
      type: "json-schema",
      schema: { type: "object", properties: { port: { type: "number" } }, required: ["port"] },
    },
    jsonCtx,
  )).passed,
);
check("extractJson 抽出围栏内容", extractJson(jsonCtx.text).includes("8080"));

// llm-judge 缺 judge 时明确报错
check(
  "llm-judge 无 judge 时失败并说明",
  !(await grade({ type: "llm-judge", rubric: "x" }, baseCtx)).passed,
);
check(
  "llm-judge 有 judge 时用其结果",
  (await grade({ type: "llm-judge", rubric: "x" }, baseCtx, {
    judge: async () => ({ pass: true, reason: "ok" }),
  })).passed,
);

/* ---------------- runner ---------------- */

const cases: EvalCase[] = [
  { id: "pass-1", question: "q1", graders: [{ type: "contains", all: ["391"] }] },
  { id: "pass-2", question: "q2", graders: [{ type: "tool-count", min: 1 }] },
  { id: "fail-1", question: "q3", graders: [{ type: "contains", all: ["不存在的内容"] }] },
];

const summary = await runEval({
  cases,
  dataDir: ".",
  concurrency: 2,
  runAgent: async (question) => {
    if (question === "q3") {
      return { events: mkEvents(), text: "不匹配", reason: "final", steps: 1 };
    }
    return {
      events: mkEvents([{ name: "grep" }]),
      text: "答案是 391",
      reason: "final",
      steps: 2,
    };
  },
});

check("用例总数正确", summary.total === 3);
check("通过数正确", summary.passed === 2);
check("失败列表正确", summary.failures.length === 1 && summary.failures[0] === "fail-1");
check("平均步数是数字", typeof summary.avgSteps === "number");

// 运行失败会重试
let attempts = 0;
const retrySummary = await runEval({
  cases: [{ id: "flaky", question: "q", graders: [{ type: "contains", all: ["ok"] }] }],
  dataDir: ".",
  retries: 1,
  runAgent: async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("第一次失败");
    return { events: mkEvents(), text: "ok", reason: "final", steps: 1 };
  },
});

check("运行失败会重试", attempts === 2 && retrySummary.passed === 1);

// 结束原因不符要判失败
const reasonSummary = await runEval({
  cases: [{ id: "wrong-reason", question: "q", graders: [{ type: "contains", all: ["ok"] }] }],
  dataDir: ".",
  runAgent: async () => ({ events: mkEvents(), text: "ok", reason: "maxSteps", steps: 9 }),
});
check("结束原因不符判失败", reasonSummary.passed === 0);

/* ---------------- 报表与硬规则 ---------------- */

const meta = {
  profile: "dev",
  model: "fake-model-v1",
  timestamp: "2026-11-27T00:00:00.000Z",
  baseUrl: "http://localhost",
};

check("非 baseline 不允许写报表", canWriteReport(meta) === false);
check(
  "baseline 允许写报表",
  canWriteReport({ ...meta, profile: "baseline" }) === true,
);

const md = renderReport(summary, { ...meta, profile: "baseline" });
check("报表含模型版本", md.includes("fake-model-v1"));
check("报表含时间戳", md.includes("2026-11-27"));
check("报表含通过率", md.includes("66.7%"));
check("报表列出失败用例", md.includes("fail-1"));

const consoleOut = renderConsoleSummary(summary, meta);
check("控制台摘要标明是非正式结果", consoleOut.includes("不是正式基线"));

// 实际写盘
const dir = await mkdtemp(join(tmpdir(), "agent-lib-report-"));
try {
  const devResult = await writeReport(summary, meta, join(dir, "dev.md"));
  check("dev profile 拒绝落盘", devResult.written === false && Boolean(devResult.reason));

  let exists = true;
  try {
    await stat(join(dir, "dev.md"));
  } catch {
    exists = false;
  }
  check("被拒绝时文件确实没生成", !exists);

  const baselineResult = await writeReport(summary, { ...meta, profile: "baseline" }, join(dir, "b.md"));
  check("baseline 落盘成功", baselineResult.written === true);
  const content = await readFile(join(dir, "b.md"), "utf8");
  check("落盘内容正确", content.includes("# 评测报表"));
} finally {
  await rm(dir, { recursive: true, force: true });
}

/* ---------------- 输出 ---------------- */

console.log("=== 自检结果 ===");
let failed = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) failed += 1;
}
console.log(`\n${checks.length - failed}/${checks.length} 通过`);
if (failed > 0) process.exitCode = 1;
