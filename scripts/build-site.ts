/**
 * 静态站构建：把教程、对话记录、报告预渲染成纯静态 HTML。
 *
 * GitHub Pages 只能托管静态文件，跑不了 Node 服务。所以本地负责
 * 「产生数据」与「构建页面」，静态站本身不含任何需要后端的交互。
 *
 * 产物结构（全部相对路径，可直接放子目录部署）：
 *
 *   site/
 *     index.html
 *     style.css
 *     docs/index.html  docs/<slug>.html
 *     sessions/index.html  sessions/<id>.html
 *     reports/tests.html  reports/eval.html
 *
 *   npm run build:site
 *   npm run build:site -- --out site
 */

import { mkdir, readFile, readdir, writeFile, cp, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { EventLog } from "../src/trace/log.ts";
import { readIndex, type SessionIndex, type SessionMeta } from "../src/trace/session-index.ts";
import { renderMarkdown } from "../web/render/markdown.ts";
import { escapeAttr } from "../web/render/html.ts";
import type { EvalReport, TestReport } from "../web/render/pages.ts";

const argv = process.argv.slice(2);
let outDir = "site";
let basePath = "";

for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--out" && argv[i + 1]) outDir = argv[++i]!;
  else if (argv[i] === "--base" && argv[i + 1]) basePath = argv[++i]!.replace(/\/$/, "");
  else if (argv[i] === "--help" || argv[i] === "-h") {
    console.log(`用法：node scripts/build-site.ts [--out site] [--base /repo-name]

  --out   输出目录，默认 site
  --base  部署在子路径时用，例如 GitHub Pages 的 /agent-lib
`);
    process.exit(0);
  }
}

const OUT = resolve(outDir);
/** 所有内部链接都过这一层，便于部署到子路径 */
const href = (path: string): string => `${basePath}${path}`;

const stats = { pages: 0, sessions: 0, docs: 0, warnings: [] as string[] };

console.log(`构建静态站 → ${OUT}`);
if (basePath) console.log(`子路径前缀：${basePath}`);

await mkdir(OUT, { recursive: true });

/* ------------------------------------------------------------------ *
 * 样式：从本地服务复用同一份，保证观感一致
 * ------------------------------------------------------------------ */

const css = await readFile("web/static/app.css", "utf8");
await writeFile(join(OUT, "style.css"), css, "utf8");

/*
 * 复制教程配图。
 *
 * 教程里写的是相对路径 ![](assets/xxx.png)，构建后页面位于 docs/ 下，
 * 所以图片必须落到 docs/assets/。少这一步会得到一堆 404 的碎图，
 * 而构建日志看起来是成功的——自检脚本里的链接检查也查不到
 * （它只查 <a href>，不查 <img src>）。
 */
try {
  await cp("docs/assets", join(OUT, "docs", "assets"), { recursive: true });
} catch (err) {
  const code = (err as NodeJS.ErrnoException).code;
  if (code !== "ENOENT") throw err;
  stats.warnings.push("docs/assets 不存在，教程里的配图会缺失");
}

/* ------------------------------------------------------------------ *
 * 静态站专用的极小脚本：只有目录高亮，无网络请求
 * ------------------------------------------------------------------ */

await writeFile(
  join(OUT, "site.js"),
  `// 教程页右侧目录高亮。静态站不依赖任何后端。
const links = Array.from(document.querySelectorAll(".docs-toc a"));
const heads = links.map(a => {
  const id = a.getAttribute("href").slice(1);
  const el = document.getElementById(id);
  return el ? { link: a, el } : null;
}).filter(Boolean);
if (heads.length) {
  const ob = new IntersectionObserver(es => {
    for (const e of es) {
      if (!e.isIntersecting) continue;
      const hit = heads.find(h => h.el === e.target);
      if (!hit) continue;
      for (const h of heads) h.link.style.color = "";
      hit.link.style.color = "var(--fg)";
    }
  }, { rootMargin: "-76px 0px -70% 0px" });
  for (const h of heads) ob.observe(h.el);
}
`,
  "utf8",
);

/* ------------------------------------------------------------------ *
 * 页面外壳（静态版：链接带 basePath）
 * ------------------------------------------------------------------ */

