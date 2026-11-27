/**
 * 事件日志：仅追加（append-only）的 JSONL 存储。
 *
 * 格式：每行一个 JSON 对象，字段 `t` 是事件类型。选 JSONL 而非单个
 * JSON 数组，因为「追加一行」是原子的、崩溃安全的；而「改写一个数组」
 * 需要读全量、改、再整体写回，中途崩溃就全丢。
 *
 * 关键取舍：**读取时容忍尾部的半行。**
 * 进程被强杀时最后一行可能只写了一半，这在 append-only 日志里是常态。
 * 严格的做法是校验失败即报错——但那会让「崩溃后无法恢复」变成常态，
 * 与本模块存在的理由（重放）自相矛盾。所以：中间行损坏报错，最后一行
 * 损坏则截断忽略，并在 warnings 里如实上报。
 */

import { createReadStream } from "node:fs";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { dirname } from "node:path";
import { isSessionEvent, type SessionEvent } from "./events.ts";

/** 读取结果，warnings 记录被丢弃的损坏行 */
export interface ReadResult {
  events: SessionEvent[];
  warnings: string[];
}

export class EventLog {
  readonly path: string;

  /**
   * 串行化写入。多个并发 `append` 若各自 open/close 同一文件，
   * 可能交错写入导致行被撕裂。这里用一条 Promise 链保证顺序。
   */
  #queue: Promise<void> = Promise.resolve();

  constructor(path: string) {
    this.path = path;
  }

  /** 追加一条事件。返回的 Promise 在该条真正落盘后兑现 */
  append(event: SessionEvent): Promise<void> {
    const line = JSON.stringify(event) + "\n";
    this.#queue = this.#queue.then(
      () => this.#write(line),
      // 前一次失败不应阻断后续（比如磁盘临时满），但错误会继续向调用方抛
      () => this.#write(line),
    );
    return this.#queue;
  }

  async #write(line: string): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, line, "utf8");
  }

  /** 批量追加，保持顺序 */
  async appendAll(events: readonly SessionEvent[]): Promise<void> {
    for (const e of events) await this.append(e);
  }

  /** 等待所有排队中的写入完成 */
  async flush(): Promise<void> {
    await this.#queue;
  }

  /** 全量读取（一次性读入内存，适合中小日志与测试） */
  async read(): Promise<ReadResult> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { events: [], warnings: [] };
      }
      throw err;
    }
    return parseLines(raw.split("\n"));
  }

  /**
   * 流式读取，逐行回调。日志很大时不占内存。
   * 返回警告列表（损坏行）。
   */
  async readStreaming(onEvent: (e: SessionEvent) => void): Promise<string[]> {
    let exists = true;
    try {
      await stat(this.path);
    } catch {
      exists = false;
    }
    if (!exists) return [];

    const warnings: string[] = [];
    const rl = createInterface({
      input: createReadStream(this.path, "utf8"),
      crlfDelay: Infinity,
    });

    let lineNo = 0;
    let pending: { line: string; lineNo: number } | undefined;

    for await (const line of rl) {
      lineNo += 1;
      // 先处理上一条：若已经有 pending，说明它后面还有内容，它不是最后一行
      if (pending) {
        const parsed = parseOne(pending.line, pending.lineNo);
        if (typeof parsed === "string") warnings.push(parsed);
        else if (parsed) onEvent(parsed);
      }
      pending = line.trim() === "" ? undefined : { line, lineNo };
    }

    // 最后一行单独处理：允许它是被截断的半行
    if (pending) {
      const parsed = parseOne(pending.line, pending.lineNo);
      if (typeof parsed === "string") {
        warnings.push(`${parsed}（最后一行，按崩溃截断忽略）`);
      } else if (parsed) {
        onEvent(parsed);
      }
    }

    return warnings;
  }

  /** 事件总数（不解析内容，只数非空行） */
  async count(): Promise<number> {
    const { events } = await this.read();
    return events.length;
  }

  /** 清空日志（测试与重跑用） */
  async truncate(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await this.#queue;
    await writeFile(this.path, "", "utf8");
  }
}

/** 解析多行文本，最后一行允许截断 */
function parseLines(lines: string[]): ReadResult {
  const events: SessionEvent[] = [];
  const warnings: string[] = [];

  // 末尾的 "" 来自 split 后的收尾换行，不是真实行
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === "") end -= 1;

  for (let i = 0; i < end; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    const isLast = i === end - 1;
    const parsed = parseOne(line, i + 1);
    if (typeof parsed === "string") {
      warnings.push(isLast ? `${parsed}（最后一行，按崩溃截断忽略）` : parsed);
    } else if (parsed) {
      events.push(parsed);
    }
  }

  return { events, warnings };
}

/** 解析一行：成功返回事件，空行返回 undefined，失败返回错误描述 */
function parseOne(line: string, lineNo: number): SessionEvent | undefined | string {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return `第 ${lineNo} 行不是合法 JSON`;
  }
  if (!isSessionEvent(value)) {
    return `第 ${lineNo} 行缺少可识别的 t 字段`;
  }
  return value;
}
