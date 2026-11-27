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
  providers/   sse / openai / provider / retry
  tools/       fs-seam / local-fs / fs / http
  trace/       events / log / project / recorder
  eval/        runner / graders
  config.ts    三档 profile 与端点预设
  bootstrap.ts 加载 .env 后读配置
apps/
  chat.ts      交互式对话（主要入口）
  cli.ts       单次问答
evals/         20 条用例与数据
docs/          design.md + tutorial/
```

## 快速开始

```bash
npm install

# 一句话：零配置开始对话（默认免密车道，无需任何 API key）
cp .env.example .env
npm run chat

# 或者打开可视化面板
npm run ui          # http://127.0.0.1:7801
```

## 两种使用方式

| | 命令 | 说明 |
| --- | --- | --- |
| 终端对话 | `npm run chat` | 最轻量，直接聊 |
| 可视化面板 | `npm run ui` | 五个页面：首页 / 测试 / 教程 / 对话 / 评测 |

`npm run ui` 起的是**本地服务**，只监听 `127.0.0.1`，不对外暴露。能点按钮跑测试、在浏览器里跟模型对话、跑评测看板。

### 可视化面板

```
$ npm run ui

Agent 内核 · 本地服务
  http://127.0.0.1:7801

  首页      /
  测试      /tests
  教程      /docs
  对话      /chat
  评测      /eval
```

![测试面板](docs/assets/tests.png)

点「运行」后**逐项实时点亮**，不是等 5 秒看一次性结果。全部离线，不接触真实模型。

![对话回放](docs/assets/session.png)

回放页是这里最有价值的一张：工具调用完整可见（`list_dir` → 7 个文件 → 2ms），底部有执行明细，顶部标着**不变量全部通过**。

注意那行说明——**本页内容由事件日志投影得出，不是另存的聊天记录**。这可以在代码里验证：它调的就是 `deriveMessages()`，和 `npm run trace` 同一个函数。

![教程页](docs/assets/docs.png)

其他页面：对话页右侧实时显示工具调用卡片，评测页 20 条用例逐条进度、可中断。

`npm run chat` 是终端版，行为一致——真的跟模型说话，能看见它调用了什么工具：

```
Agent 内核 · 对话
────────────────────────────────────────────────────────
  profile : dev
  endpoint: https://api.kilo.ai/api/gateway  （免密车道）
  model   : kilo-auto/free
  工作目录: D:\_myproject\agent-lib\src
────────────────────────────────────────────────────────
  命令: /help  /trace  /reset  /exit

你 > 这个目录里有几个 test 文件？
  [思考] 用户问目录里有几个 test 文件。我需要列出目录内容。
  → list_dir({"path":"."})
    ✓ 13ms  . 共 10 项： core/ eval/ providers/ tools/ trace/ …
  → grep({"path":".","pattern":"\\.test\\.ts$"})
    ✓ 17ms  没有匹配的内容
  → list_dir({"path":"core"})
    ✓ 12ms  core 共 12 项： agent-multiturn.test.ts (9.1KB) …

Agent > 这个目录里共有 15 个 test 文件：
        根目录 (2个)：config.test.ts, env-file.test.ts
        core/ (5个)：agent.test.ts, context.test.ts, …

  ··· 4 步 · 7 次工具调用 · 14.0s · 3527 tokens

你 > 我刚才问的是什么？
Agent > 你刚才问的是："这个目录里有几个 test 文件？"

  ··· 1 步 · 0 次工具调用 · 4.8s · 1779 tokens

你 > /exit
本次对话 2 轮，用时 0.3 分钟。
trace 已保存：traces/chat-2026-11-27T03-50-14.jsonl
```

注意第二轮：**1 步、0 次工具调用**——模型从历史里读到了，没有重新查。这就是多轮对话在工作。

### chat 的四个命令

| 命令 | 作用 |
| --- | --- |
| `/trace` | 列出本次会话的完整事件表（能看到日志长什么样） |
| `/reset` | 开新会话 |
| `/help` | 帮助 |
| `/exit` | 退出（Ctrl+C 也行） |

### 退出后能重放

```bash
npm run trace traces/chat-2026-11-27T03-50-14.jsonl
```

会打印完整对话、每次工具执行、token 统计，并校验三条不变量。

**关键点**：重放出来的对话是**从事件日志投影出来的**，不是另存的一份聊天记录。这正是本项目「日志即事实源」的直接体现——日志对了，对话就能复原。

### 其它入口

```bash
# 单次问答（不进入对话）
npm run demo -- "这个目录里有哪些文件？" --dir ./src -v

