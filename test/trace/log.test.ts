/**
 * log.ts 的测试：追加、读取、崩溃恢复。
 *
 * 核心关注点不是「能存能取」，而是**坏了的时候怎么办**：
 * 进程被强杀留下的半行、并发写入导致的撕裂、脏数据。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../../src/trace/log.ts";
import type { SessionEvent } from "../../src/trace/events.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "agent-lib-log-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const start: SessionEvent = {
  t: "turn/start",
  turnId: "t1",
  ts: 1000,
  input: { role: "user", content: "hi" },
};

const end: SessionEvent = { t: "turn/end", turnId: "t1", ts: 2000, reason: "final" };

test("写入后能读回同样的顺序与内容", async () => {
  await withTempDir(async (dir) => {
    const log = new EventLog(join(dir, "trace.jsonl"));
    await log.append(start);
    await log.append(end);

    const { events, warnings } = await log.read();
    assert.deepEqual(events, [start, end]);
    assert.deepEqual(warnings, []);
  });
});

test("文件不存在时读取返回空列表而非报错", async () => {
  await withTempDir(async (dir) => {
    const log = new EventLog(join(dir, "nope.jsonl"));
    const { events, warnings } = await log.read();
    assert.deepEqual(events, []);
    assert.deepEqual(warnings, []);
  });
});

test("目录不存在时自动创建", async () => {
  await withTempDir(async (dir) => {
    const log = new EventLog(join(dir, "deep", "nested", "trace.jsonl"));
    await log.append(start);
    assert.equal((await log.read()).events.length, 1);
  });
});

test("并发 append 不撕裂行", async () => {
  await withTempDir(async (dir) => {
    const log = new EventLog(join(dir, "trace.jsonl"));
    // 50 条并发写入，若不串行化会交错写入导致 JSON 解析失败
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        log.append({ t: "step/start", turnId: "t1", step: i, ts: i }),
      ),
    );
    const { events, warnings } = await log.read();
    assert.equal(events.length, 50);
    assert.deepEqual(warnings, []);
    // 顺序必须是提交顺序
    assert.deepEqual(
      events.map((e) => (e.t === "step/start" ? e.step : -1)),
      Array.from({ length: 50 }, (_, i) => i),
    );
  });
});

test("中间行损坏时报错，不被静默跳过", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "trace.jsonl");
    await writeFile(
      path,
      JSON.stringify(start) + "\n" + "{ 这不是 JSON\n" + JSON.stringify(end) + "\n",
      "utf8",
    );
    const log = new EventLog(path);
    const { events, warnings } = await log.read();
    assert.equal(events.length, 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /第 2 行不是合法 JSON/);
  });
});

test("最后一行截断时按崩溃处理，保留前面的事件", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "trace.jsonl");
    // 模拟进程被强杀：最后一行只有一半
    await writeFile(path, JSON.stringify(start) + "\n" + '{"t":"turn/end","turnId":"t1","t', "utf8");

    const log = new EventLog(path);
    const { events, warnings } = await log.read();
    assert.equal(events.length, 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /崩溃截断/);
  });
});

test("缺少 t 字段的行被拒绝", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "trace.jsonl");
    await writeFile(path, '{"foo":1}\n', "utf8");
    const { events, warnings } = await new EventLog(path).read();
    assert.deepEqual(events, []);
    assert.match(warnings[0]!, /缺少可识别的 t 字段/);
  });
});

test("空行被忽略", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "trace.jsonl");
    await writeFile(path, "\n\n" + JSON.stringify(start) + "\n\n\n", "utf8");
    const { events, warnings } = await new EventLog(path).read();
    assert.equal(events.length, 1);
    assert.deepEqual(warnings, []);
  });
});

test("流式读取与全量读取结果一致", async () => {
  await withTempDir(async (dir) => {
    const log = new EventLog(join(dir, "trace.jsonl"));
    for (let i = 0; i < 20; i += 1) {
      await log.append({ t: "step/start", turnId: "t1", step: i, ts: i });
    }

    const collected: SessionEvent[] = [];
    const warnings = await log.readStreaming((e) => collected.push(e));

    const { events } = await log.read();
    assert.deepEqual(warnings, []);
    assert.deepEqual(collected, events);
  });
});

test("流式读取容忍尾部半行", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "trace.jsonl");
    await writeFile(path, JSON.stringify(start) + "\n" + '{"t":"turn/end"', "utf8");

    const collected: SessionEvent[] = [];
    const warnings = await new EventLog(path).readStreaming((e) => collected.push(e));
    assert.equal(collected.length, 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /崩溃截断/);
  });
});

test("truncate 清空后重新可写", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "trace.jsonl");
    const log = new EventLog(path);
    await log.append(start);
    await log.truncate();
    assert.deepEqual((await log.read()).events, []);

    await log.append(end);
    const raw = await readFile(path, "utf8");
    assert.equal(raw.trim().split("\n").length, 1);
  });
});

test("每条事件独占一行（JSONL 格式）", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "trace.jsonl");
    const log = new EventLog(path);
    await log.append(start);
    await log.append(end);

    const raw = await readFile(path, "utf8");
    const lines = raw.trimEnd().split("\n");
    assert.equal(lines.length, 2);
    for (const line of lines) JSON.parse(line); // 每行都能独立解析
  });
});
