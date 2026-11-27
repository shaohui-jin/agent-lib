# agent-lib

零依赖的 TypeScript Agent 内核。手写 SSE 与 `tool_calls` 流式聚合，以事件日志为唯一事实源，自带可复现的评测基线。

## 这是什么

一个**可以读完全部代码**的 Agent 内核，以及一份边写边记、讲清「为什么这样做」的教程。

不是平台，不是框架。判断标准：`import` 三行就能嵌进你自己的服务；一条命令能跑出评测通过率。

```ts
import { createAgent } from "./src/core/agent.ts";

const agent = createAgent({ provider, model: "deepseek-flash", log, system, tools });
const result = await agent.run({ input: "读一下 a.ts 讲了什么" });
```

## 三个核心设计

### 1. 日志即事实源

历史不是内存里的数组，而是每次从事件日志投影出来的：

```ts
const messages = deriveMessages(eventsSoFar, { system });
```

带来的是结构性保证，不是渐进改进：

- 日志与历史不可能不一致——一个是原料，一个是产物
- 重试时失败的尝试留在日志里（供调试），但不进历史（不污染模型）
- 崩溃后仅凭 `trace.jsonl` 能重放出完整对话

配套三条不变量，写成断言而非注释：

| 不变量 | 防什么 |
| --- | --- |
| `turn/start` ↔ `turn/end` 配对 | 进程中途被杀导致轮次不完整 |
| `tool/call` ↔ `tool/result` 对齐 | 模型看到「要调工具但没人给结果」的残缺历史而 400 |
| 投影 == 当次真实请求 | 日志与实际行为脱节 |

第三条是前两条能成立的前提。它不成立，「日志即事实源」就只是一个口号。

### 2. 工具错误回灌，不抛出

工具失败时返回 `ok=false` 的结果，而不是抛异常。

```ts
// 工具抛错 → 模型看到 "Error: ENOENT: wrong.ts"
// 模型下一轮自己改成 correct.ts，同一轮内完成
```

实测：模型第一次猜错文件名，收到错误后自我纠正成功，`reason=final`。如果抛异常，整个 turn 变成 `error`，而模型本来有能力解决。

三条转错误为结果的路径：工具不存在（附带可用列表）、参数不是合法 JSON、参数不合 schema。

### 3. 评测写死在代码里的规则

`AGENT_PROFILE != baseline` 时**拒绝生成 `report.md`**，只在控制台打印临时结果。

理由：免费端点的模型名单由上游随时变更。今天 85%，明天换模型变 60%，但报表上还写着 85%——那是不可复现的数字，不能叫基线。

`baseline` 要求自有 key 的官方端点，报表头部强制记录精确模型版本号。

## 架构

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

```
src/
  core/        messages / agent / schema / tool / pipeline / registry / context
  providers/   sse / openai / provider
  tools/       fs-seam / local-fs / fs / http
  trace/       events / log / project / recorder
  eval/        runner / graders
apps/cli.ts    研究助理 demo
evals/         20 条用例与数据
docs/          design.md + tutorial/
```

## 快速开始

```bash
npm install

# 本地开发：免密车道，不需要任何 key（实测可用）
cp .env.example .env
node apps/cli.ts "这个目录里有哪些文件？" --dir ./src -v

# 跑 demo（默认 kilo-free，无需 key）
node apps/cli.ts "这个目录里有哪些文件？" --dir ./src -v

# 看评测用例与当前可用的免费模型
node evals/run.ts --list
node scripts/list-free-models.ts

# 跑评测
node evals/run.ts --concurrency 1
```

### 三档 profile

```bash
# 本地迭代：免密车道，省钱且不用申请 key
AGENT_PROFILE=dev AGENT_PRESET=kilo-free AGENT_MODEL=kilo-auto/free

# 出正式报表：必须自有 key 的真实端点
AGENT_PROFILE=baseline AGENT_PRESET=deepseek AGENT_MODEL=deepseek-flash AGENT_API_KEY=sk-xxx

# 离线与 CI
AGENT_PROFILE=local AGENT_PRESET=ollama AGENT_MODEL=qwen2.5
```

**免密车道只用于本地迭代。** 它的模型名单与额度由上游随时变更，用它跑出的数字不可复现。所以 `baseline` 会用代码强制拒绝免密端点：

```
$ AGENT_PROFILE=baseline AGENT_PRESET=kilo-free node evals/run.ts
配置错误：baseline 不能使用免密端点（https://api.kilo.ai/api/gateway）。
理由：免密车道的模型名单与额度由上游随时变更，跑出的数字不可复现，不能作为基线公布。
做法：把 AGENT_PROFILE 改成 dev 用于本地迭代；要出正式报表时，
      设 AGENT_PRESET=deepseek（或 zhipu / siliconflow）并配置自己的 AGENT_API_KEY。
```

### 免密车道的实测情况

| 预设 | 状态 | 说明 |
| --- | --- | --- |
| `kilo-free` | 可用 | 无需凭据，`kilo-auto/free` 自动路由到免费模型，能正常发起 `tool_calls` |
| `opencode-free` | 受限 | 模型列表能读，但请求返回 `429 FreeUsageLimitError`，它按客户端指纹限流 |

