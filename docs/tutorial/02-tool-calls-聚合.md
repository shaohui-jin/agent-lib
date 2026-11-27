# 02 · tool_calls 聚合

> 这是整套教程里最有价值的一篇。流式工具调用的聚合是全网红点最多的实现细节，也是「调用过 API」和「懂协议」的分水岭。

## 要解决什么问题

非流式响应里，工具调用是个普通对象：

```json
{"tool_calls": [{"id": "call_1", "function": {"name": "read_file", "arguments": "{\"path\":\"a.ts\"}"}}]}
```

拿到就是完整的。流式则完全不同——同一个调用被拆成很多碎片，逐块下发：

```
块1: {"index":0,"id":"call_1","function":{"name":"read_file","arguments":""}}
块2: {"index":0,"function":{"arguments":"{\"pa"}}
块3: {"index":0,"function":{"arguments":"th\":\"a.ts\"}"}}
```

你要把这些碎片拼回一个完整的调用。看起来像「字符串拼接」，实际有四个坑，每个都能让程序静默出错。

## 第一版怎么写（以及它为什么错）

直觉写法：

```ts
// 第一版：错的
let toolCall;
for await (const chunk of stream) {
  const tc = chunk.choices[0]?.delta?.tool_calls?.[0];
  if (tc) toolCall = tc;   // 每块覆盖
}
// toolCall 现在是什么？
```

跑一遍就会发现 `toolCall.function.arguments` 只有最后一块的内容 `th":"a.ts"}`，前面的 `{"pa` 丢了。

改成累加：

```ts
// 第二版：还是错的
let args = "";
for await (const chunk of stream) {
  const tc = chunk.choices[0]?.delta?.tool_calls?.[0];
  if (tc?.function?.arguments) args += tc.function.arguments;
}
```

参数对了。但如果模型一次要调**两个**工具（比如同时读两个文件），两个调用的碎片交错下发，这个写法会把它们的参数拼到一起。

而且 `id` 和 `name` 只在**第一个**块出现，后续块不带——如果你每块都赋值，第二次就被 `undefined` 冲掉了。

## 四条硬约束

### 约束一：`arguments` 是原始 JSON 字符串

必须字符串拼接，**绝不提前 parse**。

原因：`{"pa` 不是合法 JSON。任何试图「边收到边解析」的实现都会在中间块失败。

正确做法是全程当字符串，等全部拼完再 `JSON.parse`（解析推迟到工具执行前）：

```ts
entry.args += argDelta;    // 始终是字符串
```

这也解释了为什么 `ToolCall.arguments` 的类型是 `string` 而不是 `object`——那是协议的真实形态，不是我的偷懒。

### 约束二：`index` 按首次出现顺序分配

同一 index 的所有增量属于同一个调用。但上游**可能乱序下发**：index 1 的块先到，index 0 后到。

如果用数组按 index 索引：

```ts
calls[tc.index] = ...   // 输出顺序变成 0,1，与出现顺序无关
```

输出顺序会和「模型想调用的顺序」不一致。虽然多数场景下无影响，但日志里 `tool/call` 的顺序会与模型输出不符，破坏可复现性。

正确做法是额外维护一个顺序数组：

```ts
const #order: number[] = [];
...
if (!this.#calls.has(index)) this.#order.push(index);
```

还有一个兜底：上游**可能不给 `index`**。这时按出现顺序分配：

```ts
#fallbackIndex(): number {
  const i = this.#nextFallback;
  this.#nextFallback += 1;
  return i;
}
```

### 约束三：`id` / `name` 只在首块出现

后续增量不带这两个字段。如果每块都赋值：

```ts
entry.id = tc.id;        // 第二块 tc.id 是 undefined，把好值冲掉
```

正确做法是只在空的时候写入：

```ts
if (tc.id && !entry.id) entry.id = tc.id;
if (nameDelta && !entry.name) entry.name = nameDelta;
```

测试专门锁了这条：

```ts
test("tool_calls：id 只在首块出现，后续空值不覆盖", () => {
  aggregator.apply({ index: 0, id: "call_abc", function: { name: "t", arguments: "" } });
  aggregator.apply({ index: 0, function: { arguments: '{"a"' } });
  aggregator.apply({ index: 0, function: { arguments: ":1}" } });
  assert.equal(calls[0].id, "call_abc");   // 不能被冲掉
});
```

### 约束四：`usage` 必须在 `finish` 之前，之后不能再发任何东西

这条最容易漏，因为它不在 `delta` 里，而在**单独的块**中：

```
data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}
data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":20,"total_tokens":70}}
data: [DONE]
```

注意第二块：**`choices` 是空数组，只有 `usage`**。

如果你的实现是「见到 `finish_reason` 就 break」，就会漏掉 usage。

正确的做法有两条路：

**路 A**：不在 `finish_reason` 处 break，一直读到 `[DONE]` 或流结束。