const NAV = [
  { key: "home", href: href("/index.html"), label: "首页" },
  { key: "docs", href: href("/docs/index.html"), label: "教程" },
  { key: "sessions", href: href("/sessions/index.html"), label: "对话" },
  { key: "reports", href: href("/reports/tests.html"), label: "测试与评测" },
];

function shell(title: string, active: string, body: string): string {
  const nav = NAV.map(
    (n) => `<a href="${n.href}" class="${n.key === active ? "active" : ""}">${n.label}</a>`,
  ).join("");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeAttr(title)} · Agent 内核</title>
<link rel="stylesheet" href="${href("/style.css")}">
</head>
<body>
<header class="topbar">
  <a class="brand" href="${href("/index.html")}">Agent 内核</a>
  <nav class="nav">${nav}</nav>
</header>
<main class="page">
${body}
</main>
<footer class="footer">
  <span>零依赖 TypeScript Agent 内核 · 本页为静态快照，不含后端</span>
</footer>
</body>
</html>`;
}

/* ------------------------------------------------------------------ *
 * 数据
 * ------------------------------------------------------------------ */

const index: SessionIndex = await readIndex("data/sessions.json");
const testReport = await readJson<TestReport>("data/reports/latest.json");
const evalReport = await readJson<EvalReport>("data/reports/eval-latest.json");

/* ------------------------------------------------------------------ *
 * 首页
 * ------------------------------------------------------------------ */

const recentSessions = index.sessions
  .slice(0, 8)
  .map(
    (s) => `<a class="session-row" href="${href(`/sessions/${encodeURIComponent(s.id)}.html`)}">
  <div class="session-title">${escapeAttr(s.title)}</div>
  <div class="session-meta">${s.turns} 轮 · ${s.tools} 次工具 · ${s.tokens} tokens</div>
</a>`,
  )
  .join("");

const testSummary =
  testReport === null
    ? `<p class="dim">还没有测试记录。本地运行 npm test -- --json data/reports/latest.json 后重新构建。</p>`
    : `<p><strong>${testReport.passed}/${testReport.total}</strong> 项通过，用时 ${(testReport.durationMs / 1000).toFixed(1)}s
       <span class="dim">（${escapeAttr(new Date(testReport.ranAt).toLocaleString("zh-CN", { hour12: false }))}）</span></p>
       <p class="dim">${testReport.offline ? "离线检查，未接触真实模型" : "含联网检查"}</p>`;

const evalSummary =
  evalReport === null
    ? `<p class="dim">还没有评测记录。本地运行 npm run eval -- --json data/reports/eval-latest.json 后重新构建。</p>`
    : `<p><strong>${(evalReport.passRate * 100).toFixed(1)}%</strong> 通过（${evalReport.passed}/${evalReport.total}）
       <span class="dim">模型 ${escapeAttr(evalReport.model)}</span></p>
       <p class="dim">${evalReport.baseline ? "正式基线，可用同一模型版本复现" : "非基线：免密端点模型会变，数字不可复现"}</p>`;

await writeFile(
  join(OUT, "index.html"),
  shell(
    "首页",
    "home",
    `<section class="hero">
  <h1>零依赖的 TypeScript Agent 内核</h1>
  <p class="lead">
    手写 SSE 与 <code>tool_calls</code> 流式聚合，以事件日志为唯一事实源，
    自带可复现的评测基线。全部代码可读，运行时依赖为零。
  </p>
</section>

<section class="cards">
  <a class="card" href="${href("/docs/index.html")}">
    <h2>教程</h2>
    <p>九篇，讲清每个设计决定背后的取舍与踩过的坑。</p>
  </a>
  <a class="card" href="${href("/sessions/index.html")}">
    <h2>对话记录</h2>
    <p>${index.sessions.length} 段真实对话，由事件日志投影得出。</p>
  </a>
  <a class="card" href="${href("/reports/tests.html")}">
    <h2>测试</h2>
    <p>${testReport ? `${testReport.passed}/${testReport.total} 通过` : "暂无记录"}</p>
  </a>
  <a class="card" href="${href("/reports/eval.html")}">
    <h2>评测</h2>
    <p>${evalReport ? `${(evalReport.passRate * 100).toFixed(0)}% 通过` : "暂无记录"}</p>
  </a>
