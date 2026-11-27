/**
 * 研究助理 CLI。
 *
 * 用法：
 *   node apps/cli.ts "这个仓库有哪些文件？"
 *   node apps/cli.ts "总结 a.ts 的内容" --dir ./src --trace traces/run1.jsonl
 *
 * 它自己决定读哪些文件、要不要抓网页，最后带引用作答。
 * 所有步骤落到 trace.jsonl，事后可重放。
 */

import { parseArgs } from "node:util";
import { resolve, join } from "node:path";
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

const SYSTEM_PROMPT = `你是一个研究助理。你的任务是回答问题，并尽量给出可核验的依据。

工作方式：
- 优先使用工具获取真实信息，不要凭记忆猜测文件内容或网页内容。
- 需要了解目录结构时用 list_dir；需要定位内容时用 grep；确认后再用 read_file。
- 引用文件时写出具体路径和行号（如果知道）。

回答要求：
- 用中文回答。
- 如果工具返回错误，先判断是不是路径或参数写错了，改正后再试一次。
- 如果确实找不到答案，直接说明缺什么信息，不要编造。`;

interface CliOptions {
  question: string;
  dir: string;
  tracePath: string;
  verbose: boolean;
  noWeb: boolean;
  maxSteps?: number;
}

async function main(): Promise<void> {
  const options = parseCli();

  let boot;
  try {
    boot = bootstrap();
  } catch (err) {
    console.error(formatConfigError(err));
    process.exit(1);
  }
  const { config } = boot;

  const root = resolve(options.dir);
  const tracePath = resolve(options.tracePath);
  await mkdir(join(tracePath, ".."), { recursive: true });

  // ---- 工具集 ----
  const fs = new LocalFs({ roots: [root], maxFileSize: 512 * 1024 });
  const registry = new ToolRegistry()
    .register(createReadFileTool(fs, root))
    .register(createListDirTool(fs, root))
    .register(createGrepTool(fs, root));

  if (!options.noWeb) {
    registry.register(createFetchUrlTool({ maxChars: 6000 }));
  }

  // 策略集中放在这里，而不是每个工具内部。
  // 第二个参数是相对路径的解析基准：模型说 "." 指的是资料目录本身，
  // 而不是进程 cwd，否则相对路径会全部被判为越界。
  const pipeline = new ToolPipeline({
    registry,
    hooks: [allowPaths([root], root), limitOutput(12_000), redactSecrets()],
  });

  const provider = withRetry(
    new OpenAiProvider({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
    }),
    {
      maxAttempts: config.maxAttempts,
      ...(options.verbose
        ? {
            onRetry: (info: { attempt: number; error: Error; delayMs: number }) => {
              console.error(
                `[重试] 第 ${info.attempt} 次尝试失败：${info.error.message.slice(0, 120)}；${info.delayMs}ms 后重试`,
              );
            },
          }
        : {}),
    },
  );

  const log = new EventLog(tracePath);
  const agent = createAgent({
    provider,
    model: config.model,
    log,
    system: SYSTEM_PROMPT,
    tools: pipeline,
    maxSteps: options.maxSteps ?? config.maxSteps,
    strict: true,
  });

  if (options.verbose) {
    console.error(boot.summary);
    console.error(`[root]    ${root}`);
    console.error(`[trace]   ${tracePath}`);
    console.error("");
  }

  const startedAt = Date.now();
  const runInput = {
    input: options.question,
    ...(options.verbose ? { onEvent: renderEvent } : {}),
    /*
     * 流式只在 verbose 时开，并且走 stderr。
     *
     * cli 的定位是单次问答，最终答案必须能通过 stdout 管道给别的命令。
     * 若把增量也写 stdout，`npm run demo -- "..." > out.txt` 会得到一堆
     * 中间态内容。verbose 时写 stderr 既能看见过程，又不影响管道。
     */
    ...(options.verbose
      ? {
          onDelta: (d: { kind: string; delta: string }) => {
            if (d.kind === "text") process.stderr.write(d.delta);
          },
        }
      : {}),
  };
  const result = await agent.run(runInput);

  if (options.verbose) console.error("");

  // 最终答案走 stdout，便于管道
  console.log(result.text || "（模型没有给出文字回复）");

  if (options.verbose || result.reason !== "final") {
    const elapsed = Date.now() - startedAt;
    const toolCalls = result.events.filter((e) => e.t === "tool/call").length;
    const tokens = sumTokens(result.events);
    console.error(
      `\n[统计] 结束原因=${result.reason} 步数=${result.steps} 工具调用=${toolCalls} ` +
        `耗时=${(elapsed / 1000).toFixed(1)}s tokens=${tokens || "未知"}`,
    );
    if (result.error) console.error(`[错误] ${result.error.message}`);
  }

  if (result.reason === "error") process.exitCode = 1;
}

function parseCli(): CliOptions {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: "string", default: "." },
      trace: { type: "string", default: join("traces", `run-${Date.now()}.jsonl`) },
      verbose: { type: "boolean", short: "v", default: false },
      "no-web": { type: "boolean", default: false },
      "max-steps": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    printHelp();
    process.exit(0);
  }

  const question = positionals.join(" ").trim();
  if (!question) {
    printHelp();
    process.exit(1);
  }

  const out: CliOptions = {
    question,
    dir: values.dir as string,
    tracePath: values.trace as string,
    verbose: Boolean(values.verbose),
    noWeb: Boolean(values["no-web"]),
  };
  if (values["max-steps"]) out.maxSteps = Number(values["max-steps"]);
  return out;
}

function printHelp(): void {
  console.log(`研究助理 Agent

用法：
  node apps/cli.ts "问题" [选项]

选项：
  --dir <路径>        资料目录（默认当前目录）
  --trace <路径>      trace 输出文件（默认 traces/run-<时间戳>.jsonl）
  --no-web            禁用网页抓取，只读本地文件
  --max-steps <n>     最大步数
  -v, --verbose       实时打印每一步
  -h, --help          显示帮助

环境变量（参考 .env.example）：
  AGENT_PROFILE   dev / baseline / local
  AGENT_BASE_URL  OpenAI 兼容端点
  AGENT_MODEL     模型名
  AGENT_API_KEY   API key`);
}

/** 实时渲染事件，让人能看到 Agent 在做什么 */
function renderEvent(event: SessionEvent): void {
  switch (event.t) {
    case "step/start":
      console.error(`\n── 第 ${event.step} 步 ──`);
      break;
    case "llm/response":
      if (event.reasoning) {
        console.error(`[思考] ${truncate(event.reasoning, 300)}`);
      }
      // 正文已由 onDelta 逐字写到 stderr，这里不再重复
      if (!event.ok) console.error(`[失败] ${event.error}`);
      for (const call of event.toolCalls) {
        console.error(`[调用] ${call.name}(${truncate(call.arguments, 200)})`);
      }
      break;
    case "tool/result":
      console.error(
        `[结果] ${event.ok ? "成功" : "失败"} ${event.ms}ms：${truncate(event.output, 200)}`,
      );
      break;
    default:
      break;
  }
}

function sumTokens(events: readonly SessionEvent[]): number {
  let total = 0;
  for (const e of events) {
    if (e.t === "llm/response" && e.usage) total += e.usage.totalTokens;
  }
  return total;
}

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}…`;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : String(err));
  process.exit(1);
});
