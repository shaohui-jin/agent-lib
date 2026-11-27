/**
 * 手写 SSE（Server-Sent Events）增量解析器。
 *
 * 为什么不用现成库：流式接口的所有坑都集中在「边界」上——
 * chunk 恰好切在多字节字符中间、切在 CR 与 LF 之间、切在 JSON 中间。
 * 库把这些藏起来，出了问题只能猜；写一遍才知道每一处在防什么。
 *
 * 本模块**只做 SSE 协议**，不认识任何厂商方言。`[DONE]` 是 OpenAI 的
 * 终止符而非 SSE 规范的一部分，由 provider 层判断（见 openai.ts）。
 *
 * 规范：https://html.spec.whatwg.org/multipage/server-sent-events.html
 *
 * 一个刻意的偏离：规范要求「EOF 时未以空行结束的事件直接丢弃」，
 * 本实现严格遵守。若将来遇到不发末尾空行的上游，在这里加
 * flushOnEnd 开关，而不是静默改变既有行为。
 */

/** 一条已完成的 SSE 事件 */
export interface SseEvent {
  /** 事件类型，缺省为 "message" */
  event: string;
  /** 多行 data 已按 \n 拼接，末尾不带换行 */
  data: string;
  /** 上游下发的事件 ID，会跨事件保留（规范行为） */
  id?: string;
  /** 重连间隔毫秒数，会跨事件保留 */
  retry?: number;
}

const DEFAULT_EVENT = "message";

const LF = 0x0a;
const CR = 0x0d;
const BOM = 0xfeff;

export class SseParser {
  /**
   * 有状态解码器：`stream: true` 会把不成形的 UTF-8 字节留在内部，
   * 等下一个 chunk 补齐。用无状态的 decode 会让中文字符在 chunk
   * 边界处变成 U+FFFD，而这种 bug 只在特定分片下偶现。
   */
  readonly #decoder = new TextDecoder("utf-8");

  /** 未凑成完整一行（还没有行终止符）的残余 */
  #buf = "";

  /** 上一 chunk 以 CR 结尾，需判断本 chunk 首字符是否为 LF */
  #pendingCR = false;

  /** 当前事件累积的 data 行 */
  #dataLines: string[] = [];

  /** 当前事件类型 */
  #event = DEFAULT_EVENT;

  /** 跨事件保留 */
  #id: string | undefined;
  #retry: number | undefined;

  #started = false;

  /**
   * 喂入一个 chunk，返回本次凑齐的所有事件。
   * 大多数调用会返回空数组——事件只在空行处生成。
   */
  push(chunk: Uint8Array | string): SseEvent[] {
    const text =
      typeof chunk === "string" ? chunk : this.#decoder.decode(chunk, { stream: true });
    return this.#feed(text);
  }

  /**
   * 流结束。按规范，未以空行结束的事件被丢弃。
   * 这里仍要 flush 解码器，否则末尾的半个字符会静默丢失。
   */
  end(): SseEvent[] {
    const tail = this.#decoder.decode();
    const out = tail ? this.#feed(tail) : [];
    // #buf 里若还有内容，说明它没有行终止符，按规范丢弃
    this.#buf = "";
    return out;
  }

  #feed(text: string): SseEvent[] {
    if (!this.#started) {
      this.#started = true;
      // UTF-8 BOM 只在流最开头有意义
      if (text.charCodeAt(0) === BOM) text = text.slice(1);
    }

    /*
     * 上一个 chunk 以 CR 收尾时，那已经是一个完整的行终止符（CR 单独即合法）。
     * 若本 chunk 以 LF 开头，它只是同一个 CRLF 的后半，必须吞掉，
     * 否则会多算出一个空行、凭空产生一条 data 为空的假事件。
     */
    if (this.#pendingCR) {
      this.#pendingCR = false;
      if (text.startsWith("\n")) text = text.slice(1);
    }

    const src = this.#buf + text;
    this.#buf = "";

    const out: SseEvent[] = [];
    let start = 0;
    let i = 0;

    while (i < src.length) {
      const c = src.charCodeAt(i);

      if (c === LF) {
        this.#emitLine(src.slice(start, i), out);
        i += 1;
        start = i;
        continue;
      }

      if (c === CR) {
        this.#emitLine(src.slice(start, i), out);
        if (i + 1 < src.length) {
          // 同一 chunk 内，CRLF 算一个终止符
          i += src.charCodeAt(i + 1) === LF ? 2 : 1;
        } else {
          // 悬在 chunk 末尾的 CR：行已切出，下一个 chunk 的首个 LF 需吞掉
          this.#pendingCR = true;
          i += 1;
        }
        start = i;
        continue;
      }

      i += 1;
    }

    this.#buf = src.slice(start);
    return out;
  }

  #emitLine(line: string, out: SseEvent[]): void {
    // 空行 = 派发事件
    if (line === "") {
      if (this.#dataLines.length === 0) {
        // 规范：data buffer 为空时直接返回，不派发
        this.#event = DEFAULT_EVENT;
        return;
      }
      const ev: SseEvent = { event: this.#event, data: this.#dataLines.join("\n") };
      if (this.#id !== undefined) ev.id = this.#id;
      if (this.#retry !== undefined) ev.retry = this.#retry;

      this.#dataLines = [];
      this.#event = DEFAULT_EVENT;
      out.push(ev);
      return;
    }

    // 以冒号开头是注释，常用于心跳保活
    if (line.charCodeAt(0) === 0x3a) return;

    const colon = line.indexOf(":");
    let field: string;
    let value: string;

    if (colon === -1) {
      // 没有冒号时整行是字段名，值为空串
      field = line;
      value = "";
    } else {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      // 规范：冒号后紧跟单个空格时去掉它（只去一个）
      if (value.charCodeAt(0) === 0x20) value = value.slice(1);
    }

    switch (field) {
      case "data":
        this.#dataLines.push(value);
        break;
      case "event":
        this.#event = value === "" ? DEFAULT_EVENT : value;
        break;
      case "id":
        // 规范：含 NUL 的 id 必须忽略
        if (!value.includes("\0")) this.#id = value;
        break;
      case "retry": {
        // 规范：只接受纯数字
        if (/^\d+$/.test(value)) this.#retry = Number(value);
        break;
      }
      default:
        // 未知字段按规范忽略，不报错（便于上游扩展）
        break;
    }
  }
}

/** 把字节流解析成事件流的便捷封装 */
export async function* sseEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseEvent, void, undefined> {
  const parser = new SseParser();
  const reader = body.getReader();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) for (const ev of parser.push(value)) yield ev;
    }
    for (const ev of parser.end()) yield ev;
  } finally {
    // 提前 break 退出时也要释放底层连接
    await reader.cancel().catch(() => {});
  }
}
