/**
 * sse.ts 的边界测试。
 *
 * 这些用例对应真实的踩坑点，不是凑覆盖率：
 * - chunk 切在 JSON 中间、切在 CRLF 之间、切在多字节 UTF-8 中间
 * - `[DONE]` 是厂商方言，解析器不该认识它
 * - 正文里出现 `data:` 字样不该被当成字段
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SseParser, sseEvents } from "../../src/providers/sse.ts";

const enc = new TextEncoder();

/** 把所有 chunk 依次喂进去，返回事件列表 */
function parseAll(chunks: (string | Uint8Array)[]): ReturnType<SseParser["push"]> {
  const p = new SseParser();
  const out = [];
  for (const c of chunks) out.push(...p.push(c));
  out.push(...p.end());
  return out;
}

test("单个完整事件", () => {
  const events = parseAll(["data: hello\n\n"]);
  assert.deepEqual(events, [{ event: "message", data: "hello" }]);
});

test("多行 data 按 \\n 拼接", () => {
  const events = parseAll(["data: line1\ndata: line2\n\n"]);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.data, "line1\nline2");
});

test("data 值里的冒号不被截断", () => {
  const events = parseAll(['data: {"url":"https://a.b"}\n\n']);
  assert.equal(events[0]!.data, '{"url":"https://a.b"}');
});

test("只去掉冒号后的一个空格", () => {
  const events = parseAll(["data:   two spaces\n\n"]);
  assert.equal(events[0]!.data, "  two spaces");
});

test("没有冒号的 data 行视为空串", () => {
  const events = parseAll(["data\n\n"]);
  assert.equal(events[0]!.data, "");
});

test("JSON 被切在多个 chunk 中间仍能拼回", () => {
  const payload = '{"id":"chatcmpl-1","choices":[{"delta":{"content":"你好"}}]}';
  const frame = `data: ${payload}\n\n`;
  // 逐字符喂入，最极端的分片
  const events = parseAll(frame.split(""));
  assert.equal(events.length, 1);
  assert.equal(events[0]!.data, payload);
});

test("chunk 切在 CRLF 的 CR 与 LF 之间不产生假事件", () => {
  // 若把 CR 与 LF 当成两个行终止符，就会多出一个空行 -> 多条 data 为空的假事件
  const events = parseAll(["data: a\r", "\ndata: b\r", "\n\r\n"]);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.data, "a\nb");
});

test("CRLF 连续时按规范每行一个终止符", () => {
  const events = parseAll(["event: ping\r\ndata: 1\r\n\r\n"]);
  assert.deepEqual(events, [{ event: "ping", data: "1" }] satisfies typeof events);
});

test("UTF-8 多字节字符被切在字节中间不出现乱码", () => {
  const bytes = enc.encode("data: 中文测试\n\n");
  // 把字节流切成逐字节，制造大量半个字符
  const chunks = Array.from(bytes, (b) => new Uint8Array([b]));
  const events = parseAll(chunks);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.data, "中文测试");
  assert.doesNotMatch(events[0]!.data, /\uFFFD/);
});

test("开头 BOM 被忽略", () => {
  const events = parseAll([new Uint8Array([0xef, 0xbb, 0xbf]), "data: x\n\n"]);
  assert.equal(events[0]!.data, "x");
});

test("注释行与心跳被忽略", () => {
  const events = parseAll([": heartbeat\n\n", "data: real\n\n"]);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.data, "real");
});

test("event / id / retry 字段生效", () => {
  const events = parseAll(["id: 42\nretry: 3000\nevent: custom\ndata: v\n\n"]);
  assert.deepEqual(events, [{ event: "custom", data: "v", id: "42", retry: 3000 }]);
});

test("id 跨事件保留，event 不保留", () => {
  const events = parseAll(["id: 7\nevent: a\ndata: 1\n\n", "data: 2\n\n"]);
  assert.equal(events.length, 2);
  assert.equal(events[0]!.event, "a");
  assert.equal(events[0]!.id, "7");
  // 第二个事件没有 event 字段，应回到默认
  assert.equal(events[1]!.event, "message");
  // 但 id 按规范保留
  assert.equal(events[1]!.id, "7");
});

test("非数字 retry 被忽略", () => {
  const events = parseAll(["retry: abc\ndata: x\n\n"]);
  assert.equal(events[0]!.retry, undefined);
});

test("data 为空的空行不派发事件", () => {
  const events = parseAll(["\n\n\ndata: only\n\n"]);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.data, "only");
});

test("[DONE] 是厂商方言，解析器原样交出", () => {
  // 解析器不认识 [DONE]，由 provider 层判断。这样换个厂商不用改解析器。
  const events = parseAll(["data: [DONE]\n\n"]);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.data, "[DONE]");
});

test("未以空行结束的尾部事件按规范丢弃", () => {
  const events = parseAll(["data: complete\n\n", "data: dangling\n"]);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.data, "complete");
});

test("sseEvents 从 ReadableStream 产出事件", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode("data: a\n\n"));
      controller.enqueue(enc.encode("data: b\n\n"));
      controller.close();
    },
  });

  const got: string[] = [];
  for await (const ev of sseEvents(stream)) got.push(ev.data);
  assert.deepEqual(got, ["a", "b"]);
});

test("sseEvents 提前 break 会取消底层流", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode("data: a\n\n"));
      controller.enqueue(enc.encode("data: b\n\n"));
      // 不 close，模拟长连接
    },
    cancel() {
      cancelled = true;
    },
  });

  for await (const ev of sseEvents(stream)) {
    assert.equal(ev.data, "a");
    break;
  }
  assert.equal(cancelled, true, "提前退出必须释放连接");
});

test("真实 OpenAI 分片序列（含 tool_calls 增量）", () => {
  // 取自流式响应的典型形态：首块给 id/name，后续块只给 arguments 片段
  const frames = [
    'data: {"choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_abc","type":"function","function":{"name":"read_file","arguments":""}}]}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"pa"}}]}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.ts\\"}"}}]}}]}\n\n',
    "data: [DONE]\n\n",
  ];
  const events = parseAll(frames);
  assert.equal(events.length, 4);
  assert.equal(events[3]!.data, "[DONE]");

  const args = events
    .slice(0, 3)
    .map((e) => JSON.parse(e.data).choices[0].delta.tool_calls?.[0]?.function?.arguments ?? "")
    .join("");
  // 聚合后应还原成合法 JSON —— 这正是 P4 要实现的逻辑，这里先验证解析没吃掉东西
  assert.deepEqual(JSON.parse(args), { path: "a.ts" });
});
