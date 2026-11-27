/**
 * 内置文件工具测试：验证工具的输出是模型可读的。
 *
 * 重点不是「工具能跑」，而是「模型看到这个输出能不能接着干活」——
 * 所以断言检查的是输出里有没有路径、行号、错误原因这些可操作信息。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "../../src/core/registry.ts";
import { LocalFs } from "../../src/tools/local-fs.ts";
import { createFileTools, createGrepTool, createListDirTool, createReadFileTool } from "../../src/tools/fs.ts";
import type { ToolCall } from "../../src/core/messages.ts";

async function withFixture(fn: (root: string, registry: ToolRegistry) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "agent-lib-tools-"));
  await writeFile(join(root, "a.ts"), "export const a = 1;\n", "utf8");
  await mkdir(join(root, "sub"), { recursive: true });
  await writeFile(join(root, "sub", "b.ts"), "export const b = 2;\n", "utf8");

  const fs = new LocalFs({ roots: [root] });
  const registry = new ToolRegistry();
  for (const tool of createFileTools(fs)) registry.register(tool);

  try {
    await fn(root, registry);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const call = (name: string, args: unknown): ToolCall => ({
  id: "c1",
  name,
  arguments: JSON.stringify(args),
});

test("read_file 返回文件内容", async () => {
  await withFixture(async (root, registry) => {
    const r = await registry.execute(call("read_file", { path: join(root, "a.ts") }));
    assert.equal(r.ok, true);
    assert.match(r.output, /export const a = 1/);
  });
});

test("read_file 缺少参数时给出可操作错误", async () => {
  await withFixture(async (_root, registry) => {
    const r = await registry.execute(call("read_file", {}));
    assert.equal(r.ok, false);
    assert.match(r.output, /path: 缺少必填字段/);
  });
});

test("read_file 多传字段被拒", async () => {
  await withFixture(async (root, registry) => {
    const r = await registry.execute(call("read_file", { path: join(root, "a.ts"), extra: 1 }));
    assert.equal(r.ok, false);
    assert.match(r.output, /不允许的字段/);
  });
});

test("list_dir 标注子目录与文件大小", async () => {
  await withFixture(async (root, registry) => {
    const r = await registry.execute(call("list_dir", { path: root }));
    assert.equal(r.ok, true);
    assert.match(r.output, /sub\//, "目录应带斜杠后缀");
    assert.match(r.output, /a\.ts\s+\(\d+B\)/, "文件应带大小");
    assert.match(r.output, /共 \d+ 项/);
  });
});

test("list_dir 空目录给出明确说明", async () => {
  await withFixture(async (root, registry) => {
    const empty = join(root, "empty");
    await mkdir(empty);
    const r = await registry.execute(call("list_dir", { path: empty }));
    assert.equal(r.ok, true);
    assert.match(r.output, /空目录/);
  });
});

test("grep 返回路径、行号与文本", async () => {
  await withFixture(async (root, registry) => {
    const r = await registry.execute(call("grep", { pattern: "export const", path: root }));
    assert.equal(r.ok, true);
    assert.match(r.output, /:\d+: /, "格式应为 path:line: text");
    assert.match(r.output, /找到 2 处匹配/);
  });
});

test("grep 无匹配时说明而不是返回空", async () => {
  await withFixture(async (root, registry) => {
    const r = await registry.execute(call("grep", { pattern: "不存在的内容", path: root }));
    assert.equal(r.ok, true);
    assert.match(r.output, /没有匹配/);
    assert.match(r.output, /不存在的内容/, "回显 pattern 便于模型确认");
  });
});

test("grep 正则非法时报可读错误", async () => {
  await withFixture(async (root, registry) => {
    const r = await registry.execute(call("grep", { pattern: "[未闭合", path: root }));
    assert.equal(r.ok, false);
    assert.match(r.output, /正则表达式/);
    assert.match(r.output, /无效/);
  });
});

test("越界路径被拒绝且错误可读", async () => {
  await withFixture(async (_root, registry) => {
    const r = await registry.execute(call("read_file", { path: "/etc/passwd" }));
    assert.equal(r.ok, false);
    assert.match(r.output, /不在允许范围/);
  });
});

test("工具 schema 全部是 object 且 required 非空", async () => {
  const fs = new LocalFs();
  const tools = [createReadFileTool(fs), createListDirTool(fs), createGrepTool(fs)];

  for (const tool of tools) {
    assert.equal((tool.parameters as { type?: string }).type, "object");
    const required = (tool.parameters as { required?: string[] }).required ?? [];
    assert.ok(required.length > 0, `${tool.name} 应有必填字段`);
    assert.ok(tool.description.length > 0, `${tool.name} 应有描述`);
  }
});
