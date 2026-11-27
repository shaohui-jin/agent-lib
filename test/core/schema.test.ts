/**
 * schema.ts 测试。
 *
 * 重点：错误信息必须对**模型**有用。模型要靠它改对参数，
 * 所以断言不只检查 ok=false，还检查消息里有没有可操作的信息。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SchemaError,
  assertValid,
  deepEqual,
  formatIssues,
  typeOf,
  validate,
  type JsonSchema,
} from "../../src/core/schema.ts";

test("type：类型不符时报出实际类型", () => {
  const r = validate(42, { type: "string" });
  assert.equal(r.ok, false);
  assert.match(r.issues[0]!.message, /类型应为 string，实际是 number/);
});

test("type：integer 不接受小数", () => {
  assert.equal(validate(1.5, { type: "integer" }).ok, false);
  assert.equal(validate(2, { type: "integer" }).ok, true);
});

test("type：null 与 object 要区分开", () => {
  assert.equal(typeOf(null), "null");
  assert.equal(typeOf({}), "object");
  assert.equal(typeOf([]), "array");
  assert.equal(validate(null, { type: "object" }).ok, false);
});

test("required：缺少必填字段时报出字段路径", () => {
  const schema: JsonSchema = {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  };
  const r = validate({}, schema);
  assert.equal(r.ok, false);
  assert.equal(r.issues[0]!.path, "path");
  assert.match(r.issues[0]!.message, /缺少必填字段/);
});

test("additionalProperties=false：拒绝未知字段并列出允许项", () => {
  const schema: JsonSchema = {
    type: "object",
    properties: { a: { type: "string" } },
    additionalProperties: false,
  };
  const r = validate({ a: "x", b: 1 }, schema);
  assert.equal(r.ok, false);
  assert.match(r.issues[0]!.message, /不允许的字段/);
  assert.match(r.issues[0]!.message, /允许的字段：a/);
});

test("enum：报出全部允许值", () => {
  const r = validate("c", { type: "string", enum: ["a", "b"] });
  assert.equal(r.ok, false);
  assert.match(r.issues[0]!.message, /"a", "b"/);
});

test("const：精确匹配", () => {
  assert.equal(validate("x", { const: "x" }).ok, true);
  assert.equal(validate("y", { const: "x" }).ok, false);
});

test("enum 支持对象值（深比较）", () => {
  const allowed = { a: 1, b: [2, 3] };
  assert.equal(validate({ a: 1, b: [2, 3] }, { enum: [allowed] }).ok, true);
  assert.equal(validate({ a: 1, b: [2, 4] }, { enum: [allowed] }).ok, false);
});

test("数组：items / minItems / maxItems", () => {
  const schema: JsonSchema = {
    type: "array",
    items: { type: "number" },
    minItems: 2,
    maxItems: 3,
  };
  assert.equal(validate([1, 2], schema).ok, true);
  assert.equal(validate([1], schema).ok, false);
  assert.equal(validate([1, 2, 3, 4], schema).ok, false);

  const r = validate([1, "x"], schema);
  assert.equal(r.ok, false);
  assert.equal(r.issues[0]!.path, "1", "路径应指向出错的下标");
});

test("字符串：minLength / maxLength / pattern", () => {
  const schema: JsonSchema = { type: "string", minLength: 2, maxLength: 4, pattern: "^[a-z]+$" };
  assert.equal(validate("abc", schema).ok, true);
  assert.equal(validate("a", schema).ok, false);
  assert.equal(validate("abcde", schema).ok, false);
  assert.equal(validate("ABC", schema).ok, false);
});

test("数字：minimum / maximum", () => {
  const schema: JsonSchema = { type: "number", minimum: 0, maximum: 10 };
  assert.equal(validate(5, schema).ok, true);
  assert.equal(validate(-1, schema).ok, false);
  assert.equal(validate(11, schema).ok, false);
});

test("嵌套路径用点号连接", () => {
  const schema: JsonSchema = {
    type: "object",
    properties: {
      user: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
    },
    required: ["user"],
  };
  const r = validate({ user: {} }, schema);
  assert.equal(r.issues[0]!.path, "user.name");
});

test("anyOf：任一分支通过即可", () => {
  const schema: JsonSchema = {
    anyOf: [{ type: "string" }, { type: "number" }],
  };
  assert.equal(validate("x", schema).ok, true);
  assert.equal(validate(1, schema).ok, true);
  assert.equal(validate(true, schema).ok, false);
});

test("oneOf：必须恰好匹配一个", () => {
  // 用互斥的两个分支：字符串 或 数字
  const schema: JsonSchema = {
    oneOf: [{ type: "string" }, { type: "number" }],
  };
  assert.equal(validate("x", schema).ok, true);
  assert.equal(validate(5, schema).ok, true);
  assert.equal(validate(true, schema).ok, false);

  // 重叠分支：15 同时满足 minimum 0 与 minimum 10，应判为「同时匹配多个」
  const overlapping: JsonSchema = {
    oneOf: [
      { type: "number", minimum: 0 },
      { type: "number", minimum: 10 },
    ],
  };
  assert.equal(validate(5, overlapping).ok, true);
  assert.equal(validate(-5, overlapping).ok, false);

  const overlap = validate(15, overlapping);
  assert.equal(overlap.ok, false);
  assert.match(overlap.issues[0]!.message, /同时匹配 2 个形态/);
});

test("返回全部问题而非第一个", () => {
  const schema: JsonSchema = {
    type: "object",
    properties: {
      a: { type: "string" },
      b: { type: "number" },
    },
    required: ["a", "b"],
  };
  const r = validate({}, schema);
  // 两个必填都缺
  assert.equal(r.issues.length, 2, "一次给全，避免模型来回试");
});

test("类型错误时不继续检查子属性（避免噪音）", () => {
  const schema: JsonSchema = {
    type: "object",
    properties: { a: { type: "string" } },
    required: ["a"],
  };
  // 传了数组，不该再报「缺少 a」
  const r = validate([], schema);
  assert.equal(r.issues.length, 1);
  assert.match(r.issues[0]!.message, /类型应为 object/);
});

test("assertValid 失败时抛 SchemaError", () => {
  assert.throws(
    () => assertValid(1, { type: "string" }),
    (err: unknown) => {
      assert.ok(err instanceof SchemaError);
      assert.equal(err.issues.length, 1);
      return true;
    },
  );
});

test("formatIssues 生成模型可读的单行消息", () => {
  const msg = formatIssues([
    { path: "path", message: "缺少必填字段" },
    { path: "limit", message: "不能小于 1，实际 0" },
  ]);
  assert.equal(msg, "path: 缺少必填字段; limit: 不能小于 1，实际 0");
});

test("deepEqual：结构与值都相同才相等", () => {
  assert.equal(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), true);
  assert.equal(deepEqual({ a: 1 }, { a: 1, b: 2 }), false);
  assert.equal(deepEqual([1, 2], [1, 2, 3]), false);
  assert.equal(deepEqual(null, null), true);
  assert.equal(deepEqual(null, undefined), false);
});

test("没有 type 时只做 enum/const 检查，不误报", () => {
  assert.equal(validate(undefined, {}).ok, true);
  assert.equal(validate({ any: "thing" }, {}).ok, true);
});

test("真实工具 schema：read_file 形态", () => {
  const schema: JsonSchema = {
    type: "object",
    properties: { path: { type: "string", description: "文件路径" } },
    required: ["path"],
    additionalProperties: false,
  };
  assert.equal(validate({ path: "a.ts" }, schema).ok, true);
  assert.equal(validate({}, schema).ok, false);
  assert.equal(validate({ path: 1 }, schema).ok, false);
  assert.equal(validate({ path: "a.ts", extra: 1 }, schema).ok, false);
});
