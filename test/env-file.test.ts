/**
 * env-file.ts 测试。
 *
 * 重点是那些「看起来能用但会静默出错」的情况：引号内的 # 被当注释、
 * BOM 让第一个变量名变成 \uFEFFKEY、命令行覆盖不到 .env。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEnvFile, loadEnvFile, parseEnvFile } from "../src/env-file.ts";

test("基本键值", () => {
  const { values } = parseEnvFile("A=1\nB=two\n");
  assert.deepEqual(values, { A: "1", B: "two" });
});

test("注释行与空行被跳过", () => {
  const { values } = parseEnvFile("# 注释\n\nA=1\n   \n# 又一行注释\n");
  assert.deepEqual(values, { A: "1" });
});

test("双引号保留内部空格", () => {
  const { values } = parseEnvFile('KEY="带 空格 的值"\n');
  assert.equal(values.KEY, "带 空格 的值");
});

test("单引号同样处理", () => {
  const { values } = parseEnvFile("KEY='single quoted'\n");
  assert.equal(values.KEY, "single quoted");
});

test("引号内的 # 不被当注释", () => {
  // 这条最容易写错：KEY="a#b" 若按行尾注释处理会变成 "a
  const { values } = parseEnvFile('KEY="a#b"\nOTHER=x\n');
  assert.equal(values.KEY, "a#b");
  assert.equal(values.OTHER, "x");
});

test("未加引号时行尾注释被去掉", () => {
  const { values } = parseEnvFile("KEY=value  # 这是注释\n");
  assert.equal(values.KEY, "value");
});

test("URL 里的 # 不被误判为注释", () => {
  // 要求 # 前有空白才算注释，所以 https://x/y#frag 应完整保留
  const { values } = parseEnvFile("URL=https://example.com/a#frag\n");
  assert.equal(values.URL, "https://example.com/a#frag");
});

test("支持 export 前缀", () => {
  const { values } = parseEnvFile("export AGENT_MODEL=kilo-auto/free\n");
  assert.equal(values.AGENT_MODEL, "kilo-auto/free");
});

test("值里有等号不被截断", () => {
  const { values } = parseEnvFile("KEY=a=b=c\n");
  assert.equal(values.KEY, "a=b=c");
});

test("带 BOM 的文件首个变量名不被污染", () => {
  // Windows 记事本默认带 BOM，不处理会让第一个 key 变成 \uFEFFAGENT_MODEL
  const { values } = parseEnvFile("\uFEFFAGENT_MODEL=x\n");
  assert.deepEqual(values, { AGENT_MODEL: "x" });
  assert.equal(Object.keys(values)[0], "AGENT_MODEL");
});

test("CRLF 行尾被正确切分", () => {
  const { values } = parseEnvFile("A=1\r\nB=2\r\n");
  assert.deepEqual(values, { A: "1", B: "2" });
});

test("空值允许", () => {
  const { values } = parseEnvFile("AGENT_PRESET=\n");
  assert.equal(values.AGENT_PRESET, "");
});

test("缺 = 的行给出警告而非崩溃", () => {
  const { values, warnings } = parseEnvFile("这一行没有等号\nA=1\n");
  assert.deepEqual(values, { A: "1" });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /第 1 行缺少 "="/);
});

test("非法变量名给出警告", () => {
  const { values, warnings } = parseEnvFile("2INVALID=x\nA=1\n");
  assert.deepEqual(values, { A: "1" });
  assert.match(warnings[0]!, /非法字符/);
});

test("引号没闭合时按原文返回", () => {
  const { values } = parseEnvFile('KEY="未闭合\n');
  assert.equal(values.KEY, "未闭合");
});

/* ---------------- 文件读取 ---------------- */

test("文件不存在时返回 found:false 而不抛错", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-lib-env-"));
  try {
    const r = loadEnvFile(join(dir, "nope.env"));
    assert.equal(r.found, false);
    assert.deepEqual(r.values, {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("读取真实文件", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-lib-env-"));
  try {
    const path = join(dir, ".env");
    await writeFile(path, "AGENT_PRESET=kilo-free\nAGENT_MODEL=kilo-auto/free\n", "utf8");
    const r = loadEnvFile(path);
    assert.equal(r.found, true);
    assert.equal(r.values.AGENT_PRESET, "kilo-free");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ---------------- 合并优先级 ---------------- */

test("已有环境变量优先于 .env", () => {
  const target: Record<string, string | undefined> = { AGENT_MODEL: "命令行指定" };
  const { applied, skipped } = applyEnvFile(
    { AGENT_MODEL: "来自文件", AGENT_PRESET: "kilo-free" },
    target,
  );

  assert.equal(target.AGENT_MODEL, "命令行指定", "命令行必须能覆盖 .env");
  assert.equal(target.AGENT_PRESET, "kilo-free");
  assert.deepEqual(applied, ["AGENT_PRESET"]);
  assert.deepEqual(skipped, ["AGENT_MODEL"]);
});

test("环境变量为空串时视为未设置，允许 .env 填充", () => {
  const target: Record<string, string | undefined> = { AGENT_MODEL: "" };
  applyEnvFile({ AGENT_MODEL: "来自文件" }, target);
  assert.equal(target.AGENT_MODEL, "来自文件");
});

test("多次合并不覆盖已应用的键", () => {
  const target: Record<string, string | undefined> = {};
  applyEnvFile({ A: "1" }, target);
  applyEnvFile({ A: "2" }, target);
  assert.equal(target.A, "1");
});