</section>

<section>
  <h2>最近对话</h2>
  ${recentSessions === "" ? `<p class="dim">暂无</p>` : `<div class="session-list">${recentSessions}</div>`}
  <p><a href="${href("/sessions/index.html")}">全部对话 →</a></p>
</section>

<section>
  <h2>当前状态</h2>
  <div class="principle-grid">
    <div><h3>测试</h3>${testSummary}</div>
    <div><h3>评测</h3>${evalSummary}</div>
  </div>
</section>

<section class="principle">
  <h2>三个核心设计</h2>
  <div class="principle-grid">
    <div>
      <h3>日志即事实源</h3>
      <p>历史不是内存数组，每次从事件日志投影。重放、恢复、评测、调试读同一份数据。</p>
    </div>
    <div>
      <h3>工具错误回灌</h3>
      <p>工具失败时返回 <code>ok=false</code> 的结果而非抛错，模型往往能在同一轮内自我纠正。</p>
    </div>
    <div>
      <h3>评测写进代码</h3>
      <p>非 baseline 时拒绝生成正式报表。免费端点的模型会变，用它跑的数字不可复现。</p>
    </div>
  </div>
</section>

<p class="note">
  这个站点是静态快照。要自己跑测试、对话或评测，需要 clone 仓库后在本地启动
  <code>npm run ui</code>（它只监听 127.0.0.1，不对外暴露）。
</p>`,
  ),
  "utf8",
);
stats.pages += 1;

/* ------------------------------------------------------------------ *
 * 教程
 * ------------------------------------------------------------------ */

const docDir = join(OUT, "docs");
await mkdir(docDir, { recursive: true });

const docFiles = (await readdir("docs/tutorial")).filter((f) => f.endsWith(".md")).sort();
const docs: { slug: string; title: string; html: string; headings: { level: number; text: string; id: string }[] }[] = [];

for (const file of docFiles) {
  const slug = file.replace(/\.md$/, "");
  const raw = await readFile(join("docs/tutorial", file), "utf8");
  const { html, headings } = renderMarkdown(raw, { mermaid: "placeholder" });
  docs.push({ slug, title: headings[0]?.text ?? slug, html, headings });
}

for (let i = 0; i < docs.length; i += 1) {
  const doc = docs[i]!;
  const prev = i > 0 ? docs[i - 1] : undefined;
  const next = i < docs.length - 1 ? docs[i + 1] : undefined;

  const sidebar = docs
    .map(
      (d) =>
        `<a href="${href(`/docs/${encodeURIComponent(d.slug)}.html`)}" class="${d.slug === doc.slug ? "active" : ""}">${escapeAttr(d.title)}</a>`,
    )
    .join("");

  const toc = doc.headings
    .filter((h) => h.level === 2 || h.level === 3)
    .map((h) => `<a href="#${escapeAttr(h.id)}" class="toc-l${h.level}">${escapeAttr(h.text)}</a>`)
    .join("");

  const pager = `<div class="pager">
  ${prev ? `<a href="${href(`/docs/${encodeURIComponent(prev.slug)}.html`)}">← ${escapeAttr(prev.title)}</a>` : "<span></span>"}
  ${next ? `<a href="${href(`/docs/${encodeURIComponent(next.slug)}.html`)}">${escapeAttr(next.title)} →</a>` : "<span></span>"}
</div>`;

  await writeFile(
    join(docDir, `${doc.slug}.html`),
    shell(
      doc.title,
      "docs",
      `<div class="docs-layout">
  <aside class="docs-sidebar">${sidebar}</aside>
  <article class="docs-body markdown">${doc.html}${pager}</article>
  <aside class="docs-toc">${toc}</aside>
</div>
<script src="${href("/site.js")}"></script>`,
    ),
    "utf8",
  );
  stats.docs += 1;
  stats.pages += 1;
}

// 教程索引页
await writeFile(
  join(docDir, "index.html"),
  shell(
    "教程",
    "docs",
    `<h1>教程 <span class="dim">${docs.length} 篇</span></h1>
