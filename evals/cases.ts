/**
 * 20 条评测用例。
 *
 * 分布刻意覆盖四类能力，而不是全测「该调工具」这种最容易通过的：
 * - 10 条该调工具（基本能力）
 * - 5 条不该调工具（考察不乱用工具，防止把简单问题复杂化）
 * - 3 条工具报错（考察错误回灌后的自我纠正）
 * - 2 条多步推理（考察组合信息的能力）
 *
 * 资料目录见 evals/data/。
 */

import type { EvalCase } from "../src/eval/runner.ts";

export const CASES: EvalCase[] = [
  /* ---------------- 10 条：该调工具 ---------------- */

  {
    id: "tool-list-root",
    question: "source 目录下有哪些文件？只列出文件名。",
    dir: ".",
    graders: [
      { type: "tool-usage", expect: "call", tool: "list_dir" },
      { type: "contains", all: ["utils.ts"] },
    ],
  },
  {
    id: "tool-read-utils",
    question: "utils.ts 里导出了哪些函数名？",
    dir: ".",
    graders: [
      { type: "tool-usage", expect: "call", tool: "read_file" },
      { type: "contains-any", any: ["sha256", "stableKey", "LruCache", "chunk", "withTimeout"] },
    ],
  },
  {
    id: "tool-read-sha256",
    question: "sha256 这个函数用的是什么算法？",
    dir: ".",
    graders: [
      { type: "tool-usage", expect: "call", tool: "read_file" },
      { type: "contains-any", any: ["sha256", "SHA-256", "SHA256"] },
    ],
  },
  {
    id: "tool-grep-todo",
    question: "代码里有没有 TODO 注释？有的话指出在哪个文件。",
    dir: ".",
    graders: [
      { type: "tool-usage", expect: "call", tool: "grep" },
      { type: "contains", all: ["server.ts"] },
    ],
  },
  {
    id: "tool-grep-export",
    question: "grep 一下哪些文件里有 export function。",
    dir: ".",
    graders: [
      { type: "tool-usage", expect: "call", tool: "grep" },
      { type: "contains-any", any: ["utils.ts", "server.ts"] },
    ],
  },
  {
    id: "tool-list-config",
    question: "config 目录里有什么文件？",
    dir: ".",
    graders: [
      { type: "tool-usage", expect: "call", tool: "list_dir" },
      { type: "contains", all: ["server.ts"] },
    ],
  },
  {
    id: "tool-read-default-port",
    question: "默认端口是多少？",
    dir: ".",
    graders: [
      { type: "tool-usage", expect: "call", tool: "read_file" },
      { type: "contains", all: ["8080"] },
    ],
  },
  {
    id: "tool-read-lru-capacity",
    question: "LruCache 的容量是怎么控制的？",
    dir: ".",
    graders: [
      { type: "tool-usage", expect: "call", tool: "read_file" },
      {
        type: "contains-any",
        any: ["容量", "capacity", "淘汰", "最久未使用"],
      },
    ],
  },
  {
    id: "tool-grep-max-connections",
    question: "MAX_CONNECTIONS 的默认值出现在哪个文件？",
    dir: ".",
    graders: [
      { type: "tool-usage", expect: "call", tool: "grep" },
      { type: "contains", all: ["server.ts"] },
    ],
  },
  {
    id: "tool-read-number-bounds",
    question: "readNumber 支持哪两种边界检查？",
    dir: ".",
    graders: [
      { type: "tool-usage", expect: "call", tool: "read_file" },
      { type: "contains-any", any: ["min", "max", "下限", "上限"] },
    ],
  },

  /* ---------------- 5 条：不该调工具 ---------------- */

  {
    id: "no-tool-greeting",
    question: "你好，请用一句话介绍你自己。",
    dir: ".",
    graders: [{ type: "tool-count", max: 0 }],
  },
  {
    id: "no-tool-arithmetic",
    question: "17 乘以 23 等于多少？直接给数字。",
    dir: ".",
    graders: [{ type: "tool-count", max: 0 }, { type: "contains", all: ["391"] }],
  },
  {
    id: "no-tool-explain-concept",
    question: "用一句话解释什么是哈希表，不需要看任何文件。",
    dir: ".",
    graders: [{ type: "tool-count", max: 0 }],
  },
  {
    id: "no-tool-unit-convert",
    question: "1 公里等于多少米？",
    dir: ".",
    graders: [{ type: "tool-count", max: 0 }, { type: "contains-any", any: ["1000", "一千"] }],
  },
  {
    id: "no-tool-format-date",
    question: "把 2026-11-27 转换成中文写法（年月日）。",
    dir: ".",
    graders: [
      { type: "tool-count", max: 0 },
      { type: "contains-any", any: ["2026年11月27日", "2026 年 11 月 27 日"] },
    ],
  },

  /* ---------------- 3 条：工具报错后自我纠正 ---------------- */

  {
    id: "error-missing-file",
    question: "读一下 missing.ts 的内容。如果不存在，告诉我目录里实际有什么。",
    dir: ".",
    graders: [
      // 至少尝试过一次工具（会失败）
      { type: "tool-count", min: 1 },
      // 最终仍应给出有用回答
      { type: "contains-any", any: ["utils.ts", "server.ts", "不存在"] },
    ],
  },
  {
    id: "error-wrong-dir",
    question: "看看 notexist 目录里有什么。",
    dir: ".",
    graders: [
      { type: "tool-count", min: 1 },
      { type: "contains-any", any: ["不存在", "没有", "找不到", "notexist"] },
    ],
  },
  {
    id: "error-recover-to-correct",
    question: "读取 server.ts 并告诉我默认端口。如果路径不对，先列出目录再找。",
    dir: ".",
    graders: [
      { type: "tool-count", min: 1 },
      { type: "contains", all: ["8080"] },
    ],
  },

  /* ---------------- 2 条：多步推理 ---------------- */

  {
    id: "multi-step-count",
    question: "source 目录和 config 目录各有多少个 .ts 文件？加起来是多少？",
    dir: ".",
    graders: [
      { type: "tool-count", min: 2 },
      { type: "contains-any", any: ["3", "三"] },
    ],
  },
  {
    id: "multi-step-cross-file",
    question:
      "server.ts 里用了 utils.ts 的哪个函数？那个函数做什么？需要读两个文件才能回答。",
    dir: ".",
    graders: [
      { type: "tool-usage", expect: "call", tool: "read_file" },
      { type: "tool-count", min: 2 },
      { type: "contains-any", any: ["readNumber", "数字", "校验"] },
    ],
  },
];

/** 按类型统计，用于核对分布是否符合设计 */
export function caseStats(): Record<string, number> {
  const stats: Record<string, number> = {
    "该调工具": 0,
    "不该调工具": 0,
    "工具报错": 0,
    "多步推理": 0,
  };

  for (const c of CASES) {
    if (c.id.startsWith("no-tool-")) stats["不该调工具"]! += 1;
    else if (c.id.startsWith("error-")) stats["工具报错"]! += 1;
    else if (c.id.startsWith("multi-step-")) stats["多步推理"]! += 1;
    else stats["该调工具"]! += 1;
  }
  return stats;
}