用 `node scripts/list-free-models.ts` 查当前实际可用的免费模型——不要硬编码，上游随时会变。

**隐私提醒**：免密车道的 prompt 会被上游处理，Kilo 的模型卡明确写了可能被记录。别把含密钥、内网路径的内容发过去。基线评测与生产使用请走自有 key。

## 零依赖

```bash
node -e "console.log(require('./package.json').dependencies)"   # {}
```

运行时无任何依赖。开发依赖只有 `typescript`（出类型产物）与 `husky`（提交钩子）。

Node 24 的类型剥离默认开启，`node src/x.ts` 直接跑，开发期不需要构建。

限制：不支持 `enum`、`namespace`、构造函数参数属性；`import type` 必须写全。

## 手写边界

**手写协议，不手写规范。**

| 自己写 | 理由 |
| --- | --- |
| SSE 解析器 | 坑全在边界：CRLF 被切在 chunk 之间、多字节字符被切开 |
| `tool_calls` 增量聚合 | 全网错得最多的地方，四条硬约束 |
| 主循环状态机 | 「什么时候停」决定日志是否完整 |
| 消息投影 | 最容易写错，且错了所有校验都失效 |
| 最小 JSON Schema 校验器 | 80 行，覆盖工具参数场景 |

| 不自己写 | 理由 |
| --- | --- |
| tokenizer | 不同模型切分规则不同，手写一定不准 |
| 完整 JSON Schema 规范 | 极其繁琐，手写只学到繁琐 |
| HTTP 客户端 | 内置 `fetch` 够用 |

**tokenizer 这条特别说明**：正确做法是记账用 API 返回的 `usage`（真实、免费），预算估算用近似值（chars/2.5）+ 安全余量。近似就是正确工程。

## `tool_calls` 聚合的四条硬约束

流式解析里最容易错的地方，每条都是别人的血泪：

1. **`arguments` 全程是原始 JSON 字符串**，流式片段必须字符串拼接。任何提前 `JSON.parse` 都会在分片处失败（`{"pa` + `th":"a.ts"}`）。
2. **`index` 按首次出现顺序**分配，同一 block 的所有增量复用同一 index。
3. **`id` / `name` 只在第一个 chunk 出现**，后续增量不带。每块都覆盖会把好值冲成空。
4. **`usage` 必须在 `finish` 之前发出，之后不能再发任何东西**。有些上游在末尾补一个只带 `usage` 的 chunk（`choices` 为空），所以不能见到首个 `finish_reason` 就收工。

## 测试

```bash
npm test          # 207 条单元测试
npm run typecheck # tsc --noEmit

node scripts/e2e-check.ts      # 端到端：跑 CLI + 仅凭 trace 重放
node scripts/eval-selftest.ts  # 评测流程自检（28 项）
```

全部测试离线可跑，不依赖真实 API。

## 明确的边界

**不做**：可视化编排 UI、插件市场、多租户鉴权、cordis 式插件容器、多运行时入口、subagent。

参考 DeepSeek Harness 的取舍：它为了让几百个第三方插件互不冲突付出抽象成本，我们为了让「三行代码嵌进去」牺牲可扩展性。**不追平 DSH**，只借鉴三处高杠杆设计：

| 借鉴点 | DSH 的做法 | 本项目的最小版本 |
| --- | --- | --- |
| 事件日志即事实源 | 仅追加 `SessionEvent`，投影出历史 | 同样的不变量，落 JSONL |
| 工具三段式流水线 | `tools/pre-execute → execute → post-execute` | 两个钩子 |
| 能力 seam | 全套可替换 | 只抽 `fs` 一个 |

一个明确差异：DSH 只有 telemetry，**eval 是外部的事**。本项目自带可复现评测基线——这是唯一真正的差异点。

## 局限（诚实清单）

- **`allowPaths` 不是安全边界**。它用 `realpath` 挡 `../` 和符号链接，但挡不住 TOCTOU 竞态、硬链接。真正的隔离要靠进程级沙箱。
- **没有重试**。`LlmError.retryable` 字段已预留，重试逻辑未实现。
- **投影是 O(n) 全量重算**。长对话会变慢，增量投影会引入缓存不一致风险，暂不做。
- **没有 compaction**。上下文超限只做机械裁剪，不做摘要。
- **工具并发无上限**。一次返回 50 个调用会同时发起 50 个请求。
- **20 条用例统计意义有限**。±10% 以上的置信区间，不适合做细微的 A/B 对比。

## 教程

`docs/tutorial/` 九篇，每篇固定四段：**要解决什么问题 → 第一版怎么写（含幼稚做法）→ 为什么最终这样 → 怎么验证**。

| 文件 | 内容 |
| --- | --- |
| 00 | 手写协议 vs 手写规范的界线 |
| 01 | SSE 解析：四个被推翻的假设 |
| 02 | `tool_calls` 聚合（最高价值一篇） |
| 03 | 循环与状态机 |
| 04 | 日志即事实源 |
| 05 | 工具流水线 |
| 06 | 为什么只抽一个 seam |
| 07 | 评测方法论 |
| 08 | 复盘 |

设计方案见 [docs/design.md](docs/design.md)。
