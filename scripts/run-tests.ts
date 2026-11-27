/**
 * 统一的测试入口。
 *
 * 存在问题：之前验证分散在 4 个脚本 + 单元测试里，没有一个地方能一眼看到
 * 「现在整体是什么状态」。这个脚本解决它——一条命令跑完所有验证，
 * 分阶段显示结果，失败的项直接给出下一步该看哪个文件。
 *
 * 用法：
 *   node run-tests.ts            # 跑全部（离线）
 *   node run-tests.ts --quick    # 只跑快的那部分（单元测试 + 类型）
 *   node run-tests.ts --online   # 额外跑联网探测（会消耗上游额度）
 *   node run-tests.ts --list     # 只看有哪些检查项
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

interface Check {
  /** 稳定 ID，便于 --only */
  id: string;
  name: string;
  /** 说明这项在验什么 */
  what: string;
  /**
   * 运行方式。分两类以避免 shell：
   * - script: 用当前 node 直接跑一个 .ts（无需 shell，最安全）
   * - tsc: 用本地 tsc 二进制（Windows 上 .cmd 需经 node 调 .js）
   */
  run: { kind: "script"; file: string } | { kind: "tsc" } | { kind: "unit" };
  /** 失败时该看哪里 */
  hint: string;
  /** 是否属于快速档 */
  quick: boolean;
  /** 是否需要联网 */
  online: boolean;
}

const CHECKS: Check[] = [
  {
    id: "typecheck",
    name: "类型检查",
    what: "全部 .ts 在 strict 模式下无错误",
    run: { kind: "tsc" },
    hint: "看 tsc 输出的具体文件与行号",
    quick: true,
    online: false,
  },
  {
    id: "unit",
    name: "单元测试",
    what: "SSE 解析、tool_calls 聚合、循环、投影、工具层、评测、重试",
    run: { kind: "unit" },
    hint: "看 node:test 报出的具体用例；每个测试文件顶部注释写了它防什么",
    quick: true,
    online: false,
  },
  {
    id: "e2e",
    name: "端到端",
    what: "CLI 真跑两轮（调工具 + 作答），再仅凭 trace.jsonl 重放出对话",
    run: { kind: "script", file: "scripts/checks/e2e.ts" },
    hint: "看脚本末尾的 PASS/FAIL 列表；trace 重放那一节最能定位问题",
    quick: false,
    online: false,
  },
  {
    id: "eval-flow",
    name: "评测流程自检",
    what: "评分器正反例、并发、重试、baseline 拒绝落盘",
    run: { kind: "script", file: "scripts/checks/eval-flow.ts" },
    hint: "看 28 项 PASS/FAIL；重点是「被拒绝时文件确实没生成」那条",
    quick: false,
    online: false,
  },
  {
    id: "eval-full",
    name: "完整评测",
    what: "20 条用例跑完，验证 dev 不落盘 / baseline 落盘",
    run: { kind: "script", file: "scripts/checks/eval-full.ts" },
    hint: "看最后 5 条断言；失败时检查 evals/cases.ts 的评分规则",
    quick: false,
    online: false,
  },
  {
    id: "site",
    name: "静态站",
    what: "构建产物完整、内部链接无死链、脚本不含后端调用",
    run: { kind: "script", file: "scripts/checks/site.ts" },
    hint: "本项目需要先有 site/。CI 里在 build:site 之后跑；本地若报「不存在 index.html」，先 npm run build:site",
    quick: false,
    online: false,
  },
  {
    id: "models",
    name: "免密车道模型列表",
    what: "确认 Kilo / OpenCode 网关可达，列出当前免费模型",
    run: { kind: "script", file: "scripts/tools/list-free-models.ts" },
    hint: "网络不通时会超时；不影响离线测试",
    quick: false,
    online: true,
  },
  {
    id: "probe",
    name: "免密车道连通",
    what: "真实发一次请求 + 一次工具调用，验证 arguments 聚合正确",
    run: { kind: "script", file: "scripts/tools/probe-free-lane.ts" },
    hint: "会消耗上游公开额度；429 说明被限流，换时段再试",
    quick: false,
    online: true,
  },
];

interface Result {
  check: Check;
  passed: boolean;
  ms: number;
  output: string;
  error?: string;
}

const args = process.argv.slice(2);
const quick = args.includes("--quick");
const online = args.includes("--online");
const listOnly = args.includes("--list");
const streamMode = args.includes("--stream");

/** --json <path>：结构化输出，供面板与静态站使用 */
const jsonIdx = args.indexOf("--json");
const jsonPath = jsonIdx !== -1 ? args[jsonIdx + 1] : undefined;

/**
 * 流式模式：每项检查开始/结束各输出一行 NDJSON。
 *
 * 面板靠它把状态条逐项点亮，而不是等 5 秒看一次性结果，
 * 也不用去解析人类可读的文本。
 */