**路 B**：缓冲 `finish` 与 `usage`，等 end-of-stream 标记后再统一 flush。

我选了路 A，因为更简单。但要注意——**判断「流正常结束」不能只看 `finish_reason`**：

```ts
// 如果既没收到 [DONE] 也没收到 finish_reason，说明连接被掐断了
if (!sawDone && finishReason === undefined) {
  throw new LlmError("流在未收到终止信号前中断", {
    code: "TRUNCATED_STREAM",
    retryable: true,      // 这种错误可安全重试
  });
}
```

没有这条检查，被截断的流会被当成「模型只想输出半句话」而静默接受。

## 实现

```ts
export class ToolCallAggregator {
  readonly #order: number[] = [];
  readonly #calls = new Map<number, { id: string; name: string; args: string }>();
  #nextFallback = 0;

  apply(tc: RawToolCallDelta): StreamChunk | undefined {
    const index = typeof tc.index === "number" ? tc.index : this.#fallbackIndex();

    let entry = this.#calls.get(index);
    if (!entry) {
      entry = { id: "", name: "", args: "" };
      this.#calls.set(index, entry);
      this.#order.push(index);          // 记下首次出现顺序
    }

    if (tc.id && !entry.id) entry.id = tc.id;
    const nameDelta = tc.function?.name;
    if (nameDelta && !entry.name) entry.name = nameDelta;

    const argDelta = tc.function?.arguments ?? "";
    entry.args += argDelta;             // 字符串拼接

    return { type: "tool-call-delta", index, ... };
  }

  finalize(): ToolCall[] {
    return this.#order.map((i) => { ... });   // 按出现顺序输出
  }
}
```

二十行，但每一行都对应一个具体的坑。

## 验证方式

关键测试是**回放录制的真实分片**：

```ts
test("tool_calls：arguments 按字符串拼接，不提前解析", async () => {
  const response = sseResponse([
    frame({ choices: [{ delta: { tool_calls: [
      { index: 0, id: "call_1", function: { name: "read_file", arguments: "" } }
    ] } }] }),
    frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] } }] }),
    frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] } }]),
    frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    "data: [DONE]\n\n",
  ]);
  // 拼出来的必须是合法 JSON
  assert.deepEqual(JSON.parse(calls[0].arguments), { path: "a.ts" });
});
```

还有一条更狠的——**两个调用的参数交错下发**：

```ts
// 块1 同时带 index 0 和 index 1 的部分参数
{ index: 0, arguments: '{"x":' }, { index: 1, arguments: '{"y":' }
// 块2 同时补完
{ index: 0, arguments: '1}' }, { index: 1, arguments: '"z"}' }
```

断言两个调用的参数各自正确、没有混在一起。这是「用数组按 index 索引」的写法最容易出错的地方。

另外两条针对边界：

```ts
test("usage 在末尾独立块出现时仍被捕获", ...)     // choices 为空的收尾块
test("未收到终止信号的截断流报错且可重试", ...)   // 静默接受半截流
```

最后一条的判断逻辑值得单独看：

```ts
if (!sawDone && finishReason === undefined) throw new LlmError(..., { retryable: true });
```

**只有「既没有 `[DONE]` 也没有 `finish_reason`」才判为截断。** 有些上游不发 `[DONE]`，只发 `finish_reason`——那是正常的，不能误判。

## 一个容易混淆的对比

`sse.ts` 里我也留了一条测试：

```ts
test("[DONE] 是厂商方言，解析器原样交出", () => {
  const events = parseAll(["data: [DONE]\n\n"]);
  assert.equal(events[0].data, "[DONE]");   // 原样，不特殊处理
});
```

而 `openai.ts` 里才识别它：

```ts
if (event.data.trim() === "[DONE]") { sawDone = true; break; }
```

**这个分层是刻意的**：SSE 解析器只懂协议，不懂厂商。`[DONE]` 是 OpenAI 的发明，不是 SSE 规范的一部分。将来接一个不发 `[DONE]` 的端点，不用改解析器。

## 还没解决什么

- **不支持并行工具调用的部分失败**。如果一个调用成功一个失败，模型看到的是一条成功一条错误，这没问题；但 `finalize` 不区分。
- **`type` 字段被忽略**。目前只支持 `function` 类型，其他类型（未来可能的 `code_interpreter`）会被当成 function 处理。
- **没有 `arguments` 大小上限**。模型幻觉出一个巨大的参数会撑爆内存。应该加一个累积上限并在超限时中止。
- **`index` 跳跃没有校验**。如果上游给 index 0 和 5（中间空缺），会得到两个调用——可能是 bug，但无法区分「正常」和「异常」。
- **没有处理 `delta.content` 与 `tool_calls` 同时出现**。理论上模型可以先说一句话再调工具，实现上两者都记录，但没有校验这个组合是否合法。
