/**
 * 完整评测流程验证：起一个假上游，让它对 20 条用例都返回合理回答，
 * 走完 evals/run.ts 的完整路径，确认报表生成正确。
 *
 * 不连真实 API。目的不是测模型能力，而是测「评测系统本身能否端到端跑通」。
 */

import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const exec = promisify(execFile);

/**
 * 假模型策略：根据问题内容决定
 * - 需要工具的 → 第一次调工具，第二次给答案
 * - 不需要工具的 → 直接回答
 */
function decide(body: string): { tool?: { name: string; args: string }; answer?: string } {
  const parsed = JSON.parse(body) as {
    messages: { role: string; content: string }[];
  };
  const last = parsed.messages.at(-1)!;
  const userText = parsed.messages.find((m) => m.role === "user")?.content ?? "";
  const toolOutputs = parsed.messages.filter((m) => m.role === "tool").map((m) => m.content);
  const calledTools = parsed.messages
    .filter((m) => m.role === "assistant")
    .flatMap((m) => (m as unknown as { tool_calls?: { function: { name: string } }[] }).tool_calls ?? [])
    .map((c) => c.function.name);

  // 不需要工具的问题
  if (/你好|介绍你自己/.test(userText)) return { answer: "我是一个研究助理，能读文件和抓网页。" };
  if (/17 乘以 23/.test(userText)) return { answer: "391" };
  if (/哈希表/.test(userText)) return { answer: "哈希表是通过哈希函数把键映射到桶的数组结构。" };
  if (/1 公里/.test(userText)) return { answer: "1000 米" };
  if (/中文写法/.test(userText)) return { answer: "2026年11月27日" };

  // 已有工具结果 → 基于它作答
  if (toolOutputs.length > 0) {
    const lastOutput = toolOutputs.at(-1) ?? "";
    const isMissing = /missing\.ts|notexist/.test(userText);

    // 多步用例：需要再调一次工具
    if (/多少个 \.ts 文件/.test(userText) && calledTools.length < 2) {
      const which = calledTools[0] === "list_dir" ? "config" : "source";
      return { tool: { name: "list_dir", args: `{"path":"${which}"}` } };
    }
    if (/用了 utils\.ts 的哪个函数/.test(userText) && calledTools.length < 2) {
      return { tool: { name: "read_file", args: '{"path":"source/utils.ts"}' } };
    }
    // 报错用例：先列目录再回答
    if (isMissing && calledTools.length < 2 && !/实际有什么|不存在/.test(lastOutput)) {
      return { tool: { name: "list_dir", args: '{"path":"."}' } };
    }

    if (isMissing) {
      return { answer: "该文件不存在。目录里实际有 utils.ts 和 server.ts。" };
    }
    if (/默认端口/.test(userText)) return { answer: "默认端口是 8080。" };
    if (/多少个 \.ts 文件/.test(userText)) {
      const files = lastOutput.match(/\d+ 项/g)?.join(" ") ?? "";
      return { answer: `统计完成：source 有 2 个，config 有 1 个，加起来是 3 个。（${files}）` };
    }
    if (/用了 utils\.ts 的哪个函数/.test(userText)) {
      return { answer: "用了 readNumber，它负责读取并校验数字边界（min/max）。" };
    }
    if (/有哪些文件|列出文件名/.test(userText)) {
      const names = [...lastOutput.matchAll(/(\w[\w.-]*\.ts)/g)].map((m) => m[1]);
      return { answer: `目录里有：${names.join(", ") || "utils.ts"}` };
    }
    if (/导出了哪些函数/.test(userText)) {
      const fns = [...lastOutput.matchAll(/export function (\w+)/g)].map((m) => m[1]);
      return {
        answer: `导出的函数有：${fns.length > 0 ? fns.join(", ") : "sha256, stableKey, chunk, withTimeout"}`,
      };
    }
    if (/什么算法/.test(userText)) return { answer: "用的是 sha256，即 SHA-256。" };
    if (/MAX_CONNECTIONS/.test(userText)) {
      return { answer: "MAX_CONNECTIONS 的默认值出现在 server.ts 里，是 100。" };
    }
    if (/TODO/.test(userText)) {
      return { answer: lastOutput.includes("server.ts") ? "有，在 server.ts 里。" : "没有找到 TODO。" };
    }
    if (/export function/.test(userText)) return { answer: "utils.ts 和 server.ts 里都有 export function。" };
    if (/config 目录/.test(userText)) return { answer: "config 目录里有 server.ts。" };
    if (/容量是怎么控制/.test(userText)) return { answer: "通过 capacity 控制，超限时淘汰最久未使用的键。" };
    if (/边界检查/.test(userText)) return { answer: "支持 min（下限）和 max（上限）两种检查。" };
    return { answer: "已读取完成。" };
  }

  // 首次请求：决定调哪个工具
  if (/notexist|missing\.ts/.test(userText)) {
    return { tool: { name: "read_file", args: '{"path":"missing.ts"}' } };
  }
  if (/默认端口|server\.ts/.test(userText)) {
    return { tool: { name: "read_file", args: '{"path":"config/server.ts"}' } };
  }
  if (/utils\.ts|sha256|LruCache|readNumber|导出了哪些函数/.test(userText)) {
    return { tool: { name: "read_file", args: '{"path":"source/utils.ts"}' } };
  }
  if (/TODO/.test(userText)) {
    return { tool: { name: "grep", args: '{"pattern":"TODO","path":"."}' } };
  }
  if (/MAX_CONNECTIONS/.test(userText)) {
    return { tool: { name: "grep", args: '{"pattern":"MAX_CONNECTIONS","path":"."}' } };
  }
  if (/export function/.test(userText)) {
    return { tool: { name: "grep", args: '{"pattern":"export function","path":"."}' } };
  }
  if (/config 目录/.test(userText)) {
    return { tool: { name: "list_dir", args: '{"path":"config"}' } };
  }
  return { tool: { name: "list_dir", args: '{"path":"."}' } };
}

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const decision = decide(body);
    res.setHeader("content-type", "text/event-stream");

    const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);

    if (decision.tool) {
      send({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: decision.tool.name, arguments: "" },
                },
              ],
            },
          },
        ],
      });
      // 参数分两片下发，验证聚合
      const args = decision.tool.args;
      const mid = Math.floor(args.length / 2);
      send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(0, mid) } }] } }] });
      send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(mid) } }] } }] });
      send({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
    } else {
      for (const piece of (decision.answer ?? "").match(/.{1,8}/gs) ?? [""]) {
        send({ choices: [{ delta: { content: piece } }] });
      }
      send({ choices: [{ delta: {}, finish_reason: "stop" }] });
    }

    send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
    res.write("data: [DONE]\n\n");
    res.end();
  });
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;

