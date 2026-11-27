/**
 * 免密车道连通性检查。
 *
 * 目的是验证「预设配好了能用」，而不是测模型能力。
 * 会真实发一次请求，消耗上游的公开额度。
 */

import { OpenAiProvider } from "../../src/providers/openai.ts";
import { loadConfig, ConfigError } from "../../src/config.ts";

const preset = process.argv[2] ?? "kilo-free";
const model = process.argv[3] ?? "kilo-auto/efficient";

const env = {
  AGENT_PROFILE: "dev",
  AGENT_PRESET: preset,
  AGENT_MODEL: model,
  AGENT_MAX_STEPS: "3",
};

let config;
try {
  config = loadConfig(env);
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`配置错误：${err.message}`);
    process.exit(1);
  }
  throw err;
}

console.log(`端点：${config.baseUrl}`);
console.log(`模型：${config.model}`);
console.log(`免密：${config.keyless}\n`);

const provider = new OpenAiProvider({
  baseUrl: config.baseUrl,
  apiKey: config.apiKey,
});

console.log("=== 发一次纯文本请求 ===");
let final: unknown;
const startedAt = Date.now();
try {
  const iter = provider.stream({
    model: config.model,
    messages: [{ role: "user", content: "只回复两个字：收到" }],
    tools: [],
  });

  let text = "";
  for (;;) {
    const next = await iter.next();
    if (next.done) {
      final = next.value;
      break;
    }
    if (next.value.type === "text") {
      text += next.value.delta;
      process.stdout.write(next.value.delta);
    }
  }
  console.log(`\n\n耗时 ${Date.now() - startedAt}ms`);
  console.log(`最终文本：${JSON.stringify((final as { text: string }).text)}`);
  console.log(`usage：${JSON.stringify((final as { usage?: unknown }).usage)}`);
} catch (err) {
  console.error(`请求失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

console.log("\n=== 发一次工具调用请求 ===");
const toolStartedAt = Date.now();
try {
  const iter = provider.stream({
    model: config.model,
    messages: [
      { role: "user", content: "列出当前目录的文件。用 list_dir 工具，path 传点号。" },
    ],
    tools: [
      {
        name: "list_dir",
        description: "列出目录下的文件与子目录",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "目录路径" },
          },
          required: ["path"],
        },
      },
    ],
  });

  let final2: unknown;
  for (;;) {
    const next = await iter.next();
    if (next.done) {
      final2 = next.value;
      break;
    }
  }

  const calls = (final2 as { toolCalls: { id: string; name: string; arguments: string }[] })
    .toolCalls;
  console.log(`耗时 ${Date.now() - toolStartedAt}ms`);
  console.log(`工具调用数：${calls.length}`);

  if (calls.length === 0) {
    console.log("FAIL  模型没有发起工具调用");
    process.exitCode = 1;
  } else {
    for (const c of calls) {
      console.log(`  ${c.name}(${c.arguments})  id=${c.id}`);
      // 关键：聚合后的参数必须是合法 JSON
      try {
        JSON.parse(c.arguments);
        console.log("  PASS  arguments 是合法 JSON");
      } catch {
        console.log("  FAIL  arguments 不是合法 JSON");
        process.exitCode = 1;
      }
      if (!c.id) {
        console.log("  FAIL  id 为空");
        process.exitCode = 1;
      }
      if (!c.name) {
        console.log("  FAIL  name 为空");
        process.exitCode = 1;
      }
    }
  }
} catch (err) {
  console.error(`请求失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
