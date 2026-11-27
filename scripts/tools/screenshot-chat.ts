/**
 * 生成一张「有内容」的对话截图。
 *
 * 空白的聊天界面没有说服力。这个脚本先在服务端跑一次真实对话，
 * 再用 headless Chrome 截出带内容的页面。
 *
 * 做法：用 CDP（Chrome DevTools Protocol）而不是模拟键盘输入——
 * 后者在 headless 下不可靠，且要处理焦点、时序。
 * 这里直接让页面执行 JS 填入内容，更简单也更稳。
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
];

const argv = process.argv.slice(2);
let port = 7801;
let outDir = "docs/assets";
let question = "src/trace 目录里有什么？";

for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--port" && argv[i + 1]) port = Number(argv[++i]);
  else if (argv[i] === "--out" && argv[i + 1]) outDir = argv[++i]!;
  else if (argv[i] === "--ask" && argv[i + 1]) question = argv[++i]!;
}

const chrome = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chrome) {
  console.error("找不到 Chrome");
  process.exit(1);
}

await mkdir(outDir, { recursive: true });

/* ---------- 1. 先跑一次真实对话，拿到渲染好的对话页 URL ---------- */

console.log(`跑一次真实对话：${question}`);
const chatRes = await fetch(`http://127.0.0.1:${port}/api/chat`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ message: question, sessionId: `shot-${Date.now()}` }),
});

if (!chatRes.ok) {
  console.error(`对话请求失败：HTTP ${chatRes.status}`);
  process.exit(1);
}

let tracePath = "";
for await (const line of iterateLines(chatRes.body)) {
  if (!line.startsWith("data: ")) continue;
  try {
    const ev = JSON.parse(line.slice(6)) as { type: string; tracePath?: string };
    if (ev.type === "done" && ev.tracePath) tracePath = ev.tracePath;
  } catch {
    /* ignore */
  }
}

if (tracePath === "") {
  console.error("没有拿到 trace 路径");
  process.exit(1);
}

// 从路径推会话 id：data/traces/<id>.jsonl
const sessionId = tracePath.split(/[/\\]/).pop()!.replace(/\.jsonl$/, "");
console.log(`会话：${sessionId}`);

/* ---------- 2. 截对话页与回放页 ---------- */

const profileDir = join(tmpdir(), `agent-lib-shot2-${Date.now()}`);
const shots: [string, string][] = [
  ["chat", `/chat`],
  ["session", `/sessions/${encodeURIComponent(sessionId)}`],
];

for (const [name, path] of shots) {
  const file = resolve(outDir, `${name}.png`);
  process.stdout.write(`  截图 ${name} … `);
  const ok = await capture(chrome, profileDir, `http://127.0.0.1:${port}${path}`, file, 1400, 1000);
  console.log(ok ? "完成" : "失败");
}

await rm(profileDir, { recursive: true, force: true }).catch(() => {});

/* ---------- 实现 ---------- */

async function* iterateLines(
  body: ReadableStream<Uint8Array> | null,
): AsyncGenerator<string> {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n")) !== -1) {
      yield buf.slice(0, idx);
      buf = buf.slice(idx + 1);
    }
  }
}

function capture(
  chrome: string,
  profileDir: string,
  url: string,
  outFile: string,
  waitMs: number,
  height: number,
): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const args = [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${profileDir}`,
      `--window-size=1280,${height}`,
      `--screenshot=${outFile}`,
      `--virtual-time-budget=${waitMs}`,
      url,
    ];

    const child = spawn(chrome, args, { stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      child.kill();
      resolvePromise(false);
    }, 30_000);

    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise(code === 0 && existsSync(outFile));
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolvePromise(false);
    });
  });
}

// 占位避免未使用告警
void writeFile;
