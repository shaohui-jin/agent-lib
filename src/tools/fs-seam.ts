/**
 * 文件系统能力 seam（Service Provider Interface）。
 *
 * 为什么抽这一层：工具的代码应该只依赖「一个能读文件的抽象」，
 * 而不是 `node:fs`。这样同一套工具能跑在本地、只读沙箱、未来的远程
 * 后端上，而不用改工具本身。
 *
 * 只抽 fs 一个，不抽 shell / network / session——抽全套就是重做 DSH，
 * 与本项目「零依赖可读」的定位自相矛盾。
 */

/** 目录项 */
export interface DirEntry {
  name: string;
  /** 相对路径（相对于查询的起点） */
  path: string;
  kind: "file" | "dir";
  /** 字节数，目录为 undefined */
  size?: number;
}

/** 搜索命中 */
export interface SearchMatch {
  path: string;
  /** 行号，从 1 开始 */
  line: number;
  /** 该行内容（已截断） */
  text: string;
}

export interface FsProvider {
  /** 读全文。超过 sizeLimit 时应抛错而不是截断——静默截断会误导模型 */
  read(path: string): Promise<string>;
  /** 列出目录项，不递归 */
  list(path: string): Promise<DirEntry[]>;
  /** 按正则搜索文件内容 */
  search(pattern: string, path: string): Promise<SearchMatch[]>;
  /** 文件是否存在 */
  exists(path: string): Promise<boolean>;
}

/** 超过体积上限时的错误。带上实际大小便于模型判断 */
export class FileTooLargeError extends Error {
  readonly path: string;
  readonly size: number;
  readonly limit: number;

  constructor(path: string, size: number, limit: number) {
    super(`文件 ${path} 有 ${size} 字节，超过上限 ${limit} 字节`);
    this.name = "FileTooLargeError";
    this.path = path;
    this.size = size;
    this.limit = limit;
  }
}

/** 路径越界的错误 */
export class PathNotAllowedError extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`路径 "${path}" 不在允许范围内`);
    this.name = "PathNotAllowedError";
    this.path = path;
  }
}