<p class="lead">每篇固定四段：要解决什么问题、第一版怎么写、为什么最终这样、怎么验证。</p>
<div class="session-list">
${docs
  .map(
    (d) =>
      `<a class="session-row" href="${href(`/docs/${encodeURIComponent(d.slug)}.html`)}">
  <div class="session-title">${escapeAttr(d.title)}</div>
</a>`,
  )
  .join("")}
</div>`,
  ),
  "utf8",
);
stats.pages += 1;

/* ------------------------------------------------------------------ *
 * 对话记录
 * ------------------------------------------------------------------ */

const sessDir = join(OUT, "sessions");
await mkdir(sessDir, { recursive: true });

const { deriveMessages, validate } = await import("../src/trace/project.ts");
const { renderSessionPageBody } = await import("../web/render/session-body.ts");

for (const meta of index.sessions) {
  const path = join("data/traces", `${meta.id}.jsonl`);
  try {
    await stat(path);
  } catch {
    stats.warnings.push(`索引里有 ${meta.id} 但找不到对应 trace 文件，已跳过`);
    continue;
  }

  const { events } = await new EventLog(path).read();
  const body = renderSessionPageBody(meta, events, { href, deriveMessages, validate });

  await writeFile(
    join(sessDir, `${meta.id}.html`),
    shell(meta.title, "sessions", body),
    "utf8",
  );
  stats.sessions += 1;
  stats.pages += 1;
}

await writeFile(
  join(sessDir, "index.html"),
  shell(
    "对话记录",
    "sessions",
    `<h1>对话记录 <span class="dim">${index.sessions.length} 段</span></h1>
<p class="lead">
  每段都是真实对话。页面内容由事件日志投影得出，不是另存的聊天记录。
</p>
${
  index.sessions.length === 0
    ? `<p class="dim">还没有保存的对话。</p>`
    : `<div class="session-list">${index.sessions
        .map(
          (s) =>
            `<a class="session-row" href="${href(`/sessions/${encodeURIComponent(s.id)}.html`)}">
  <div class="session-title">${escapeAttr(s.title)}</div>
  <div class="session-meta">${s.turns} 轮 · ${s.tools} 次工具 · ${s.tokens} tokens · ${escapeAttr(s.models.join(", ") || "未知模型")}</div>
</a>`,
        )
        .join("")}</div>`
}`,
  ),
  "utf8",
);
stats.pages += 1;

/* ------------------------------------------------------------------ *
 * 报告
 * ------------------------------------------------------------------ */

const repDir = join(OUT, "reports");
await mkdir(repDir, { recursive: true });

await writeFile(
  join(repDir, "tests.html"),
  shell(
    "测试报告",
    "reports",
    `<h1>测试报告</h1>
${testReport === null ? `<p class="dim">暂无记录。本地运行 <code>npm test -- --json data/reports/latest.json</code> 后重新构建。</p>` : renderTestReportStatic(testReport)}
<p><a href="${href("/reports/eval.html")}">评测报告 →</a></p>`,
  ),
  "utf8",
);
stats.pages += 1;

await writeFile(
  join(repDir, "eval.html"),
  shell(
    "评测报告",
    "reports",
    `<h1>评测报告</h1>
${evalReport === null ? `<p class="dim">暂无记录。本地运行 <code>npm run eval -- --json data/reports/eval-latest.json</code> 后重新构建。</p>` : renderEvalReportStatic(evalReport)}
<p><a href="${href("/reports/tests.html")}">← 测试报告</a></p>`,
  ),
  "utf8",
);
stats.pages += 1;

/* ------------------------------------------------------------------ *
 * 收尾
 * ------------------------------------------------------------------ */

// .nojekyll：GitHub Pages 默认走 Jekyll，会吞掉下划线开头的文件
await writeFile(join(OUT, ".nojekyll"), "", "utf8");

for (const w of stats.warnings) console.error(`警告：${w}`);

console.log("");
console.log(`完成：${stats.pages} 个页面（教程 ${stats.docs}、对话 ${stats.sessions}）`);
console.log(`输出目录：${OUT}`);
console.log("");
console.log("本地预览：");
console.log(`  npx serve ${outDir}    # 或任意静态服务器`);
console.log("");
console.log("部署到 GitHub Pages：");
console.log("  把 site/ 推到 gh-pages 分支，或用 .github/workflows/pages.yml");
if (basePath) console.log(`  注意：base 已设为 ${basePath}，需与仓库名一致`);