# 看评测用例与当前可用的免费模型
npm run eval:list
npm run models

# 跑评测
npm run eval -- --concurrency 1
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

配置来自 `.env`（复制 `.env.example` 即可）。优先级：**命令行环境变量 > `.env` 文件 > 默认值**。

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

用 `node scripts/tools/list-free-models.ts` 查当前实际可用的免费模型——不要硬编码，上游随时会变。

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

**先分清两种测试**，之前这里没说清楚，容易误以为「全绿就代表接真实模型也没问题」：

| | 命令 | 碰真实模型 | 用途 |
| --- | --- | --- | --- |
| 离线检查 | `npm test` | 否 | 验代码正确性，秒级，稳定 |
| 真实模型 | `npm run chat` | 是 | 跟它说话，看它真的能不能干活 |
| 连通探测 | `npm run test:online` | 是 | 一次性验证端点可达与工具调用聚合 |

### 离线检查：`npm test`

```bash
npm test              # 全部离线检查（约 5 秒）
npm run test:quick    # 只跑类型 + 单元（约 2 秒）
npm run test:list     # 看有哪些检查项
```

输出：

```
================================================================
Agent 内核 · 测试入口
将要运行 5 项检查（全部离线）
================================================================

▶ 类型检查 … 通过 (1.4s)
▶ 单元测试 … 通过 (1.1s)
▶ 端到端 … 通过 (0.4s)
▶ 评测流程自检 … 通过 (0.6s)
▶ 完整评测 … 通过 (1.0s)

================================================================
汇总
================================================================

✓ 类型检查                1.4s   全部 .ts 在 strict 模式下无错误
✓ 单元测试                1.1s   SSE 解析、tool_calls 聚合、循环、投影、工具层、评测、重试
✓ 端到端                 0.4s   CLI 真跑两轮（调工具 + 作答），再仅凭 trace.jsonl 重放出对话
✓ 评测流程自检              0.6s   评分器正反例、并发、重试、baseline 拒绝落盘
✓ 完整评测                1.0s   20 条用例跑完，验证 dev 不落盘 / baseline 落盘

5/5 项通过，总耗时 4.5s
（以上均为离线检查，未接触任何真实模型）
  要验证真实模型连通：npm run test:online
  要直接跟它对话：    npm run chat
```

最后那段是刻意加的：**不碰模型这件事必须明说**，否则 5/5 全绿会被误解。

### 七项检查分别在验什么

| 项 | 验什么 | 离线 |
| --- | --- | --- |
| `typecheck` | 全部 `.ts` 在 strict 模式下无错误 | 是 |
| `unit` | 270 条单元测试 | 是 |
| `e2e` | CLI 真跑两轮，再**仅凭 trace.jsonl 重放**出对话 | 是 |
| `eval-flow` | 评分器正反例、并发、重试、baseline 拒绝落盘（28 项） | 是 |
| `eval-full` | 20 条用例跑完，dev 不落盘 / baseline 落盘 | 是 |
| `models` | 免密车道网关可达，列出当前免费模型 | 联网 |
| `probe` | 真实发一次请求 + 工具调用，验证 `arguments` 聚合 | 联网 |

### 失败时会告诉你三件事

哪个用例挂了、断言详情、能直接复制去单独跑的命令：

```
【单元测试】看 node:test 报出的具体用例；每个测试文件顶部注释写了它防什么

失败项（4）：
  ✖ const：精确匹配
  ✖ enum 支持对象值（深比较）
  ✖ deepEqual：结构与值都相同才相等

第一条失败的断言详情：

  ✖ const：精确匹配 (1.0064ms)
    AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
    false !== true
        at TestContext.<anonymous> (file:///D:/…/src/core/schema.test.ts:68:10)

单独运行：node --test src/**/*.test.ts
```

