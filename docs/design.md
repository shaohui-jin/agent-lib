# Agent 内核库 · 设计方案

> 一句话：用纯 TypeScript（零运行时依赖）从零实现一个 Agent 内核，并以它为教材，写出一份「从无到有、为什么这么做」的设计实现文档。

---

## 一、目标

按重要性排序，三条：

1. **学习核心机制**：亲手实现协议层细节，获得「评估别人框架」的判断力。检验标准是——做完之后看 LangChain / DeepSeek Harness / Dify 的源码，问题能从「它怎么用」变成「它为什么这样取舍、哪里偷懒」。
2. **学习怎么设计**：每个决策都能回答「为什么不那样做」，包括主动放弃的选项。
3. **产出设计实现教程**：记录从无到有的全过程。这是长期产出，不是收尾工作。

**衡量标准不是 star 数或别人是否采用**，而是三件事：

- 能不能不看资料讲清 `tool_calls` 增量聚合的所有坑
- 能不能拿出可复现的评测数字
- 教程里每个「为什么」都有对应的失败案例支撑

---

## 二、边界

**做库，不做平台。** 判断标准：别人 `import` 三行代码就能嵌进自己的服务；你自己一条命令跑出评测通过率。

### 第一版不做

可视化编排 UI、插件市场、多租户鉴权、K8s 部署清单、cordis 式插件容器、多运行时入口（web / sdk / acp / headless）、subagent 与 Agent Teams。

### 与 DeepSeek Harness 的关系

DSH 的设计前提是「不存在需要打补丁的特权内核」——连 agent loop 本身都是可替换插件。它为「几百个第三方插件互不冲突」付出了抽象成本。

本项目为「三行代码嵌进去」牺牲可扩展性。**不追平 DSH**，只借鉴三处高杠杆设计：

| 借鉴点 | DSH 的做法 | 本项目的最小版本 |
| --- | --- | --- |
| 事件日志即事实源 | 仅追加 `SessionEvent`，`deriveMessages()` 投影出模型历史 | 同样的不变量，日志落 JSONL |
| 工具三段式流水线 | `tools/pre-execute → tools/execute → tools/post-execute` | 两个钩子：`preExecute` / `postExecute` |
| 能力 seam | 全套（fs / shell / subagent …）可替换 | 只抽 `fs` 一个 |

一个明确差异：DSH 只有 telemetry，**eval 是外部的事**。本项目自带可复现评测基线，这是唯一真正的差异点，也是项目的立论点。

---

## 三、技术选型

- **零依赖**：运行时 `dependencies: {}`；开发依赖仅 `typescript`（出 ESM 与 `.d.ts`）与 `husky`（提交钩子）。单包结构，不用 pnpm workspace。
- **开发期直接跑**：Node 24 类型剥离默认开启，`node src/x.ts` 即可。
  - 限制：不支持 `enum`、`namespace`、构造函数参数属性；`import type` 必须写全。
- **测试**：`node:test` + `node:assert`，不引 vitest。
- **HTTP**：内置 `fetch` + 手写 SSE 解析，不引 OpenAI SDK。
- **Schema**：手写最小 JSON Schema 校验器（约 80 行），覆盖 `type` / `required` / `enum` / `items` / `additionalProperties`。
  - 工具定义用「手写 TS 类型 + 手写 schema 对象」，不用 zod。
  - 代价是两者要手工保持同步。这个 footgun 本身是学习内容——它逼你想清楚「类型在运行时不存在」。
- **模型**：只实现 OpenAI `/v1/chat/completions` 协议（含 `tools`、`tool_calls` 流式增量、`reasoning_content` 透传）。覆盖 DeepSeek / 智谱 / 硅基流动 / Ollama / vLLM。

### 手写边界：手写协议，不手写规范

这是本项目最重要的一条工程纪律——同样是「不用库」，价值差十倍。

**值得手写**（学完永久受益）：

- **SSE 解析器**：约 60 行，但坑全在细节——`data: ` 前缀、多行 data 拼接、`[DONE]` 终止符、chunk 边界正好切在 JSON 中间、CRLF 与 LF 混用。
- **`tool_calls` 流式增量聚合**：全网错得最多的点，也是本项目最高学习价值所在。
- **主循环状态机**、**消息投影**、**最小 schema 校验器**。

**不该手写**：

- **Tokenizer**。这条是错的，不是累的：不同模型切分规则不同，手写的一定不准。正确做法分两件事——
  - **记账**用 API 返回的 `usage` 字段（真实、免费、零代码）
  - **发出前的预算估算**用近似值（中英混排约 `chars / 2.5`）+ 安全余量

  近似就是正确工程，不是偷懒。
