/**
 * 用 Chrome headless 给本地站点截图。
 *
 * 为什么不用手动截：headless 可重复、可指定窗口尺寸、可等页面渲染完，
 * 而且重跑一次就能更新全部图片，不会漏。
 *
 * 依赖系统已装的 Chrome。找不到时给出提示而不是静默失败。
 *
 *   node scripts/tools/screenshot.ts
 *   node scripts/tools/screenshot.ts --port 7801 --out docs/assets
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
];

interface Shot {
  /** 输出文件名（不含扩展名） */
  name: string;
  /** 相对路径 */
  path: string;
  /** 视口尺寸 */
  width: number;
  height: number;
  /** 页面加载后额外等待毫秒，用于等动画/数据渲染 */
  waitMs: number;
  /** 说明，写进 README 图注 */
  caption: string;
}

const SHOTS: Shot[] = [
  { name: "home", path: "/", width: 1280, height: 900, waitMs: 600, caption: "首页：四段真实对话与当前状态" },
  { name: "tests", path: "/tests", width: 1280, height: 1000, waitMs: 800, caption: "测试面板：逐项状态与耗时" },
  { name: "docs", path: "/docs/02-tool-calls-%E8%81%9A%E5%90%88", width: 1280, height: 1000, waitMs: 800, caption: "教程页：左侧目录、右侧 TOC、代码块带语言标注" },
  { name: "chat", path: "/chat", width: 1280, height: 900, waitMs: 600, caption: "对话页：左侧消息、右侧工具调用卡片" },
  { name: "eval", path: "/eval", width: 1280, height: 900, waitMs: 600, caption: "评测看板：20 条用例与四项指标" },
  { name: "sessions", path: "/sessions", width: 1280, height: 900, waitMs: 600, caption: "对话列表：每段都标注轮次、工具数、token" },
];

const argv = process.argv.slice(2);
let port = 7801;
let outDir = "docs/assets";

for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--port" && argv[i + 1]) port = Number(argv[++i]);
  else if (argv[i] === "--out" && argv[i + 1]) outDir = argv[++i]!;
  else if (argv[i] === "--help" || argv[i] === "-h") {
    console.log("用法：node scripts/tools/screenshot.ts [--port 7801] [--out docs/assets]");
    process.exit(0);
  }
}

const chrome = CHROME_CANDIDATES.find((p) => p && existsSync(p));
if (!chrome) {
  console.error("找不到 Chrome。请安装，或手动截图后放到 docs/assets/。");
  console.error("找过的路径：");
  for (const p of CHROME_CANDIDATES) console.error(`  ${p}`);
  process.exit(1);
}

console.log(`Chrome: ${chrome}`);
console.log(`目标：http://127.0.0.1:${port}`);
console.log(`输出：${resolve(outDir)}`);

await mkdir(outDir, { recursive: true });

// 先确认服务在跑，否则截出来全是错误页
try {
  const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
} catch {
  console.error(`\n服务没在跑。先执行：npm run ui`);
  process.exit(1);
}

const profileDir = join(tmpdir(), `agent-lib-shot-${Date.now()}`);
let failed = 0;

for (const shot of SHOTS) {
  const url = `http://127.0.0.1:${port}${shot.path}`;
  const file = resolve(outDir, `${shot.name}.png`);

  process.stdout.write(`  截图 ${shot.name} … `);

  const ok = await capture(chrome, profileDir, url, file, shot, shot.waitMs);
  if (ok) {
    console.log("完成");
  } else {
    console.log("失败");
    failed += 1;
  }
}

await rm(profileDir, { recursive: true, force: true }).catch(() => {});

console.log("");
if (failed === 0) {
  console.log(`全部完成：${SHOTS.length} 张，位于 ${outDir}`);
} else {
  console.log(`${SHOTS.length - failed}/${SHOTS.length} 成功`);
  process.exitCode = 1;
}

/* ------------------------------------------------------------------ *
 * 实现
 * ------------------------------------------------------------------ */

/**
 * 调 Chrome 的 headless 截图。
 *
 * 用 --headless=new（新版）而非旧 headless：旧版对 CSS 变量与现代布局
 * 支持不完整，截出来会和真实页面不一致。
 *
 * --virtual-time-budget 让 Chrome 在指定虚拟时间后强制截图，
 * 比 sleep 更准：它会把计时器、动画都推进到那个时刻。
 */
function capture(
  chrome: string,
  profileDir: string,
  url: string,
  outFile: string,
  shot: Shot,
  waitMs: number,
): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const args = [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      `--user-data-dir=${profileDir}`,
      `--window-size=${shot.width},${shot.height}`,
      `--screenshot=${outFile}`,
      `--virtual-time-budget=${waitMs + 1500}`,
      url,
    ];

    const child = spawn(chrome, args, { stdio: ["ignore", "pipe", "pipe"] });

    let stderr = "";
    child.stderr.on("data", (b: Buffer) => {
      stderr += b.toString("utf8");
    });

    const timer = setTimeout(() => {
      child.kill();
      resolvePromise(false);
    }, 30_000);

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && existsSync(outFile)) {
        resolvePromise(true);
      } else {
        if (stderr.trim()) console.error(`\n    ${stderr.trim().split("\n")[0]}`);
        resolvePromise(false);
      }
    });

    child.on("error", () => {
      clearTimeout(timer);
      resolvePromise(false);
    });
  });
}