### 为什么不用 `node --test` 直接跑

它的失败输出会刷几十行堆栈，把「哪个用例挂了」挤到看不见，也不说明这个测试防的是什么。统一入口做了三件事：分阶段汇总、失败项提取、超时兜底（某项挂住时显式标出，而不是静默等死）。

### 单独跑某一项

```bash
node --test src/providers/openai.test.ts    # 只跑 provider
node --test src/trace/project.test.ts       # 只跑投影
node scripts/checks/e2e.ts                  # 只跑端到端
node scripts/checks/eval-flow.ts            # 只跑评测流程
node scripts/checks/site.ts                 # 只检查静态站产物
```

## 静态站与部署

GitHub Pages 只能托管静态文件，跑不了 Node 服务。所以分成两层：

```mermaid
flowchart LR
    subgraph local [本地 · npm run ui]
        L1[测试面板]
        L2[浏览器对话]
        L3[评测看板]
    end
    subgraph data [数据 · 随仓库提交]
        D1[data/traces/*.jsonl]
        D2[data/reports/*.json]
    end
    subgraph static [静态站 · npm run build:site]
        S1[教程九篇]
        S2[对话回放页]
        S3[测试与评测报告]
    end
    L1 --> D2
    L2 --> D1
    L3 --> D2
    D1 --> static
    D2 --> static
    static --> GH[GitHub Pages]
```

**静态站上不提供任何需要后端的交互**——不能点「运行测试」、不能发新对话。那些在本地做。

### 三步发布

```bash
# 1. 本地产生内容（对话、测试、评测）
npm run chat
npm test -- --json data/reports/latest.json

# 2. 生成索引并构建静态站
npm run index
npm run build:site -- --base /你的仓库名

# 3. 检查产物（会验 242 个内部链接）
node scripts/checks/site.ts site /你的仓库名
```

`--base` 必须与仓库名一致，否则所有内部链接会 404。这个坑自检脚本能抓到。

### 自动部署

`.github/workflows/pages.yml` 已经配好：push 到 main 时自动跑离线检查 → 构建 → 自检 → 部署。

**测试不通过就不发布**——否则部署出去的是一个自己都没验证过的站点。

工作流里 `--base` 用的是 `${{ github.event.repository.name }}`，重命名仓库时不用改。

### 数据文件

| 路径 | 内容 | 是否提交 |
| --- | --- | --- |
| `data/traces/*.jsonl` | 对话事件日志，站点内容的数据源 | **是** |
| `data/sessions.json` | 会话索引（元数据，不含正文） | **是** |
| `data/reports/*.json` | 测试与评测结果 | **是** |
| `site/` | 构建产物 | 否（CI 现场构建） |
| `traces/` | 临时运行产物 | 否 |

索引只存元数据，正文永远从 jsonl 读——避免同一内容存两处后分叉。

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
- **重试不重跑整个用例**。`RetryProvider` 重试的是单次请求（429/5xx/瞬时网络错误），已产出内容后不再重试（避免重复内容）。用例级失败不重试——那是模型能力问题，重试会虚高通过率。
- **投影是 O(n) 全量重算**。长对话会变慢，增量投影会引入缓存不一致风险，暂不做。
- **没有 compaction**。上下文超限只做机械裁剪，不做摘要。
- **工具并发无上限**。一次返回 50 个调用会同时发起 50 个请求。
- **20 条用例统计意义有限**。±10% 以上的置信区间，不适合做细微的 A/B 对比。

## 教程

`docs/tutorial/` 十篇，每篇固定四段：**要解决什么问题 → 第一版怎么写（含幼稚做法）→ 为什么最终这样 → 怎么验证**。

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
| 08 | 复盘：七个真实缺陷 |
| 09 | 可视化与发布：两层架构、真实数据怎么来、部署流程 |

第 09 篇专门讲了你关心的那件事：**「本地真实数据」如何变成「部署后的展示内容」**。核心结论是数据不用手写——聊一段、跑一次测试，它自然就有了。

设计方案见 [docs/design.md](docs/design.md)。