- **完整 JSON Schema 规范**：极其繁琐，手写只学到繁琐。

筛选标准一句话：**这个领域有客观标准吗？** 有标准（tokenizer、完整 schema 规范）就用现成的或绕开；是协议行为（SSE、增量聚合、循环语义）就自己写。

### Provider 三档 profile

```
dev       允许指向任意端点，用于高频迭代，token 消耗与失败不计入基线
baseline  必须自有 key 的官方端点，报表强制写入 model 精确版本号
local     Ollama / llama.cpp，离线单测与 CI
```

配置只走环境变量，不写死任何厂商：

```bash
AGENT_BASE_URL=https://api.deepseek.com
AGENT_MODEL=deepseek-flash
AGENT_API_KEY=xxx
```

**硬规则写进代码而非文档**：`eval` 在 `profile !== baseline` 时拒绝生成 `report.md`，只在控制台打印临时结果。

理由是可复现性——公布的数字必须能被第三方用同一 `model` 版本重跑出来。免费端点的模型名单与额度由上游随时变更，因此永远不能作为基线。

---

## 四、架构

```mermaid
flowchart TB
    subgraph lib [agent-lib]
        Core[core: 循环与状态机]
        Prov[providers: OpenAI 兼容适配]
        Tools[tools: 注册表 + 三段式流水线]
        Seam[fs seam: 本地 / 只读可互换]
        Trace[trace: 仅追加事件日志 = 事实源]
        Eval[eval: 数据集与评分器]
    end
    App[demo CLI] --> Core
    Core --> Prov
    Core --> Tools
    Tools --> Seam
    Core -->|"append event"| Trace
    Trace -->|"deriveMessages 投影"| Core
    Eval --> Core
    Prov -->|"fetch + SSE"| LLM[任意 OpenAI 兼容端点]
    Seam -->|"本地 fs / 只读沙箱"| World[外部世界]
    Trace --> JSONL[(trace.jsonl)]
    Eval --> Report[(report.md)]
```

### 数据流

遵循「**模型可见即已记录**」这一条不变量：

1. `run()` 拿到输入，先写 `turn/start` 事件
2. 从日志 `deriveMessages()` 投影出模型历史
3. 组装 prompt + 工具 schema
4. 调 provider 流式返回
5. 若含 `tool_calls`，走三段式流水线执行，结果追加为事件，再投影回 `role: tool`
6. 直到模型输出纯文本或触发停止条件

**关键点**：历史不是内存里的数组，而是每次从日志投影出来的。

这让 trace 从「旁路观测」升级为「唯一事实源」——重放、恢复、评测、调试全部读同一份日志，不会出现日志与真实行为不一致的情况。

---

## 五、目录结构

```
agent-lib/
  src/
    core/
      messages.ts    # 消息与工具调用的规范类型
      agent.ts       # 主循环、停止条件、步数上限、取消信号
      schema.ts      # 手写最小 JSON Schema 校验器
      tool.ts        # ToolDef + 执行 + 超时 + 错误回灌
      pipeline.ts    # pre-execute / execute / post-execute
      registry.ts    # 工具注册表、按名分发
      context.ts     # token 预算估算 + 超限裁剪
    providers/
      sse.ts         # 纯函数流解析器（好写单测）
      openai.ts      # 请求构造、tool_calls 聚合
    tools/
      fs-seam.ts     # FsProvider 接口 + LocalFs / ReadOnlyFs
      fs.ts          # read_file / list_dir / grep，依赖 seam
      http.ts        # fetch_url，带超时与体积上限
    trace/
      events.ts      # SessionEvent 联合类型（唯一事实源）
      log.ts         # 仅追加写入、读取、重放
      project.ts     # deriveMessages()：日志 -> 模型历史
      recorder.ts    # 计时与 token 统计（由事件派生，不独立存储）
    eval/
      runner.ts      # 跑数据集、并发控制、失败重试
      graders.ts     # 精确 / 包含 / JSON Schema / LLM-judge
  apps/
    cli.ts           # 研究助理 demo
  evals/
    cases.jsonl
  docs/
    design.md        # 本文
    tutorial/        # 设计实现教程
  scripts/
    hooks/           # 提交钩子脚本
  .husky/            # husky 钩子定义
  .env.example
  package.json
  tsconfig.json
```

---

## 六、三份契约

先定契约再写实现。这三份是后面所有代码的骨架，改一次要重构一片。

### 6.1 事件日志