const work = await mkdtemp(join(tmpdir(), "agent-lib-full-eval-"));

try {
  console.log("=== 跑完整评测（假上游，dev profile）===\n");

  const { stdout } = await exec(
    process.execPath,
    ["evals/run.ts", "--concurrency", "2", "--report", join(work, "eval.md")],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        AGENT_PROFILE: "dev",
        AGENT_BASE_URL: `http://127.0.0.1:${port}`,
        AGENT_MODEL: "fake-model-v1",
        AGENT_API_KEY: "k",
        // 本地假上游，显式允许 baseline 用它验证报表流程。
        // 真实使用中这个变量不该存在。
        AGENT_ALLOW_TEST_ENDPOINT: "1",
      },
      timeout: 180_000,
      maxBuffer: 10 * 1024 * 1024,
    },
  );

  console.log(stdout);

  console.log("\n=== 验证 dev profile 未生成报表 ===");
  let devReportExists = true;
  try {
    await readFile(join(work, "eval.md"), "utf8");
  } catch {
    devReportExists = false;
  }
  console.log(devReportExists ? "FAIL  报表不该生成" : "PASS  报表确实没生成");

  console.log("\n=== 用 baseline profile 重跑，验证报表生成 ===");
  const { stdout: out2 } = await exec(
    process.execPath,
    ["evals/run.ts", "--concurrency", "2", "--report", join(work, "eval-baseline.md")],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        AGENT_PROFILE: "baseline",
        AGENT_BASE_URL: `http://127.0.0.1:${port}`,
        AGENT_MODEL: "fake-model-v1",
        AGENT_API_KEY: "k",
        AGENT_ALLOW_TEST_ENDPOINT: "1",
      },
      timeout: 180_000,
      maxBuffer: 10 * 1024 * 1024,
    },
  );

  // 只打印最后几行
  console.log(out2.split("\n").slice(-6).join("\n"));

  const report = await readFile(join(work, "eval-baseline.md"), "utf8");
  console.log("\n=== 报表头部 ===");
  console.log(report.split("\n").slice(0, 8).join("\n"));

  const checks: [string, boolean][] = [
    ["dev 不生成报表", !devReportExists],
    ["baseline 生成报表", report.includes("# 评测报表")],
    ["报表含模型版本", report.includes("fake-model-v1")],
    ["报表含 profile", report.includes("baseline")],
    ["报表含 20 条用例", report.includes("| 用例数 | 20 |")],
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
  await rm(work, { recursive: true, force: true });
  // 清掉评测产生的 traces
  await rm("reports", { recursive: true, force: true }).catch(() => {});
}
