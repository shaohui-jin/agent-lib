/**
 * 用 Chrome CDP 在 chat 页发一条消息并截图，验证流式与 md 渲染。
 *
 * 为什么不用模拟键盘：headless 下的焦点与时序不可靠。直接用 CDP
 * 的 Runtime.evaluate 触发页面里的逻辑更稳。
 *
 *   node scripts/tools/screenshot-stream.ts
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const CHROME = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
].find((p) => existsSync(p));

if (!CHROME) {
  console.error("找不到 Chrome");
  process.exit(1);
}

const PORT = 9222;
const PAGE = "http://127.0.0.1:7801/chat";
const OUT = resolve("docs/assets/chat-streaming.png");

await mkdir("docs/assets", { recursive: true });

const profileDir = join(tmpdir(), `cdp-shot-${Date.now()}`);

const chrome = spawn(
  CHROME!,
  [
    "--headless=new",
    "--disable-gpu",
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profileDir}`,
    "--window-size=1280,1000",
    "--hide-scrollbars",
    PAGE,
  ],
  { stdio: "ignore" },
);

/** 等 CDP 端口就绪 */
async function waitForCdp(timeoutMs = 15000): Promise<string> {
  const started = Date.now();
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = (await res.json()) as { type: string; webSocketDebuggerUrl: string }[];
      const page = list.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      /* 还没起 */
    }
    if (Date.now() - started > timeoutMs) throw new Error("CDP 启动超时");
    await new Promise((r) => setTimeout(r, 200));
  }
}

const wsUrl = await waitForCdp();

/** 极简 CDP 客户端：够用即可，不引库 */
class Cdp {
  #ws: WebSocket;
  #id = 0;
  #pending = new Map<number, (v: unknown) => void>();

  constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (e) => {
      const msg = JSON.parse(String(e.data)) as { id?: number; result?: unknown };
      if (msg.id !== undefined) {
        const resolve = this.#pending.get(msg.id);
        if (resolve) {
          this.#pending.delete(msg.id);
          resolve(msg.result);
        }
      }
    });
  }

  static async connect(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise<void>((res, rej) => {
      ws.addEventListener("open", () => res(), { once: true });
      ws.addEventListener("error", () => rej(new Error("WS 连接失败")), { once: true });
    });
    return new Cdp(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = (this.#id += 1);
    return new Promise((resolve) => {
      this.#pending.set(id, resolve);
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    this.#ws.close();
  }
}

const cdp = await Cdp.connect(wsUrl);
await cdp.send("Page.enable");
await cdp.send("Runtime.enable");

// 等页面加载完。模块脚本是异步加载的，要等 requestSubmit 可用
await new Promise((r) => setTimeout(r, 3000));

const question = "列出 src/trace 目录的文件，用表格呈现";

/*
 * 触发对话。
 *
 * 不能只 dispatch submit 事件——模块脚本晚于首次 evaluate 加载时，
 * 监听器还没挂上，事件会被丢弃。改为调用 form.requestSubmit()，
 * 它会走浏览器原生的提交路径，只要监听器在就能触发。
 */
const submitted = (await cdp.send("Runtime.evaluate", {
  expression: `
    (() => {
      const input = document.getElementById("chat-text");
      const form = document.getElementById("chat-form");
      if (!input || !form) return "no-elements";
      input.value = ${JSON.stringify(question)};
      if (typeof form.requestSubmit === "function") {
        form.requestSubmit();
        return "requestSubmit";
      }
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      return "dispatch";
    })()
  `,
  returnByValue: true,
})) as { result?: { value?: string } };

console.log(`提交方式：${submitted.result?.value}`);

console.log("已提交问题，等待回答完成…");

// 等 done（最多 120 秒）：轮询页面里统计文字是否出现
const deadline = Date.now() + 120_000;
let ready = false;
let lastStats = "";
let sawGrowing = false;
let lastLen = 0;

while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 800));
  const res = (await cdp.send("Runtime.evaluate", {
    expression: `JSON.stringify({
      stats: document.getElementById("run-stats")?.textContent || "",
      bodies: document.querySelectorAll(".msg-body.markdown").length,
      len: (document.querySelector(".msg-body.markdown")?.textContent || "").length
    })`,
    returnByValue: true,
  })) as { result?: { value?: string } };

  let info: { stats: string; bodies: number; len: number } | undefined;
  try {
    info = JSON.parse(res.result?.value ?? "{}") as typeof info;
  } catch {
    continue;
  }
  if (!info) continue;

  lastStats = info.stats;
  // 文字长度在增长 = 流式确实在工作
  if (info.len > lastLen) {
    if (lastLen > 0) sawGrowing = true;
    lastLen = info.len;
  }

  if (info.stats.includes("步") && !info.stats.includes("运行中")) {
    ready = true;
    break;
  }
}

console.log(ready ? `回答完成：${lastStats.replace(/\s+/g, " ")}` : `等待超时：${lastStats}`);
console.log(sawGrowing ? "PASS  观察到文字长度持续增长（流式生效）" : "WARN  没观察到文字增长");

// 多等一会让最后的渲染稳定
await new Promise((r) => setTimeout(r, 500));

// 截图
const shot = (await cdp.send("Page.captureScreenshot", { format: "png" })) as {
  data: string;
};
const { writeFile } = await import("node:fs/promises");
await writeFile(OUT, Buffer.from(shot.data, "base64"), "base64");

console.log(`截图已保存：${OUT}`);

// 顺带检查页面里是否有渲染后的 markdown 元素
const check = (await cdp.send("Runtime.evaluate", {
  expression: `
    (() => {
      const md = document.querySelector(".msg-body.markdown");
      if (!md) return "no-markdown-body";
      return JSON.stringify({
        hasTable: !!md.querySelector("table"),
        hasCode: !!md.querySelector("code"),
        hasList: !!md.querySelector("ul, ol"),
        hasP: !!md.querySelector("p"),
        textLen: md.textContent.length
      });
    })()
  `,
  returnByValue: true,
})) as { result?: { value?: string } };

console.log(`页面渲染检查：${check.result?.value}`);

cdp.close();
chrome.kill();
await rm(profileDir, { recursive: true, force: true }).catch(() => {});
