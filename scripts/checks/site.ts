/**
 * 静态站自检：验证产物完整性与内部链接。
 *
 * 构建成功不等于能用——最常见的失败是「页面生成了但链接 404」，
 * 那在本地 file:// 打开时未必暴露，部署后才发现。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2] ?? "site";
const BASE = process.argv[3] ?? "";

const checks: [string, boolean][] = [];
const check = (name: string, ok: boolean) => checks.push([name, ok]);

/* ---------- 目录结构 ---------- */

for (const f of ["index.html", "style.css", ".nojekyll"]) {
  check(`存在 ${f}`, existsSync(join(ROOT, f)));
}
for (const d of ["docs", "sessions", "reports"]) {
  check(`存在 ${d}/`, existsSync(join(ROOT, d)));
}

/* ---------- 遍历 HTML ---------- */

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (name.endsWith(".html")) out.push(p);
  }
  return out;
}

const pages = walk(ROOT);
check("页面数量 >= 15", pages.length >= 15);

/* ---------- 内部链接 ---------- */

let totalLinks = 0;
const dead: { page: string; href: string }[] = [];

for (const page of pages) {
  const html = readFileSync(page, "utf8");

  /*
   * 同时检查 <a href> 与 <img src>。
   * 只查前者会漏掉配图缺失——那在页面上是一块碎图，
   * 而链接检查全绿，看起来一切正常。
   */
  const refs = [
    ...[...html.matchAll(/<a[^>]+href="([^"]+)"/g)].map((m) => m[1]!),
    ...[...html.matchAll(/<img[^>]+src="([^"]+)"/g)].map((m) => m[1]!),
  ];

  for (const h of refs) {
    if (h.startsWith("#")) continue;
    if (h.startsWith("//") || /^[a-z]+:/i.test(h)) continue; // 外链协议

    totalLinks += 1;

    let target: string;

    if (h.startsWith("/")) {
      // 站内绝对路径：去掉 base 前缀后映射到根
      let p = h.split("#")[0]!;
      if (BASE && p.startsWith(BASE)) p = p.slice(BASE.length);
      if (p === "" || p === "/") p = "/index.html";
      try {
        p = decodeURIComponent(p);
      } catch {
        // 非法编码就按原样查，会自然计入死链
      }
      target = join(ROOT, p);
    } else {
      /*
       * 相对路径：相对当前页面所在目录解析。
       * 教程里的配图就是这种写法（assets/xxx.png），
       * 只查绝对路径会把配图缺失整个漏掉。
       */
      let rel = h.split("#")[0]!.split("?")[0]!;
      try {
        rel = decodeURIComponent(rel);
      } catch {
        // 保持原样
      }
      target = join(page, "..", rel);
    }

    if (!existsSync(target)) {
      dead.push({ page: page.replace(`${ROOT}/`, "").replace(/\\/g, "/"), href: h });
    }
  }
}

check(`内部链接无死链（共 ${totalLinks} 个）`, dead.length === 0);

/* ---------- 内容抽查 ---------- */

const indexHtml = readFileSync(join(ROOT, "index.html"), "utf8");
check("首页含项目标题", indexHtml.includes("Agent 内核"));
check("首页列出对话", indexHtml.includes("session-row"));

const docsIndex = readFileSync(join(ROOT, "docs/index.html"), "utf8");
const docCount = (docsIndex.match(/class="session-row"/g) ?? []).length;
check(`教程索引列出 ${docCount} 篇`, docCount >= 9);

// 抽查一篇教程有没有正确渲染表格与代码块
const toolCallsDoc = join(ROOT, "docs/02-tool-calls-聚合.html");
if (existsSync(toolCallsDoc)) {
  const html = readFileSync(toolCallsDoc, "utf8");
  check("教程含代码块", html.includes("<pre class=\"code\""));
  check("教程含 TOC", html.includes("docs-toc"));
  check("教程有上下页导航", html.includes("pager"));
} else {
  check("找到 tool_calls 教程", false);
}

// 抽查对话页
const sessDir = join(ROOT, "sessions");
const sessFiles = readdirSync(sessDir).filter((f) => f.endsWith(".html") && f !== "index.html");
check(`对话页 >= 4 个（实际 ${sessFiles.length}）`, sessFiles.length >= 4);

if (sessFiles.length > 0) {
  const html = readFileSync(join(sessDir, sessFiles[0]!), "utf8");
  check("对话页含投影说明", html.includes("由事件日志投影得出"));
  check("对话页含不变量校验结果", html.includes("不变量"));
}

/* ---------- 报告页 ---------- */

const testsReport = join(ROOT, "reports/tests.html");
if (existsSync(testsReport)) {
  const html = readFileSync(testsReport, "utf8");
  check("测试报告页可读", html.includes("测试报告"));
}
const evalReport = join(ROOT, "reports/eval.html");
if (existsSync(evalReport)) {
  const html = readFileSync(evalReport, "utf8");
  check("评测报告页可读", html.includes("评测报告"));
}

/* ---------- 无后端依赖 ---------- */

/*
 * 只检查 <script> 块内的代码。
 * 直接搜全文会误报：教程讲 SSE 规范时正文里就出现 EventSource 这个词。
 */
let hasFetch = false;
for (const page of pages) {
  const html = readFileSync(page, "utf8");
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
  for (const code of scripts) {
    if (/\bfetch\(|new EventSource\(|["'`]\/api\//.test(code)) {
      hasFetch = true;
      break;
    }
  }
  if (hasFetch) break;
}
check("静态站脚本不含后端调用", !hasFetch);

/* ---------- 输出 ---------- */

console.log("");
console.log("=== 静态站自检 ===");
let failed = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) failed += 1;
}

if (dead.length > 0) {
  console.log("");
  console.log("死链明细：");
  for (const d of dead.slice(0, 15)) console.log(`  ${d.page} -> ${d.href}`);
  if (dead.length > 15) console.log(`  …另有 ${dead.length - 15} 个`);
}

console.log("");
console.log(`${checks.length - failed}/${checks.length} 项通过`);
if (failed > 0) process.exitCode = 1;
