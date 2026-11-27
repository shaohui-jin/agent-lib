/**
 * 最小 JSON Schema 校验器。
 *
 * 为什么手写：工具参数定义同时要用于「给模型看的 schema」和「运行时校验」，
 * 这两件事的对应关系是 Agent 设计里的一个真实难点。用 zod 会跳过这个认知
 * ——TS 类型在运行时不存在，必须靠一份运行时数据来校验。
 *
 * 支持的子集（覆盖工具参数的全部实际需要）：
 *   type / enum / const / required / properties / additionalProperties
 *   items / minItems / maxItems / minimum / maximum / minLength / maxLength
 *   pattern / anyOf / oneOf / description（仅文档用途）
 *
 * 刻意**不支持**：$ref / allOf / not / if-then-else / format。
 * 理由：工具参数不需要，支持它们只会让代码长到没人读得完。
 *
 * 错误信息面向模型而非开发者——模型要能看懂并自己改对参数。
 */

export interface JsonSchema {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  description?: string;
  enum?: readonly unknown[];
  const?: unknown;
  /** object */
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchema;
  /** array */
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  /** number / integer */
  minimum?: number;
  maximum?: number;
  /** string */
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  /** 组合 */
  anyOf?: readonly JsonSchema[];
  oneOf?: readonly JsonSchema[];
}

export interface ValidationIssue {
  /** JSON Pointer 风格的路径，如 "params.path" */
  path: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
}

/**
 * 校验一个值是否符合 schema。
 *
 * 返回所有问题而非第一个，这样模型一次就能看到全部错误——
 * 否则它得改一个、再试、再改一个，浪费轮次。
 */
export function validate(value: unknown, schema: JsonSchema): ValidationResult {
  const issues: ValidationIssue[] = [];
  walk(value, schema, "", issues);
  return { ok: issues.length === 0, issues };
}

/** 校验失败时抛出，携带可读消息。供工具的 parse 使用 */
export class SchemaError extends Error {
  readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[]) {
    super(formatIssues(issues));
    this.name = "SchemaError";
    this.issues = issues;
  }
}

/** 把问题列表格式化成模型可读的一段话 */
export function formatIssues(issues: readonly ValidationIssue[]): string {
  return issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ");
}

/** 校验并在失败时抛出 SchemaError */
export function assertValid(value: unknown, schema: JsonSchema): void {
  const result = validate(value, schema);
  if (!result.ok) throw new SchemaError(result.issues);
}

function walk(value: unknown, schema: JsonSchema, path: string, issues: ValidationIssue[]): void {
  // 组合类型优先：任一分支通过即可
  if (schema.anyOf) {
    const sub: ValidationIssue[][] = schema.anyOf.map((s) => {
      const local: ValidationIssue[] = [];
      walk(value, s, path, local);
      return local;
    });
    if (!sub.some((s) => s.length === 0)) {
      issues.push({
        path,
        message: `不符合任何一个允许的形态：${sub
          .map((s) => formatIssues(s))
          .join(" | ")}`,
      });
    }
    return;
  }

  if (schema.oneOf) {
    const matching = schema.oneOf.filter((s) => validate(value, s).ok).length;
    if (matching !== 1) {
      issues.push({
        path,
        message:
          matching === 0
            ? "不符合任何一个允许的形态"
            : `同时匹配 ${matching} 个形态，必须恰好匹配一个`,
      });
    }
    return;
  }

  if (schema.const !== undefined) {
    if (!deepEqual(value, schema.const)) {
      issues.push({ path, message: `必须是 ${JSON.stringify(schema.const)}` });
      return;
    }
  }

  if (schema.enum) {
    if (!schema.enum.some((allowed) => deepEqual(value, allowed))) {
      issues.push({
        path,
        message: `必须是以下之一：${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`,
      });
      return;
    }
  }

  if (schema.type) {
    const actual = typeOf(value);
    if (!matchesType(actual, schema.type)) {
      issues.push({ path, message: `类型应为 ${schema.type}，实际是 ${actual}` });
      // 类型都不对，继续检查子属性没有意义，还会产生大量噪音
      return;
    }
  }

  if (schema.type === "object") {
    walkObject(value as Record<string, unknown>, schema, path, issues);
  } else if (schema.type === "array") {
    walkArray(value as unknown[], schema, path, issues);
  } else if (schema.type === "string") {
    walkString(value as string, schema, path, issues);
  } else if (schema.type === "number" || schema.type === "integer") {
    walkNumber(value as number, schema, path, issues);
  }
}

