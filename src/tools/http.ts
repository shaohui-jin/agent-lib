/**
 * fetch_url 工具：抓取网页并转成模型可读的纯文本。
 *
 * 三个必须做的约束，否则这个工具会毁掉上下文：
 *
 * 1. **体积上限**。一页现代网页动辄 2MB HTML，直接塞进上下文会瞬间超限。
 * 2. **HTML 转纯文本**。模型读 HTML 标签是纯浪费 token。
 * 3. **超时**。没有超时，一次慢响应会卡死整个循环（虽然有工具级超时兜底，
 *    但网络层自己的超时能给出更明确的原因）。
 */

import type { ToolDefinition } from "../core/registry.ts";
import { assertValid } from "../core/schema.ts";

export interface FetchUrlOptions {
  /** 最多返回多少字符，默认 8000 */
  maxChars?: number;
  /** 网络超时毫秒，默认 15s */
  timeoutMs?: number;
  /** 最多下载多少字节，默认 2MB。超过则中止下载而非读完再截断 */
  maxBytes?: number;
  /** 允许的协议，默认仅 http/https */
  allowedProtocols?: readonly string[];
  /** 自定义 User-Agent */
  userAgent?: string;
}

const DEFAULTS: Required<Omit<FetchUrlOptions, "allowedProtocols">> & {
  allowedProtocols: readonly string[];
} = {
  maxChars: 8000,
  timeoutMs: 15_000,
  maxBytes: 2 * 1024 * 1024,
  allowedProtocols: ["http:", "https:"],
  userAgent: "agent-lib/0.0.0 (fetch_url tool)",
};

export function createFetchUrlTool(options: FetchUrlOptions = {}): ToolDefinition<{
  url: string;
}> {
  const opts = { ...DEFAULTS, ...options };

  const schema = {
    type: "object",
    properties: {
      url: { type: "string", description: "要抓取的 http(s) URL" },
    },
    required: ["url"],
    additionalProperties: false,
  } as const;

  return {
    name: "fetch_url",
    description:
      "抓取一个网页并以纯文本返回其正文。会自动去掉 HTML 标签与脚本样式。适合读取文档、文章、API 文档。",
    parameters: schema,
    parse: (raw: unknown) => {
      assertValid(raw, schema);
      return { url: (raw as { url: string }).url };
    },
    timeoutMs: opts.timeoutMs + 2000, // 比网络超时略长，让网络层先报错
    execute: async ({ url }) => {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error(`"${url}" 不是合法 URL`);
      }
      if (!opts.allowedProtocols.includes(parsed.protocol)) {
        throw new Error(`不支持的协议 ${parsed.protocol}，只允许 http/https`);
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opts.timeoutMs);

      try {
        const response = await fetch(url, {
          signal: controller.signal,
          headers: {
            "user-agent": opts.userAgent,
            accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.8",
          },
          redirect: "follow",
        });

        if (!response.ok) {
          throw new Error(`HTTP ${response.status} ${response.statusText}`);
        }

        const contentType = response.headers.get("content-type") ?? "";
        const body = await readLimited(response, opts.maxBytes);

        // JSON 原样返回（格式化后），它本身已是可读结构
        if (contentType.includes("application/json")) {
          try {
            return truncate(JSON.stringify(JSON.parse(body), null, 2), opts.maxChars);
          } catch {
            return truncate(body, opts.maxChars);
          }
        }

        // HTML 转纯文本
        if (contentType.includes("html")) {
          return truncate(htmlToText(body), opts.maxChars);
        }

        return truncate(body, opts.maxChars);
      } catch (err) {
        if (controller.signal.aborted) {
          throw new Error(`请求超时（${opts.timeoutMs}ms）`);
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * 限量读取响应体。
 *
 * 边读边计数，超限立即停止——不能等读完再截断，因为一个无限大的响应
 * 会先把内存吃光。同时检查 content-length 提前拒绝。
 */
async function readLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) {
    throw new Error(`响应体 ${declared} 字节，超过上限 ${maxBytes} 字节`);
  }

  const reader = response.body?.getReader();
  if (!reader) return "";

  const decoder = new TextDecoder("utf-8");
  let total = 0;
  let text = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      text += decoder.decode(value, { stream: true });
      text += "\n…（响应超过上限，已截断）";
      return text;
    }
    text += decoder.decode(value, { stream: true });
  }

  return text + decoder.decode();
}

/** HTML 转纯文本。不追求完美，只保证「模型能读」 */
export function htmlToText(html: string): string {
  let text = html;

  // 整块丢弃：脚本、样式、注释、嵌入内容
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  text = text.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ");
  text = text.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ");
  text = text.replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, " ");
  text = text.replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, " ");
  text = text.replace(/<!--[\s\S]*?-->/g, " ");

  // 块级元素前后补换行，避免文字粘连
  text = text.replace(/<\/(p|div|section|article|h[1-6]|li|tr|br)\s*>/gi, "\n");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<li\b[^>]*>/gi, "- ");

  // 其余标签去掉
  text = text.replace(/<[^>]+>/g, " ");

  // 实体
  text = decodeEntities(text);

  // 压缩空白：连续空行变一行，行内多空格变一个
  text = text.replace(/[ \t\u00a0]+/g, " ");
  text = text.replace(/ *\n */g, "\n");
  text = text.replace(/\n{3,}/g, "\n\n");

  return text.trim();
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith("#")) {
      const code = entity[1]?.toLowerCase() === "x"
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…（内容被截断，原始长度 ${text.length} 字符）`;
}