function emitStream(obj: unknown): void {
  if (!streamMode) return;
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

if (listOnly) {
  console.log("可用的检查项：\n");
  for (const c of CHECKS) {
    const tags = [c.quick ? "快" : "慢", c.online ? "联网" : "离线"].join(" · ");
    console.log(`  ${c.id.padEnd(12)} ${c.name}  [${tags}]`);
    console.log(`    ${c.what}`);
  }
  console.log(`\n共 ${CHECKS.length} 项。默认跑全部离线项，--online 追加联网项。`);
  process.exit(0);
}

const selected = CHECKS.filter((c) => {
  if (!online && c.online) return false;
  if (quick && !c.quick) return false;
  return true;
});

if (selected.length === 0) {
  console.error("没有符合条件的检查项");
  process.exit(1);
}

console.log("=".repeat(64));
console.log(`Agent 内核 · 测试入口`);
console.log(`将要运行 ${selected.length} 项检查${online ? "（含联网项）" : "（全部离线）"}`);
console.log("=".repeat(64));
console.log("");

const results: Result[] = [];
const startedAll = Date.now();

for (const check of selected) {
  process.stdout.write(`▶ ${check.name} … `);
  emitStream({ type: "check-start", id: check.id, name: check.name, what: check.what });
  const started = Date.now();
  try {
    const stdout = await runCheck(check);
    const ms = Date.now() - started;
    results.push({ check, passed: true, ms, output: stdout });
    console.log(`通过 (${(ms / 1000).toFixed(1)}s)`);
    emitStream({ type: "check-end", id: check.id, passed: true, ms });
  } catch (err) {
    const ms = Date.now() - started;
    const e = err as { stdout?: string; stderr?: string; message?: string; killed?: boolean };

    /*
     * 超时是最难诊断的失败：进程被杀了，但没有任何断言输出，
     * 看起来像「什么都没发生」。把这条显式标出来，并提示最可能的原因。
     */
    const timedOut = e.killed === true || /timed? ?out/i.test(e.message ?? "");
    const output = timedOut
      ? `检查超时（${Math.round(ms / 1000)}s）。\n` +
        "这通常意味着某个异步操作永远不结束——例如流式解析器不再派发事件后，\n" +
        "等待事件的代码会一直挂住。建议先单独跑这条命令观察卡在哪一步：\n" +
        `  ${describeCommand(check)}`
      : [e.stdout ?? "", e.stderr ?? ""].filter(Boolean).join("\n");

    results.push({
      check,
      passed: false,
      ms,
      output,
      error: timedOut ? "超时" : (e.message ?? "未知错误"),
    });
    console.log(timedOut ? `超时 (${(ms / 1000).toFixed(0)}s)` : `失败 (${(ms / 1000).toFixed(1)}s)`);
    emitStream({
      type: "check-end",
      id: check.id,
      passed: false,
      ms,
      detail: summarizeFailure(output, check),
    });
  }
}

/** 把检查项还原成可直接复制的命令，便于单独排查 */
function describeCommand(check: Check): string {
  if (check.run.kind === "script") return `node ${check.run.file}`;
  if (check.run.kind === "tsc") return "npx tsc --noEmit";
  return "node --test test/**/*.test.ts";
}

/**
 * 从输出里提取最有价值的部分。
 *
 * 直接取尾部 40 行全是堆栈，看不到是哪个用例挂了——而「哪个用例」才是
 * 第一手信息。所以优先找失败用例名，再补少量上下文。
 */
function summarizeFailure(output: string, check: Check): string {
  const lines = output.trim().split("\n");

  // node:test / 自检脚本 / 断言脚本的失败标记
  const failureMarks = /^(✖|FAIL\b|\s*✖)/;
  const failures = lines.filter((l) => failureMarks.test(l.trim()));

  if (failures.length > 0) {
    // 去重：node:test 会在「失败列表」和「failing tests」区重复列同一批
    const unique = [...new Set(failures.map((f) => f.trim().replace(/\(\d+\.?\d*ms\)$/, "").trim()))];

    const parts: string[] = [`失败项（${unique.length}）：`];
    for (const f of unique.slice(0, 15)) parts.push(`  ${f}`);
    if (unique.length > 15) parts.push(`  …另有 ${unique.length - 15} 项`);

    /*
     * 找真正的断言详情：node:test 的失败块形如
     *   ✖ 用例名
     *     AssertionError [ERR_ASSERTION]: ...
     * 而不是汇总区。所以搜 AssertionError / Error 的位置。
     */
    const detailIdx = lines.findIndex((l) =>
      /(AssertionError|TypeError|ReferenceError|Error \[)/.test(l),
    );
    if (detailIdx !== -1) {
      const start = Math.max(0, detailIdx - 1);
      const detail = lines.slice(start, start + 14).join("\n");
      parts.push("", "第一条失败的断言详情：", "", indent(detail));
    }

    parts.push("", `单独运行：${describeCommand(check)}`);
    return parts.join("\n");
  }

  // 没找到失败标记（例如进程崩溃），退回输出尾部
  const tail = lines.slice(-25);
  return [
    ...(lines.length > 25 ? [`…（输出共 ${lines.length} 行，以下是末尾）`, ""] : []),
    indent(tail.join("\n")),
    "",
    `单独运行：${describeCommand(check)}`,
  ].join("\n");
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `  ${l}`)
    .join("\n");
}

/**
 * 运行一项检查。
 *
 * 全部通过 `process.execPath` 直接调 node，不走 shell——这样参数不会被
 * 拼接、不存在注入面，也不需要为跨平台做引号适配。
 * tsc 在 Windows 上是 .cmd，所以改为调 node_modules 里的 .js 入口。
 */
async function runCheck(check: Check): Promise<string> {
  const opts = { cwd: process.cwd(), timeout: 300_000, maxBuffer: 20 * 1024 * 1024 };

  if (check.run.kind === "script") {
    const { stdout } = await exec(process.execPath, [check.run.file], opts);
    return stdout;
  }

  if (check.run.kind === "tsc") {
    const tscJs = "node_modules/typescript/bin/tsc";
    const { stdout } = await exec(process.execPath, [tscJs, "--noEmit"], opts);
    return stdout;
  }

  // 单元测试：node --test 需要 glob，交给它自己展开
  const { stdout } = await exec(
    process.execPath,
    ["--test", "scripts/hooks/strip-ai-trailers.test.mjs", ...await listTestFiles()],
    opts,
  );
  return stdout;
}

/** 递归找 test 下的 .test.ts。自己找而不是用 glob，避免 Windows 上展开不一致 */
async function listTestFiles(): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const out: string[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name.endsWith(".test.ts")) out.push(p);
    }
  }

  await walk("test");
  return out.sort();
}

