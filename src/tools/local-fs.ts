/**
 * FsProvider 的两个实现：
 *
 * - `LocalFs`：真实文件系统，带可选的根目录限制与体积上限
 * - `ReadOnlyFs`：包在任意 provider 外的只读装饰器
 *
 * 共同的安全原则：**路径必须解析成绝对真实路径后再比对根目录**。
 * 只做字符串前缀比较会被 `../` 与符号链接绕过。
 */

import { readFile, readdir, stat, realpath } from "node:fs/promises";
import { join, resolve, dirname, relative } from "node:path";
import {
  FileTooLargeError,
  PathNotAllowedError,
  type DirEntry,
  type FsProvider,
  type SearchMatch,
} from "./fs-seam.ts";

export interface LocalFsOptions {
  /** 允许访问的根目录。不传表示不限制（仅本地开发） */
  roots?: readonly string[];
  /** 单文件读取上限，默认 1MB */
  maxFileSize?: number;
  /** 搜索结果上限，默认 200 */
  maxMatches?: number;
  /** 搜索时单行最多保留多少字符，默认 300 */
  maxLineLength?: number;
  /** 跳过这些目录名（默认常见噪音目录） */
  ignoreDirs?: readonly string[];
}

const DEFAULT_IGNORE_DIRS = ["node_modules", ".git", "dist", "build", ".next", "coverage"];

export class LocalFs implements FsProvider {
  readonly #roots: readonly string[] | undefined;
  readonly #maxFileSize: number;
  readonly #maxMatches: number;
  readonly #maxLineLength: number;
  readonly #ignoreDirs: ReadonlySet<string>;

  constructor(options: LocalFsOptions = {}) {
    this.#roots = options.roots ? options.roots.map((r) => resolve(r)) : undefined;
    this.#maxFileSize = options.maxFileSize ?? 1024 * 1024;
    this.#maxMatches = options.maxMatches ?? 200;
    this.#maxLineLength = options.maxLineLength ?? 300;
    this.#ignoreDirs = new Set(options.ignoreDirs ?? DEFAULT_IGNORE_DIRS);
  }

  /** 解析并校验路径，返回绝对真实路径 */
  async #resolve(path: string): Promise<string> {
    const abs = resolve(path);

    // 用 realpath 解掉符号链接与 ../ —— 只比较字符串会被绕过
    let real: string;
    try {
      real = await realpath(abs);
    } catch {
      // 文件不存在时无法 realpath，退化为对父目录做校验
      const parent = dirname(abs);
      try {
        real = join(await realpath(parent), abs.slice(parent.length));
      } catch {
        real = abs;
      }
    }

    if (this.#roots && !this.#roots.some((root) => isInside(real, root))) {
      throw new PathNotAllowedError(path);
    }
    return real;
  }

  async read(path: string): Promise<string> {
    const real = await this.#resolve(path);
    const info = await stat(real);

    if (!info.isFile()) throw new Error(`${path} 不是文件`);
    if (info.size > this.#maxFileSize) {
      throw new FileTooLargeError(path, info.size, this.#maxFileSize);
    }

    return readFile(real, "utf8");
  }

  async list(path: string): Promise<DirEntry[]> {
    const real = await this.#resolve(path);
    const items = await readdir(real, { withFileTypes: true });

    const out: DirEntry[] = [];
    for (const item of items) {
      const kind = item.isDirectory() ? "dir" : "file";
      const entry: DirEntry = {
        name: item.name,
        path: join(path, item.name),
        kind,
      };
      if (kind === "file") {
        try {
          entry.size = (await stat(join(real, item.name))).size;
        } catch {
          // 读不到大小不影响列出
        }
      }
      out.push(entry);
    }

    // 目录在前，同类按名字排序——让模型看到稳定的顺序
    out.sort((a, b) =>
      a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1,
    );
    return out;
  }

  async search(pattern: string, path: string): Promise<SearchMatch[]> {
    const re = new RegExp(pattern);
    const real = await this.#resolve(path);
    const info = await stat(real);

    const matches: SearchMatch[] = [];
    if (info.isFile()) {
      await this.#searchFile(real, path, re, matches);
      return matches;
    }

    await this.#walk(real, path, re, matches);
    return matches;
  }

  async #walk(
    dir: string,
    displayPath: string,
    re: RegExp,
    matches: SearchMatch[],
  ): Promise<void> {
    if (matches.length >= this.#maxMatches) return;

    let items;
    try {
      items = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // 权限不足等，跳过
    }

    for (const item of items) {
      if (matches.length >= this.#maxMatches) return;
      if (item.isDirectory()) {
        if (this.#ignoreDirs.has(item.name)) continue;
        await this.#walk(
          join(dir, item.name),
          join(displayPath, item.name),
          re,
          matches,
        );
      } else if (item.isFile()) {
        await this.#searchFile(join(dir, item.name), join(displayPath, item.name), re, matches);
      }
    }
  }

  async #searchFile(
    real: string,
    displayPath: string,
    re: RegExp,
    matches: SearchMatch[],
  ): Promise<void> {
    let content: string;
    try {
      const info = await stat(real);
      // 搜索时跳过超大文件，但不报错——搜索是「找线索」，不该因个别大文件失败
      if (info.size > this.#maxFileSize) return;
      content = await readFile(real, "utf8");
    } catch {
      return;
    }

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (matches.length >= this.#maxMatches) return;
      const line = lines[i]!;
      if (!re.test(line)) continue;
      matches.push({
        path: displayPath,
        line: i + 1,
        text: line.length <= this.#maxLineLength ? line : `${line.slice(0, this.#maxLineLength)}…`,
      });
    }
  }

  async exists(path: string): Promise<boolean> {
    // 必须先校验路径（越界即视为不存在），再确认文件真的在。
    // 只做前者会让任意合法路径都返回 true。
    try {
      const real = await this.#resolve(path);
      await stat(real);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * 只读装饰器：包装任意 provider，禁止写操作。
 *
 * 当前 FsProvider 接口本身没有写方法，所以这个类主要起两个作用：
 * 1. 给上层一个明确的意图标记（这份工具集是只读的）
 * 2. 未来加写方法时，在这里统一拦截，而不是逐个工具改
 */
export class ReadOnlyFs implements FsProvider {
  readonly #inner: FsProvider;

  constructor(inner: FsProvider) {
    this.#inner = inner;
  }

  read(path: string): Promise<string> {
    return this.#inner.read(path);
  }

  list(path: string): Promise<DirEntry[]> {
    return this.#inner.list(path);
  }

  search(pattern: string, path: string): Promise<SearchMatch[]> {
    return this.#inner.search(pattern, path);
  }

  exists(path: string): Promise<boolean> {
    return this.#inner.exists(path);
  }
}

/**
 * p 是否在 root 之内（含 root 本身）。
 *
 * 两边都应是绝对真实路径。这里同时接受 `/` 与 `\` 作为分隔符，
 * 因为调用方可能已经做过 slash 归一化（见 pipeline.allowPaths），
 * 而 Windows 的 `path.sep` 是 `\`。只用 sep 会让归一化后的路径判错。
 */
export function isInside(p: string, root: string): boolean {
  const norm = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");
  const np = norm(p);
  const nr = norm(root);
  if (np === nr) return true;
  return np.startsWith(`${nr}/`);
}

/** 相对路径显示，用于日志与错误消息 */
export function displayPath(p: string, base: string): string {
  const rel = relative(base, p);
  return rel === "" ? "." : rel;
}