```ts
type SessionEvent =
  | { t: "turn/start"; turnId: string; input: UserMessage }
  | { t: "step/start"; turnId: string; step: number }
  | { t: "llm/request"; model: string; messages: Message[]; tools: ToolSchema[] }
  | { t: "llm/response"; text: string; toolCalls: ToolCall[]; usage: Usage }
  | { t: "tool/call"; callId: string; name: string; args: unknown }
  | { t: "tool/result"; callId: string; ok: boolean; output: string; ms: number }
  | { t: "step/end"; turnId: string; step: number }
  | { t: "turn/end"; turnId: string; reason: "final" | "maxSteps" | "aborted" | "error" };
```

**不变量**（写成断言与单测，不是注释）：

- `turn/start` 与 `turn/end` 必须配对
- 每个 `tool/call` 必须有对应 `tool/result`，失败也要落一条
- `deriveMessages()` 的输出必须与当次真实请求的 `llm/request.messages` 完全一致

第三条是整份日志可信的保证。它成立，「日志即事实源」才不是一个口号。

### 6.2 工具定义与流水线

```ts
export interface ToolDef<A> {
  name: string;
  description: string;
  schema: JsonSchema;                  // 给模型看
  parse: (raw: unknown) => A;          // 运行时校验，失败抛 ToolArgError
  execute: (args: A, ctx: ToolCtx) => Promise<string>;
}

export interface ToolHooks {
  preExecute?: (call: ToolCall, ctx: ToolCtx) =>
    Promise<
      | { action: "allow" }
      | { action: "deny"; reason: string }
      | { action: "rewrite"; args: unknown }
    >;
  postExecute?: (call: ToolCall, output: string, ctx: ToolCtx) => Promise<string>;
}
```

**工具错误一律回灌给模型而不是抛出。**

模型看到 `Tool error: file not found` 往往能自我纠正。评测集里专门放 3 条这样的 case 来量化这个设计的收益——这是最容易体现工程质量的一处。

钩子的分工：

- `preExecute` 承担审批、限流、参数改写
- `postExecute` 承担结果裁剪与脱敏（长文件截断、密钥掩码）

几十行代码，让「能不能插策略」从脚本变成库。免密端点的 `dryRun` 约束由 `preExecute` 拦截，不污染工具本身。

### 6.3 fs seam（只抽这一个）

```ts
export interface FsProvider {
  read(path: string): Promise<string>;
  list(path: string): Promise<DirEntry[]>;
  search(pattern: string, path: string): Promise<Match[]>;
}
```

- `LocalFs`：实现真实文件系统
- `ReadOnlyFs`：带路径白名单与体积上限，用于不可信端点与 CI

**不抽 shell / network / session。** 抽全套就是重做 DSH——那与本项目的定位自相矛盾。

---

## 七、里程碑

工期按「代码 + 同步教程」合计估算。纯写代码会快不少，但教程是第二交付物，不能后补。

### M0 骨架（0.5 天代码 + 0.5 天教程）

- `package.json`、`tsconfig.json`、`.env.example`
- 写 `providers/sse.ts` + `node:test` 单测：喂固定 chunk 序列，断言增量拼接与 `tool_calls` 聚合

不依赖模型，纯本地可验证。

### M1 内核（2.5-3 天代码 + 1.5 天教程）

按顺序做，每步独立可验证：

1. `trace/events.ts` 定契约 + `trace/log.ts` 追加写入 + `trace/project.ts` 的 `deriveMessages()`，单测断言「投影 == 真实请求」
2. `core/agent.ts` 主循环，历史从日志投影
3. `core/schema.ts` 校验器 + `core/tool.ts` + `core/pipeline.ts` 三段式 + `tools/fs-seam.ts` 两个实现
4. `providers/openai.ts` + 内置工具改依赖 seam + `trace/recorder.ts` 由事件派生

**验收标准**：

- `node --run demo "列出这个仓库有哪些文件"` 能真实调工具并产出 `trace.jsonl`
- 进程结束后仅凭该文件能重放出完整对话
- `ReadOnlyFs` 越界路径被 `preExecute` 拦下

### M2 评测基线（1 天代码 + 0.5 天教程）

`evals/cases.jsonl` 20 条用例：

| 类型 | 条数 | 考察点 |
| --- | --- | --- |
| 该调工具 | 10 | 基本工具调用 |
| 不该调工具 | 5 | 不乱用工具 |
| 工具报错 | 3 | 错误回灌后的自我纠正 |
| 多步推理 | 2 | 需 2 步以上 |

`node --run eval` 输出：通过率、平均步数、平均 token、平均耗时、失败用例列表。

开发期用 `dev` profile 反复跑、不看绝对数字；公布数字时切 `baseline` 跑一次，报表头部自动带 `model` 版本号与日期。

