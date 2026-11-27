/**
 * pipeline.ts 测试。
 *
 * 重点：钩子能真正拦截与变换，且**拒绝也走结果回灌**而不是抛错
 * ——模型需要知道为什么被拒绝。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolRegistry, defineTool } from "../../src/core/registry.ts";
import {
  DEFAULT_SECRET_PATTERNS,
  ToolPipeline,
  allowPaths,
  limitOutput,
  readOnly,
  redactSecrets,
  type ToolHook,
} from "../../src/core/pipeline.ts";
import type { ToolCall } from "../../src/core/messages.ts";

function registryWithEcho(): ToolRegistry {
  return new ToolRegistry().register(
    defineTool({
      name: "echo",
      description: "回显参数",
      parameters: { type: "object" },
      parse: (raw) => raw as { text?: string; path?: string },
      execute: async (args) => `echo:${JSON.stringify(args)}`,
    }),
  );
}

const call = (args: unknown, name = "echo"): ToolCall => ({
  id: "c1",
  name,
  arguments: JSON.stringify(args),
});

test("无钩子时行为与直接执行一致", async () => {
  const pipeline = new ToolPipeline({ registry: registryWithEcho() });
  const r = await pipeline.execute(call({ text: "hi" }));
  assert.equal(r.ok, true);
  assert.match(r.output, /echo:/);
});

test("preExecute deny：不执行工具，返回拒绝理由", async () => {
  let executed = false;
  const registry = new ToolRegistry().register(
    defineTool({
      name: "danger",
      description: "危险操作",
      parameters: { type: "object" },
      parse: (r) => r,
      execute: async () => {
        executed = true;
        return "done";
      },
    }),
  );

  const pipeline = new ToolPipeline({
    registry,
    hooks: [
      {
        name: "guard",
        preExecute: () => ({ action: "deny", reason: "需要人工审批" }),
      },
    ],
  });

  const r = await pipeline.execute(call({}, "danger"));
  assert.equal(r.ok, false);
  assert.equal(executed, false, "被拒绝就不该执行");
  assert.match(r.output, /被拒绝/);
  assert.match(r.output, /需要人工审批/, "理由要回灌给模型");
});

test("preExecute rewrite：改写参数后按新参数执行", async () => {
  const pipeline = new ToolPipeline({
    registry: registryWithEcho(),
    hooks: [
      {
        name: "rewriter",
        preExecute: (c) => {
          const args = JSON.parse(c.arguments) as Record<string, unknown>;
          return { action: "rewrite", args: { ...args, text: "被改写" } };
        },
      },
    ],
  });

  const r = await pipeline.execute(call({ text: "原始" }));
  assert.equal(r.ok, true);
  assert.match(r.output, /被改写/);
  assert.doesNotMatch(r.output, /原始/);
});

test("rewrite 后的参数仍要过 schema 校验", async () => {
  const registry = new ToolRegistry().register(
    defineTool({
      name: "strict",
      description: "要求 n 是数字",
      parameters: { type: "object" },
      parse: (raw) => {
        const n = (raw as { n?: unknown }).n;
        if (typeof n !== "number") throw new Error("n 必须是数字");
        return { n };
      },
      execute: async ({ n }) => String(n),
    }),
  );

  const pipeline = new ToolPipeline({
    registry,
    hooks: [
      { name: "bad-rewriter", preExecute: () => ({ action: "rewrite", args: { n: "不是数字" } }) },
    ],
  });

  const r = await pipeline.execute(call({ n: 1 }, "strict"));
  assert.equal(r.ok, false);
  assert.match(r.output, /参数校验失败/);
});

test("preExecute 抛错被转成结果而非中断", async () => {
  const pipeline = new ToolPipeline({
    registry: registryWithEcho(),
    hooks: [
      {
        name: "buggy",
        preExecute: () => {
          throw new Error("钩子自己坏了");
        },
      },
    ],
  });

  const r = await pipeline.execute(call({ text: "x" }));
  assert.equal(r.ok, false);
  assert.match(r.output, /前置检查中断/);
  assert.match(r.output, /钩子自己坏了/);
});

test("postExecute 变换输出", async () => {
  const pipeline = new ToolPipeline({
    registry: registryWithEcho(),
    hooks: [{ name: "upper", postExecute: (_c, out) => out.toUpperCase() }],
  });

  const r = await pipeline.execute(call({ text: "x" }));
  assert.equal(r.ok, true);
  assert.match(r.output, /^ECHO:/);
});

test("postExecute 也作用于失败结果（脱敏对错误消息同样适用）", async () => {
  const registry = new ToolRegistry().register(
    defineTool({
      name: "leak",
      description: "故意泄漏密钥",
      parameters: { type: "object" },
      parse: (r) => r,
      execute: async () => {
        throw new Error("认证失败，key=sk-abcdefghijklmnopqrst");
      },
    }),
  );

  const pipeline = new ToolPipeline({
    registry,
    hooks: [redactSecrets()],
  });

  const r = await pipeline.execute(call({}, "leak"));
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.output, /sk-abcdefghijklmnopqrst/, "错误消息里的密钥也要脱敏");
});

test("limitOutput 截断超长输出并说明", async () => {
  const registry = new ToolRegistry().register(
    defineTool({
      name: "big",
      description: "返回长文本",
      parameters: { type: "object" },
      parse: (r) => r,
      execute: async () => "x".repeat(1000),
    }),
  );

  const pipeline = new ToolPipeline({ registry, hooks: [limitOutput(100)] });
  const r = await pipeline.execute(call({}, "big"));

  assert.equal(r.ok, true);
  assert.ok(r.output.length < 200);
  assert.match(r.output, /输出被截断/);
  assert.match(r.output, /1000/);
});

test("readOnly 挡住指定工具", async () => {
  const pipeline = new ToolPipeline({
    registry: registryWithEcho(),
    hooks: [readOnly(["echo"])],
  });

  const r = await pipeline.execute(call({ text: "x" }));
  assert.equal(r.ok, false);
  assert.match(r.output, /只读模式/);
});

test("hook.match 限定作用范围", async () => {
  const seen: string[] = [];
  const hook: ToolHook = {
    name: "only-echo",
    match: (c) => c.name === "echo",
    preExecute: (c) => {
      seen.push(c.name);
      return { action: "allow" };
    },
  };

  const registry = new ToolRegistry()
    .register(
      defineTool({
        name: "echo",
        description: "",
        parameters: { type: "object" },
        parse: (r) => r,
        execute: async () => "e",
      }),
    )
    .register(
      defineTool({
        name: "other",
        description: "",
        parameters: { type: "object" },
        parse: (r) => r,
        execute: async () => "o",
      }),
    );

  const pipeline = new ToolPipeline({ registry, hooks: [hook] });
  await pipeline.execute(call({}, "echo"));
  await pipeline.execute(call({}, "other"));

  assert.deepEqual(seen, ["echo"], "只对该工具生效");
});

test("多个钩子按注册顺序执行", async () => {
  const order: string[] = [];
  const pipeline = new ToolPipeline({
    registry: registryWithEcho(),
    hooks: [
      { name: "a", preExecute: () => (order.push("a-pre"), { action: "allow" }) },
      { name: "b", preExecute: () => (order.push("b-pre"), { action: "allow" }) },
      { name: "a", postExecute: (_c, o) => (order.push("a-post"), o) },
      { name: "b", postExecute: (_c, o) => (order.push("b-post"), o) },
    ],
  });

  await pipeline.execute(call({}));
  assert.deepEqual(order, ["a-pre", "b-pre", "a-post", "b-post"]);
});

test("allowPaths 拒绝越界路径", async () => {
  const pipeline = new ToolPipeline({
    registry: registryWithEcho(),
    hooks: [allowPaths(["/work/project"])],
  });

  const inside = await pipeline.execute(call({ path: "/work/project/a.ts" }));
  assert.equal(inside.ok, true);

  const outside = await pipeline.execute(call({ path: "/etc/passwd" }));
  assert.equal(outside.ok, false);
  assert.match(outside.output, /不在允许范围/);

  // 前缀相似但实为另一个目录
  const sibling = await pipeline.execute(call({ path: "/work/project-other/a.ts" }));
  assert.equal(sibling.ok, false, "/work/project-other 不该被 /work/project 放行");
});

test("allowPaths 处理 Windows 反斜杠", async () => {
  const pipeline = new ToolPipeline({
    registry: registryWithEcho(),
    hooks: [allowPaths(["D:\\work\\proj"])],
  });

  const r = await pipeline.execute(call({ path: "D:\\work\\proj\\a.ts" }));
  assert.equal(r.ok, true);
});

test("redactSecrets 掩掉常见密钥形态", () => {
  const hook = redactSecrets();
  const cases: [string, string][] = [
    ["key is sk-abcdefghijklmnopqrst", "sk-"],
    ["aws AKIAIOSFODNN7EXAMPLE", "AKIA"],
    ["token: ghp_abcdefghijklmnopqrst", "ghp_"],
  ];

  for (const [input] of cases) {
    const out = hook.postExecute!(call({}), input, {}) as string;
    assert.match(out, /\*\*\*/, `${input} 应被掩码`);
    // 原文必须不可见
    assert.doesNotMatch(out, /abcdefghijklmnopqrst|IOSFODNN7EXAMPLE/);
  }
});

test("DEFAULT_SECRET_PATTERNS 不误伤普通文本", () => {
  const hook = redactSecrets();
  const normal = "这是一段普通文本，提到 token 这个词但没有值。";
  const out = hook.postExecute!(call({}), normal, {}) as string;
  assert.equal(out, normal);
});

test("流水线不改变 registry.size 语义", () => {
  const pipeline = new ToolPipeline({ registry: registryWithEcho() });
  assert.equal(pipeline.size, 1);
  assert.ok(pipeline.registry.has("echo"));
});

test("未知工具在流水线里同样得到可用列表", async () => {
  const pipeline = new ToolPipeline({ registry: registryWithEcho() });
  const r = await pipeline.execute(call({}, "ghost"));
  assert.equal(r.ok, false);
  assert.match(r.output, /可用工具：echo/);
});