const totalMs = Date.now() - startedAll;
const passed = results.filter((r) => r.passed).length;
const failed = results.length - passed;

console.log("");
console.log("=".repeat(64));
console.log("汇总");
console.log("=".repeat(64));
console.log("");

for (const r of results) {
  const mark = r.passed ? "✓" : "✗";
  console.log(
    `${mark} ${r.check.name.padEnd(16)} ${(r.ms / 1000).toFixed(1).padStart(6)}s   ${r.check.what}`,
  );
}

console.log("");
console.log(`${passed}/${results.length} 项通过，总耗时 ${(totalMs / 1000).toFixed(1)}s`);

/*
 * 这一行是重点。
 *
 * 之前的问题不是功能缺失，而是没说清「它在测什么」——5 项全绿很容易
 * 被理解成「接真实模型也没问题」，实际上这些检查一次模型都没调用过。
 * 明确写出来，并给出真正碰模型的两个入口。
 */
const anyOnline = selected.some((c) => c.online);
if (!anyOnline) {
  console.log("");
  console.log("（以上均为离线检查，未接触任何真实模型）");
  console.log("  要验证真实模型连通：npm run test:online");
  console.log("  要直接跟它对话：    npm run chat");
}

if (failed > 0) {
  console.log("");
  console.log("─".repeat(64));
  console.log("失败详情");
  console.log("─".repeat(64));

  for (const r of results) {
    if (r.passed) continue;
    console.log("");
    console.log(`【${r.check.name}】${r.check.hint}`);
    console.log("");
    console.log(summarizeFailure(r.output, r.check));
  }

  process.exitCode = 1;
} else {
  console.log("");
  console.log("下一步可以试：");
  console.log("  npm run chat                                   # 直接跟模型对话");
  console.log('  npm run demo -- "这个目录里有哪些文件？" --dir ./src -v');
  console.log("  node evals/run.ts --only no-tool --concurrency 1");
}

/* ---------------- 结构化输出 ---------------- */

const summary = {
  ranAt: new Date().toISOString(),
  offline: !anyOnline,
  passed,
  total: results.length,
  durationMs: totalMs,
  checks: results.map((r) => {
    const base = {
      id: r.check.id,
      name: r.check.name,
      what: r.check.what,
      passed: r.passed,
      ms: r.ms,
    };
    return r.passed
      ? base
      : { ...base, detail: summarizeFailure(r.output, r.check), hint: r.check.hint };
  }),
};

emitStream({ type: "summary", ...summary });

if (jsonPath) {
  const { writeFile, mkdir } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  await mkdir(dirname(jsonPath), { recursive: true });
  await writeFile(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  console.log("");
  console.log(`结构化结果已写入 ${jsonPath}`);
}