### M3 Demo 与文档（0.5 天代码 + 1 天教程）

研究助理：给一个问题 + 一个资料目录，自己决定读哪些文件、抓哪个 URL、最后带引用作答。

README 写架构图、选型理由、M2 的真实数字。

### 合计与取舍

**约 8-9 天**（代码 4.5-5 天，教程 3.5-4 天）。

如果只能给 3 天，砍到 M0 + M1 前两步 + 教程 01/02 两篇——优先保证「真正跑通一次流式工具调用」这个完整体验，那是最有价值的一段。

### M4 可选（不承诺）

MCP 客户端接入、上下文摘要压缩、tool-call 并发执行。

---

## 八、教程产出

`docs/tutorial/`，原则：**边写边记，不事后补**。事后回忆会把所有艰难选择都写成「显然如此」，那样的教程没有价值。

| 文件 | 内容 |
| --- | --- |
| `00-为什么手写.md` | 手写协议 vs 手写规范的界线，为什么不用 zod / vitest |
| `01-最小可跑的流.md` | SSE 解析器，附一段故意切断在 JSON 中间的 chunk 测试 |
| `02-tool-calls-聚合.md` | **最高价值一篇**（详见下方契约） |
| `03-循环与状态机.md` | turn / step / 停止条件 / 取消 |
| `04-日志即事实源.md` | 为什么历史要从日志投影，配「投影 == 请求」断言 |
| `05-工具流水线.md` | 为什么错误要回灌、pre/post 钩子的真实用途 |
| `06-seam.md` | 为什么只抽 fs 一个，抽多了会怎样 |
| `07-评测.md` | 可复现数字怎么做，为什么报表要带模型版本号 |
| `08-复盘.md` | 真实失败案例 |

### 02 篇必须讲到的契约

流式 `tool_calls` 聚合的四条硬约束，全网错得最多：

1. `arguments` 全程是**原始 JSON 字符串**，流式片段作为 `argumentsDelta` 下发；提供商若返回已解析对象，须在 `block-end` 重新 stringify
2. `index` 必须**按首次出现顺序**分配，同一 block 的所有增量复用同一 index
3. `id` **只在第一个 chunk 出现**，后续增量不带
4. **`usage` 必须在 `finish` 之前发出，`finish` 之后不能再发任何东西**。有些上游会在末尾补一个只带 usage 的 chunk，正确做法是缓冲到 end-of-stream 再 flush

### 每篇的统一模板

固定四段，缺一不可：

1. **要解决什么问题**：先给出会失败的具体场景，不先讲方案
2. **第一版怎么写**：包括第一版的幼稚做法，以及它为什么错。**这一步不能省**——读者最需要的正是「我也这么想过」的共鸣
3. **为什么最终这样**：取舍与替代方案
4. **怎么验证**：能复制的测试或命令

### 写作纪律

- **留失败痕迹**：每篇至少一个「我当初写错了」的具体案例。这是教程可信度的来源，比正确代码更重要
- **不留假想敌**：批评 LangChain / DSH 之前，先确认自己理解对了；不理解就只描述差异，不评价
- **代码与文字同源**：教程里的代码片段从仓库真实文件引用，不手抄。文档与实现漂移是长文档最常见的死法
- **允许未完成**：每篇末尾写「还没解决什么」，把开放问题留在明面上

### 节奏

M0 → 01；M1 → 02-06；M2 → 07；M3 → 08。

**教程写完一章才算该 M 结束**——写不清楚的地方，通常就是没想清楚的地方。

---

## 九、风险与对策

| 风险 | 对策 |
| --- | --- |
| **模型工具调用不稳定**：Flash 级模型偶发不按 schema 出参 | `parse` 做 JSON 修复 + 一次重试；这类失败单独统计，别静默污染通过率 |
| **端点不可靠**：免费端点按出口 IP × session 计数，会 429、会地区 403、模型名单随时变 | 限制在 `dev` profile；provider 层指数退避 + 降级 `local`；绝不影响基线 |
| **范围膨胀** | 想加功能时先问「M2 的报表会因此变好吗」，不会就不做 |
| **文档漂移** | 长文档最常见的死法。对策是代码片段从真实文件引用 |
| **做成精致的玩具** | 唯一防线是守住评测基线。有可复现数字就不是玩具，没有就只是一次练习（练习也没错，但要认清在做的是什么） |

---

## 十、交付物

两个，地位对等：

1. **可运行的库**：`node --run demo` 能跑、`node --run eval` 能出数字，README 含架构图、选型理由、评测表格
2. **设计实现教程**：`docs/tutorial/` 九篇，与代码同步演进
