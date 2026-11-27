/**
 * 端到端验证：起一个假的 OpenAI 兼容服务，跑完整的 CLI 流程，
 * 然后仅凭 trace.jsonl 重放出完整对话。
 *
 * 不连真实 API：这个脚本要能离线、可重复地验证「跑通 + 可重放」。
 */

import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { EventLog } from "../../src/trace/log.ts";
import { deriveMessages, validate } from "../../src/trace/project.ts";

const exec = promisify(execFile);

// ---- 假上游：第一次请求要求调 list_dir，第二次给出最终答案 ----
let callCount = 0;

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    callCount += 1;
    const isFirst = callCount === 1;

    res.setHeader("content-type", "text/event-stream");
    res.setHeader("cache-control", "no-cache");

    const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

    if (isFirst) {
      // 第一阶段：模型决定调工具，参数分片下发
      send({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "list_dir", arguments: "" },
                },
              ],
            },
          },
        ],
      });
      send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path"' } }] } }] });
      send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"."}' } }] } }] });
      send({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
    } else {
      // 第二阶段：带引用的最终回答
      for (const piece of ["目录里有 ", "sample.txt", " 这个文件。"]) {
        send({ choices: [{ delta: { content: piece } }] });
      }
      send({ choices: [{ delta: {}, finish_reason: "stop" }] });
      send({ choices: [], usage: { prompt_tokens: 200, completion_tokens: 15, total_tokens: 215 } });
    }

    res.write("data: [DONE]\n\n");
    res.end();
  });
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;

const workDir = await mkdtemp(join(tmpdir(), "agent-lib-e2e-"));
const docsDir = join(workDir, "docs");
const tracePath = join(workDir, "traces", "run.jsonl");
await mkdir(docsDir, { recursive: true });
await writeFile(join(docsDir, "sample.txt"), "示例内容\n", "utf8");

try {
  console.log("=== 运行 CLI ===");
  const { stdout, stderr } = await exec(
    process.execPath,
    ["apps/cli.ts", "这个目录里有什么？", "--dir", docsDir, "--trace", tracePath, "--no-web", "-v"],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        AGENT_PROFILE: "dev",
        AGENT_BASE_URL: `http://127.0.0.1:${port}`,
        AGENT_MODEL: "fake-model",
        AGENT_API_KEY: "test-key",
      },
      timeout: 60_000,
    },
  );

  console.log("--- stdout ---");
  console.log(stdout.trim());
  console.log("--- stderr（含实时步骤）---");
  console.log(stderr.trim());

  console.log("\n=== 验证 trace ===");
  const { events, warnings } = await new EventLog(tracePath).read();
  console.log(`事件数：${events.length}，警告：${warnings.length}`);
  console.log(`事件类型：${events.map((e) => e.t).join(" -> ")}`);

  console.log("\n=== 仅凭 trace 重放对话 ===");
  const messages = deriveMessages(events, { system: "你是研究助理" });
  for (const m of messages) {
    const label = m.role.padEnd(9);
    const body =
      m.role === "assistant" && m.toolCalls?.length
        ? `[调用 ${m.toolCalls.map((c) => `${c.name}(${c.arguments})`).join(", ")}]`
        : "content" in m
          ? m.content
          : "";
    const text = typeof body === "string" ? body : JSON.stringify(body);
    console.log(`${label} ${text.replace(/\s+/g, " ").slice(0, 90)}`);
  }

  console.log("\n=== 不变量校验 ===");
  const violations = validate(events);
  console.log(violations.length === 0 ? "全部通过" : JSON.stringify(violations, null, 2));

  console.log("\n=== 工具结果 ===");
  const toolResult = events.find((e) => e.t === "tool/result");
  if (toolResult && toolResult.t === "tool/result") {
    console.log(`ok=${toolResult.ok} output=${JSON.stringify(toolResult.output)}`);
  }

  console.log("\n=== token 统计 ===");
  let tokens = 0;
  for (const e of events) if (e.t === "llm/response" && e.usage) tokens += e.usage.totalTokens;
  console.log(`total=${tokens}`);

  // 断言
  const checks: [string, boolean][] = [
    ["CLI 输出包含答案", stdout.includes("sample.txt")],
    ["两个工具调用事件", events.filter((e) => e.t === "tool/call").length === 1],
    ["工具成功", Boolean(toolResult && toolResult.t === "tool/result" && toolResult.ok)],
    ["日志无警告", warnings.length === 0],
    ["不变量全通过", violations.length === 0],
    ["轮次已闭合", events.at(-1)?.t === "turn/end"],
    ["token 统计正确", tokens === 335],
  ];

  console.log("\n=== 断言 ===");
  let failed = 0;
  for (const [name, ok] of checks) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
    if (!ok) failed += 1;
  }
  if (failed > 0) process.exitCode = 1;
} finally {
  server.close();
  await rm(workDir, { recursive: true, force: true });
}