/* ------------------------------------------------------------------ *
 * 辅助
 * ------------------------------------------------------------------ */

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function renderTestReportStatic(report: TestReport): string {
  const rows = report.checks
    .map((c) => {
      const mark = c.passed
        ? `<span class="badge badge-ok">通过</span>`
        : `<span class="badge badge-fail">失败</span>`;
      const detail = c.detail
        ? `<details class="fail-detail"><summary>查看详情</summary><pre>${escapeAttr(c.detail)}</pre></details>`
        : "";
      return `<div class="check-row ${c.passed ? "ok" : "fail"}">
  <div class="check-head">
    <span class="check-name">${escapeAttr(c.name)}</span>
    ${mark}
    <span class="check-ms">${(c.ms / 1000).toFixed(1)}s</span>
  </div>
  <div class="check-what">${escapeAttr(c.what)}</div>
  ${detail}
</div>`;
    })
    .join("");

  return `<div class="report">
  <div class="report-head">
    <h2>${report.passed}/${report.total}</h2>
    <span class="dim">${escapeAttr(new Date(report.ranAt).toLocaleString("zh-CN", { hour12: false }))}</span>
  </div>
  <p class="note ${report.offline ? "" : "warn"}">
    ${report.offline ? "本次为离线检查，未接触真实模型。" : "本次含联网检查，消耗过上游额度。"}
  </p>
  <div class="check-list">${rows}</div>
  <p class="dim">总耗时 ${(report.durationMs / 1000).toFixed(1)}s</p>
</div>`;
}

function renderEvalReportStatic(report: EvalReport): string {
  const rows = report.cases
    .map((c) => {
      const detail = c.passed
        ? ""
        : `<details class="fail-detail"><summary>为什么没过</summary>
             <p>${escapeAttr(c.failedGraders.map((g) => g.detail).join("；") || c.error || "未知")}</p>
             <p class="dim">回答：</p><pre>${escapeAttr(c.text.slice(0, 400) || "（空）")}</pre>
           </details>`;
      return `<div class="check-row ${c.passed ? "ok" : "fail"}">
  <div class="check-head">
    <span class="check-name">${escapeAttr(c.id)}</span>
    ${c.passed ? '<span class="badge badge-ok">通过</span>' : '<span class="badge badge-fail">失败</span>'}
    <span class="check-ms">${c.steps} 步 · ${c.toolCalls} 工具 · ${(c.ms / 1000).toFixed(1)}s</span>
  </div>
  <div class="check-what">${escapeAttr(c.question)}</div>
  ${detail}
</div>`;
    })
    .join("");

  return `<div class="report">
  <div class="report-head">
    <h2>${(report.passRate * 100).toFixed(1)}%</h2>
    <span class="dim">${report.passed}/${report.total} · ${escapeAttr(new Date(report.ranAt).toLocaleString("zh-CN", { hour12: false }))}</span>
  </div>
  <p class="note ${report.baseline ? "" : "warn"}">
    ${
      report.baseline
        ? `正式基线：模型 <code>${escapeAttr(report.model)}</code>，可用同一版本复现。`
        : `非基线结果（profile=${escapeAttr(report.profile)}）。免费端点的模型会变，数字不可复现。`
    }
  </p>
  <div class="metrics">
    <div><span class="metric-value">${report.avgSteps}</span><span class="metric-label">平均步数</span></div>
    <div><span class="metric-value">${report.avgToolCalls}</span><span class="metric-label">平均工具调用</span></div>
    <div><span class="metric-value">${report.avgTokens}</span><span class="metric-label">平均 token</span></div>
    <div><span class="metric-value">${(report.avgMs / 1000).toFixed(1)}s</span><span class="metric-label">平均耗时</span></div>
  </div>
  <div class="check-list">${rows}</div>
</div>`;
}
