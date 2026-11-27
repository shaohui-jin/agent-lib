/**
 * 极简 `.env` 加载器。
 *
 * 为什么手写而不是引 dotenv：它只有三十来行，而「配置从哪来」
 * 恰恰是容易出隐性 bug 的地方（引号、注释、BOM、CRLF），
 * 自己写能测清每一种情况，也不用为一个解析器引入依赖。
 *
 * 支持的语法（够用即止，刻意不实现多行值与变量插值）：
 *
 *   KEY=value
 *   KEY="带 空格 的值"
 *   KEY='单引号里的 $ 不展开'
 *   export KEY=value
 *   # 整行注释
 *   KEY=value  # 行尾注释（值未加引号时去掉）
 *
 * 不做的：多行值、${VAR} 插值、\n 转义。需要这些就该用正经配置方案，
 * 而不是把 .env 当日志文件写。
 */

import { readFileSync } from "node:fs";

export interface LoadEnvFileResult {
  /** 解析出的键值 */
  values: Record<string, string>;
  /** 跳过的行与原因，便于排查「为什么我的变量没生效」 */
  warnings: string[];
  /** 文件不存在时为 false（不算错误） */
  found: boolean;
}

/**
 * 解析 .env 文本。纯函数，便于测试。
 */
export function parseEnvFile(text: string): { values: Record<string, string>; warnings: string[] } {
  const values: Record<string, string> = {};
  const warnings: string[] = [];

  // Windows 记事本保存的文件可能带 BOM
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const raw = lines[i]!;
    const trimmed = raw.trim();

    if (trimmed === "" || trimmed.startsWith("#")) continue;

    // 允许 `export KEY=value`（shell 风格）
    const withoutExport = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length).trim()
      : trimmed;

    const eq = withoutExport.indexOf("=");
    if (eq === -1) {
      warnings.push(`第 ${lineNo} 行缺少 "="，已跳过：${truncate(raw)}`);
      continue;
    }

    const key = withoutExport.slice(0, eq).trim();
    if (key === "") {
      warnings.push(`第 ${lineNo} 行变量名为空，已跳过`);
      continue;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      warnings.push(`第 ${lineNo} 行变量名 "${key}" 含非法字符，已跳过`);
      continue;
    }

    let value = withoutExport.slice(eq + 1).trim();
    value = stripQuotesAndComment(value);
    values[key] = value;
  }

  return { values, warnings };
}

/**
 * 去掉值与可能的行尾注释。
 *
 * 引号内的 `#` 不是注释——否则 `KEY="a#b"` 会被截成 `a`。
 */
function stripQuotesAndComment(value: string): string {
  const first = value[0];

  if (first === '"' || first === "'") {
    const end = value.indexOf(first, 1);
    if (end !== -1) {
      // 引号内的内容原样保留，引号后无论有什么都丢掉
      return value.slice(1, end);
    }
    // 引号没闭合：按原文返回，不猜测意图
    return value.slice(1);
  }

  // 未加引号：` #` 之后视为注释（要求 # 前面是空白，避免误伤 URL 里的 #）
  const commentIdx = value.search(/\s#/);
  if (commentIdx !== -1) value = value.slice(0, commentIdx);

  return value.trim();
}

/** 从磁盘读并解析。文件不存在返回 found: false，不抛错 */
export function loadEnvFile(path: string): LoadEnvFileResult {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { values: {}, warnings: [], found: false };
    throw err;
  }

  const { values, warnings } = parseEnvFile(text);
  return { values, warnings, found: true };
}

/**
 * 把 .env 的值合入目标环境。
 *
 * **已有的环境变量优先**：命令行里 `AGENT_MODEL=x node ...` 应该能覆盖
 * .env 文件，这是所有配置系统的通行约定，也便于临时调试。
 * 返回被文件提供的新键，便于打印「配置来自哪里」。
 */
export function applyEnvFile(
  values: Record<string, string>,
  target: Record<string, string | undefined> = process.env,
): { applied: string[]; skipped: string[] } {
  const applied: string[] = [];
  const skipped: string[] = [];

  for (const [key, value] of Object.entries(values)) {
    const existing = target[key];
    if (existing !== undefined && existing !== "") {
      skipped.push(key);
      continue;
    }
    target[key] = value;
    applied.push(key);
  }

  return { applied, skipped };
}

function truncate(text: string, max = 60): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}
