/**
 * 内置文件工具：read_file / list_dir / grep。
 *
 * 三个工具都只依赖 `FsProvider`，不直接 import `node:fs`。
 * 这样同一套工具能跑在本地、只读沙箱或未来的远程后端上。
 *
 * `baseDir` 用于解析相对路径。模型说 "a.ts" 或 "." 时，期望的是
 * 「相对资料目录」而不是「相对进程 cwd」——不传则用 cwd。
 */

import type { ToolDefinition } from "../core/registry.ts";
import { assertValid } from "../core/schema.ts";
import type { FsProvider } from "./fs-seam.ts";
import { resolve } from "node:path";

/** 从 schema 生成 parse 函数：校验 + 断言类型成立 */
function parseWith<T>(schema: Record<string, unknown>, pick: (raw: Record<string, unknown>) => T) {
  return (raw: unknown): T => {
    assertValid(raw, schema as never);
    return pick(raw as Record<string, unknown>);
  };
}

/** 相对路径按 baseDir 解析 */
function withBase(base: string) {
  return (p: string) => resolve(base, p);
}

export function createReadFileTool(
  fs: FsProvider,
  baseDir?: string,
): ToolDefinition<{ path: string }> {
  const resolvePath = withBase(baseDir ?? process.cwd());
  const schema = {
    type: "object",
    properties: {
      path: { type: "string", description: "文件路径（相对路径以资料目录为基准）" },
    },
    required: ["path"],
    additionalProperties: false,
  } as const;

  return {
    name: "read_file",
    description: "读取一个文本文件的全部内容。路径可以是绝对路径，或相对于资料目录的路径。",
    parameters: schema,
    parse: parseWith(schema, (raw) => ({ path: raw.path as string })),
    execute: async ({ path }) => fs.read(resolvePath(path)),
  };
}

export function createListDirTool(
  fs: FsProvider,
  baseDir?: string,
): ToolDefinition<{ path: string }> {
  const resolvePath = withBase(baseDir ?? process.cwd());
  const schema = {
    type: "object",
    properties: {
      path: { type: "string", description: '目录路径（"." 表示资料目录根）' },
    },
    required: ["path"],
    additionalProperties: false,
  } as const;

  return {
    name: "list_dir",
    description:
      '列出一个目录下的文件与子目录（不递归）。用 "." 表示资料目录根。返回名称、类型与大小。',
    parameters: schema,
    parse: parseWith(schema, (raw) => ({ path: raw.path as string })),
    execute: async ({ path }) => {
      const abs = resolvePath(path);
      const entries = await fs.list(abs);
      if (entries.length === 0) return `${path} 是空目录`;

      const lines = entries.map((e) =>
        e.kind === "dir" ? `${e.name}/` : `${e.name}  (${formatSize(e.size)})`,
      );
      return `${path} 共 ${entries.length} 项：\n${lines.join("\n")}`;
    },
  };
}

export function createGrepTool(
  fs: FsProvider,
  baseDir?: string,
): ToolDefinition<{ pattern: string; path: string }> {
  const resolvePath = withBase(baseDir ?? process.cwd());
  const schema = {
    type: "object",
    properties: {
      pattern: { type: "string", description: "正则表达式" },
      path: { type: "string", description: '搜索起点，文件或目录（"." 表示资料目录根）' },
    },
    required: ["pattern", "path"],
    additionalProperties: false,
  } as const;

  return {
    name: "grep",
    description:
      '在文件或目录中按正则搜索内容，返回匹配行的路径、行号与文本。目录会递归搜索，自动跳过 node_modules 等目录。用 "." 表示资料目录根。',
    parameters: schema,
    parse: parseWith(schema, (raw) => ({
      pattern: raw.pattern as string,
      path: raw.path as string,
    })),
    execute: async ({ pattern, path }) => {
      // 正则非法时给出可读错误，让模型自己改
      try {
        new RegExp(pattern);
      } catch {
        throw new Error(`正则表达式 "${pattern}" 无效`);
      }

      const matches = await fs.search(pattern, resolvePath(path));
      if (matches.length === 0) return `没有匹配 "${pattern}" 的内容`;

      const lines = matches.map((m) => `${m.path}:${m.line}: ${m.text}`);
      return `找到 ${matches.length} 处匹配：\n${lines.join("\n")}`;
    },
  };
}

function formatSize(size: number | undefined): string {
  if (size === undefined) return "?";
  if (size < 1024) return `${size}B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`;
  return `${(size / 1024 / 1024).toFixed(1)}MB`;
}

/** 一次性创建全部内置文件工具（不含 http） */
export function createFileTools(fs: FsProvider, baseDir?: string): ToolDefinition<never>[] {
  return [
    createReadFileTool(fs, baseDir),
    createListDirTool(fs, baseDir),
    createGrepTool(fs, baseDir),
  ] as unknown as ToolDefinition<never>[];
}
