/**
 * 交互式对话入口：npm run chat
 *
 * 这是「真的跟模型说话」的地方，与 npm test（验代码正确性）分开。
 *
 * 设计上刻意让工具调用可见——本项目的价值就在于 Agent 真的读了文件
 * 而不是凭空作答，把这一步藏起来等于藏起了全部卖点。
 */

import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { join, resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { createAgent } from "../src/core/agent.ts";
import { ToolRegistry } from "../src/core/registry.ts";
import { ToolPipeline, allowPaths, limitOutput, redactSecrets } from "../src/core/pipeline.ts";
import { LocalFs } from "../src/tools/local-fs.ts";
import { createReadFileTool, createListDirTool, createGrepTool } from "../src/tools/fs.ts";
import { createFetchUrlTool } from "../src/tools/http.ts";
import { OpenAiProvider } from "../src/providers/openai.ts";
import { withRetry } from "../src/providers/retry.ts";
import { EventLog } from "../src/trace/log.ts";
import { bootstrap, formatConfigError } from "../src/bootstrap.ts";
import type { SessionEvent } from "../src/trace/events.ts";

const SYSTEM_PROMPT = `你是一个研究助理，可以通过工具读取本地文件和抓取网页。

工作方式：
- 目录结构用 list_dir；定位内容用 grep；确认后再读 read_file。
- 相对路径以工作目录为基准，"." 就是当前工作目录。
- 工具报错时先判断路径或参数是否写错，改正后再试一次。
- 不需要看文件就能回答的问题（闲聊、算术、常识）直接回答，不要滥用工具。

回答要求：
- 用中文，简洁，给出具体依据（路径、行号、数字）。
- 找不到就直说缺什么，不要编造。`;

interface ChatOptions {
  workDir: string;
  tracePath: string;
  noWeb: boolean;
}

async function main(): Promise<void> {
  let boot;
  try {
    boot = bootstrap();
  } catch (err) {
    console.error(formatConfigError(err));
    process.exit(1);
  }

  const { config } = boot;
  const options = parseOptions();

  if (!boot.envFound) {
    console.error("提示：没有 .env 文件，正在使用环境变量或预设默认值。");
  }
  for (const w of boot.envWarnings) console.error(`警告：${w}`);

  const workDir = resolve(options.workDir);
  await mkdir(join(options.tracePath, ".."), { recursive: true });

  // ---- 工具集 ----
  const fs = new LocalFs({ roots: [workDir], maxFileSize: 512 * 1024 });
  const registry = new ToolRegistry()
    .register(createReadFileTool(fs, workDir))
    .register(createListDirTool(fs, workDir))
    .register(createGrepTool(fs, workDir));

  if (!options.noWeb) registry.register(createFetchUrlTool({ maxChars: 6000 }));

  const pipeline = new ToolPipeline({
    registry,
    hooks: [allowPaths([workDir], workDir), limitOutput(12_000), redactSecrets()],
  });

  const provider = withRetry(
    new OpenAiProvider({ baseUrl: config.baseUrl, apiKey: config.apiKey }),
    { maxAttempts: config.maxAttempts },
  );

  const log = new EventLog(options.tracePath);
  const agent = createAgent({
    provider,
    model: config.model,
    log,
    system: SYSTEM_PROMPT,
    tools: pipeline,
    maxSteps: config.maxSteps,
    strict: true,
  });

  // ---- 头部信息 ----
  console.log("");
  console.log("Agent 内核 · 对话");
  console.log("─".repeat(56));
  for (const line of boot.summary.split("\n")) console.log(`  ${line}`);
  console.log(`  工作目录: ${workDir}`);
  console.log(`  日志文件: ${options.tracePath}`);
  console.log("─".repeat(56));
  console.log("  命令: /help  /trace  /reset  /exit");
  console.log("");

  const rl = createInterface({ input: stdin, output: stdout });
  const startedAt = new Date();
  let round = 0;

  /*
   * 用异步迭代器逐行读，而不是 rl.question()。
   *
   * 原因：管道输入（`echo "问题" | node apps/chat.ts`）下，question() 的
   * Promise 在流结束时会 reject，导致只处理第一行就退出。异步迭代器
   * 能可靠地读完所有行，两种输入方式行为一致——脚本化测试才有意义。
   */
  const lines = rl[Symbol.asyncIterator]();

  // 让 Ctrl+C 优雅退出，而不是留下半截 trace
  let interrupted = false;
  rl.on("SIGINT", () => {
    interrupted = true;
    console.log("\n再见。");
    rl.close();
  });

  try {
    for (;;) {
      process.stdout.write("你 > ");
      const next = await lines.next();
      if (next.done) break;

      const input = String(next.value).trim();
      if (input === "") continue;

      if (input.startsWith("/")) {
        const shouldExit = await handleCommand(input, agent, options);
        if (shouldExit) break;
        continue;
      }

      round += 1;
      const t0 = Date.now();

      try {
        // 终端里逐字打印。用「是否已打印过文字」跟踪换行时机，
        // 避免在工具调用前多打一个空行。
        let started = false;

        const result = await agent.run({
          input,
          onEvent: (ev) => renderToolEvent(ev, config.maxSteps),
          onDelta: (d) => {
            if (d.kind !== "text") return;
            if (!started) {
              process.stdout.write("\nAgent > ");
              started = true;
            }
            process.stdout.write(d.delta);
          },
        });

        if (result.reason === "final") {
          // 答案已由 onDelta 逐字打印；这里只收尾换行
          process.stdout.write(started ? "\n" : "\n（模型没有给出文字回复）\n");
        } else if (result.reason === "error") {
          console.log(`\n出错：${result.error?.message ?? "未知错误"}`);
        } else if (result.reason === "maxSteps") {
          console.log(`\n（已达最大步数 ${config.maxSteps}，本轮中断）`);
        } else if (result.reason === "aborted") {
          console.log("\n（已取消）");
        }

        const secs = ((Date.now() - t0) / 1000).toFixed(1);
        const tools = result.events.filter((e) => e.t === "tool/call").length;
        const tokens = sumTokens(result.events);
        console.log(
          `  ${"·".repeat(3)} ${result.steps} 步 · ${tools} 次工具调用 · ${secs}s` +
            (tokens > 0 ? ` · ${tokens} tokens` : ""),
        );
        console.log("");
      } catch (err) {
        console.error(`\n运行失败：${err instanceof Error ? err.message : String(err)}`);
        console.error("可以继续提问，或输入 /exit 退出。\n");
      }
    }
  } finally {
    rl.close();
    if (!interrupted) {
      const mins = ((Date.now() - startedAt.getTime()) / 60000).toFixed(1);
      console.log(`本次对话 ${round} 轮，用时 ${mins} 分钟。`);
      console.log(`trace 已保存：${options.tracePath}`);
      console.log(`重放这一段对话：node scripts/tools/show-trace.ts "${options.tracePath}"`);
      console.log("");
    }
  }
}

/** 工具调用与结果的实时渲染。这是 chat 最有价值的部分 */
function renderToolEvent(ev: SessionEvent, maxSteps: number): void {
  switch (ev.t) {
    case "tool/call":
      console.log(
        `  → ${ev.name}(${truncate(JSON.stringify(ev.args), 90)})`,
      );
      break;
    case "tool/result": {
      const mark = ev.ok ? "✓" : "✗";
      const body = truncate(ev.output.replace(/\s+/g, " "), 110);
      console.log(`    ${mark} ${ev.ms}ms  ${body}`);
      break;
    }
    case "llm/response":
      if (ev.reasoning) {
        console.log(`  [思考] ${truncate(ev.reasoning.replace(/\s+/g, " "), 100)}`);
      }
      // 正文由 onDelta 逐字打印，这里不再输出——否则会重复一遍
      break;
    case "step/start":
      if (ev.step > 1) console.log(`  ── 第 ${ev.step} 步 ──`);
      break;
    default:
      break;
  }
  void maxSteps;
}

async function handleCommand(
  input: string,
  agent: { history: () => Promise<SessionEvent[]> },
  options: ChatOptions,
): Promise<boolean> {
  const [cmd, ...rest] = input.split(/\s+/);

  switch (cmd) {
    case "/exit":
    case "/quit":
      console.log("再见。");
      return true;

    case "/help":
      console.log(`
命令：
  /help    显示这段帮助
  /trace   查看本次会话的完整事件表
  /reset   开新会话（当前 trace 保留，下一轮写入新文件）
  /exit    退出

提示：
  Ctrl+C 也能退出。所有对话会自动落到 trace 文件，可用
  node scripts/tools/show-trace.ts <文件> 重放。
`);
      return false;

    case "/trace": {
      const events = await agent.history();
      if (events.length === 0) {
        console.log("（还没有产生事件）\n");
        return false;
      }
      console.log("");
      console.log("  序号  类型             摘要");
      console.log("  " + "─".repeat(70));
      events.forEach((ev, i) => {
        console.log(`  ${String(i + 1).padStart(3)}  ${ev.t.padEnd(16)} ${summarizeEvent(ev)}`);
      });
      console.log(`\n  共 ${events.length} 条事件，文件：${options.tracePath}\n`);
      return false;
    }

    case "/reset": {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      options.tracePath = join("traces", `chat-${stamp}.jsonl`);
      console.log(`已切换新会话，下一轮写入：${options.tracePath}`);
      console.log("注意：当前进程内的 Agent 仍绑定旧日志，重启 chat 才会真正切到新文件。\n");
      return false;
    }

    default:
      console.log(`未知命令 ${cmd}。输入 /help 查看可用命令。\n`);
      void rest;
      return false;
  }
}

function summarizeEvent(ev: SessionEvent): string {
  switch (ev.t) {
    case "turn/start":
      return `提问：${truncate(String(ev.input.content), 50)}`;
    case "llm/request":
      return `model=${ev.model} messages=${ev.messages.length} tools=${ev.tools.length}`;
    case "llm/response":
      return ev.ok
        ? `text=${JSON.stringify(truncate(ev.text, 40))} toolCalls=${ev.toolCalls.length}` +
            (ev.usage ? ` tokens=${ev.usage.totalTokens}` : "")
        : `失败：${truncate(ev.error ?? "", 50)}`;
    case "tool/call":
      return `${ev.name}(${truncate(JSON.stringify(ev.args), 40)})`;
    case "tool/result":
      return `${ev.ok ? "成功" : "失败"} ${ev.ms}ms ${truncate(ev.output.replace(/\s+/g, " "), 40)}`;
    case "turn/end":
      return `reason=${ev.reason}`;
    case "step/start":
      return `第 ${ev.step} 步`;
    case "step/end":
      return `第 ${ev.step} 步结束`;
    default:
      return "";
  }
}

function sumTokens(events: readonly SessionEvent[]): number {
  let n = 0;
  for (const e of events) if (e.t === "llm/response" && e.usage) n += e.usage.totalTokens;
  return n;
}

function truncate(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max)}…`;
}

function parseOptions(): ChatOptions {
  const argv = process.argv.slice(2);
  let workDir = ".";
  let tracePath = join("traces", `chat-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.jsonl`);
  let noWeb = false;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dir" && argv[i + 1]) {
      workDir = argv[++i]!;
    } else if (a === "--trace" && argv[i + 1]) {
      tracePath = argv[++i]!;
    } else if (a === "--no-web") {
      noWeb = true;
    } else if (a === "--help" || a === "-h") {
      console.log(`用法：node apps/chat.ts [选项]

  --dir <路径>   工作目录（默认当前目录）
  --trace <路径> trace 输出文件（默认 traces/chat-<时间戳>.jsonl）
  --no-web       禁用网页抓取
  -h, --help     显示帮助

配置来自 .env 或环境变量。默认用免密车道（kilo-free），无需 key。`);
      process.exit(0);
    }
  }

  return { workDir, tracePath, noWeb };
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : String(err));
  process.exit(1);
});