function walkObject(
  obj: Record<string, unknown>,
  schema: JsonSchema,
  path: string,
  issues: ValidationIssue[],
): void {
  for (const key of schema.required ?? []) {
    if (!(key in obj)) {
      issues.push({ path: joinPath(path, key), message: "缺少必填字段" });
    }
  }

  const props = schema.properties ?? {};

  for (const [key, subSchema] of Object.entries(props)) {
    if (key in obj) walk(obj[key], subSchema, joinPath(path, key), issues);
  }

  // 未声明的字段
  const known = new Set(Object.keys(props));
  for (const key of Object.keys(obj)) {
    if (known.has(key)) continue;
    if (schema.additionalProperties === false) {
      issues.push({
        path: joinPath(path, key),
        message: `不允许的字段（允许的字段：${[...known].join(", ") || "无"}）`,
      });
    } else if (typeof schema.additionalProperties === "object") {
      walk(obj[key], schema.additionalProperties, joinPath(path, key), issues);
    }
  }
}

function walkArray(
  arr: unknown[],
  schema: JsonSchema,
  path: string,
  issues: ValidationIssue[],
): void {
  if (schema.minItems !== undefined && arr.length < schema.minItems) {
    issues.push({ path, message: `至少需要 ${schema.minItems} 项，实际 ${arr.length} 项` });
  }
  if (schema.maxItems !== undefined && arr.length > schema.maxItems) {
    issues.push({ path, message: `最多 ${schema.maxItems} 项，实际 ${arr.length} 项` });
  }
  if (schema.items) {
    for (let i = 0; i < arr.length; i += 1) {
      walk(arr[i], schema.items, joinPath(path, String(i)), issues);
    }
  }
}

function walkString(
  str: string,
  schema: JsonSchema,
  path: string,
  issues: ValidationIssue[],
): void {
  if (schema.minLength !== undefined && str.length < schema.minLength) {
    issues.push({ path, message: `长度至少 ${schema.minLength}，实际 ${str.length}` });
  }
  if (schema.maxLength !== undefined && str.length > schema.maxLength) {
    issues.push({ path, message: `长度最多 ${schema.maxLength}，实际 ${str.length}` });
  }
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(str)) {
    issues.push({ path, message: `不符合格式要求 ${schema.pattern}` });
  }
}

function walkNumber(
  num: number,
  schema: JsonSchema,
  path: string,
  issues: ValidationIssue[],
): void {
  if (schema.type === "integer" && !Number.isInteger(num)) {
    issues.push({ path, message: `必须是整数，实际 ${num}` });
  }
  if (schema.minimum !== undefined && num < schema.minimum) {
    issues.push({ path, message: `不能小于 ${schema.minimum}，实际 ${num}` });
  }
  if (schema.maximum !== undefined && num > schema.maximum) {
    issues.push({ path, message: `不能大于 ${schema.maximum}，实际 ${num}` });
  }
}

function matchesType(actual: string, expected: NonNullable<JsonSchema["type"]>): boolean {
  if (expected === "integer") return actual === "number" && true; // 由 walkNumber 单独判整数
  return actual === expected;
}

/** JSON 层面的类型名 */
export function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const t = typeof value;
  if (t === "object") return "object";
  if (t === "number") return "number";
  if (t === "string") return "string";
  if (t === "boolean") return "boolean";
  return t;
}

function joinPath(base: string, key: string): string {
  return base ? `${base}.${key}` : key;
}

/** 结构化深比较，用于 enum / const */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;

  const ta = typeOf(a);
  const tb = typeOf(b);
  if (ta !== tb) return false;

  if (ta === "array") {
    const aa = a as unknown[];
    const bb = b as unknown[];
    if (aa.length !== bb.length) return false;
    return aa.every((v, i) => deepEqual(v, bb[i]));
  }

  if (ta === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ka = Object.keys(ao);
    const kb = Object.keys(bo);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => k in bo && deepEqual(ao[k], bo[k]));
  }

  return false;
}
