import { createHash } from "node:crypto";

/** 计算字符串的 sha256，用于缓存键 */
export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** 把查询参数排序后拼接，保证同一组参数得到同一个键 */
export function stableKey(parts: Record<string, string | number>): string {
  const sorted = Object.keys(parts).sort();
  return sorted.map((k) => `${k}=${parts[k]}`).join("&");
}

/** 简易 LRU：容量超限时淘汰最久未使用的键 */
export class LruCache<V> {
  readonly #capacity: number;
  readonly #map = new Map<string, V>();

  constructor(capacity: number) {
    this.#capacity = capacity;
  }

  get(key: string): V | undefined {
    const value = this.#map.get(key);
    if (value === undefined) return undefined;
    // 重新插入以移到队尾（Map 保持插入顺序）
    this.#map.delete(key);
    this.#map.set(key, value);
    return value;
  }

  set(key: string, value: V): void {
    if (this.#map.has(key)) this.#map.delete(key);
    this.#map.set(key, value);
    if (this.#map.size > this.#capacity) {
      const oldest = this.#map.keys().next();
      if (!oldest.done) this.#map.delete(oldest.value);
    }
  }

  get size(): number {
    return this.#map.size;
  }

  clear(): void {
    this.#map.clear();
  }
}

/** 带类型校验的配置读取 */
export function readNumber(
  raw: string | undefined,
  fallback: number,
  options: { min?: number; max?: number; name: string },
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`${options.name}="${raw}" 不是数字`);
  }
  if (options.min !== undefined && n < options.min) {
    throw new Error(`${options.name}=${n} 小于下限 ${options.min}`);
  }
  if (options.max !== undefined && n > options.max) {
    throw new Error(`${options.name}=${n} 超过上限 ${options.max}`);
  }
  return n;
}

/** 批量分片 */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (size <= 0) throw new Error("size 必须为正数");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/** 带超时的 Promise */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message = `操作超时（${ms}ms）`,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
