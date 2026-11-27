# agent-lib

零依赖的 TypeScript Agent 内核。手写 SSE 与 `tool_calls` 流式聚合，以事件日志为唯一事实源，自带可复现的评测基线。

本地就能跑起来，带一个可视化面板。

## 快速开始

需要 Node 24（依赖原生类型剥离，`node xxx.ts` 可直接运行）。

```bash
git clone <本仓库>
cd agent-lib
npm install

cp .env.example .env    # 默认免密车道，不需要任何 API key
npm run ui              # 打开 http://127.0.0.1:7801
```

三步。不需要 API key —— `.env.example` 里配的是 Kilo 的公开网关。

想直接对话而不开浏览器：

```bash
npm run chat
```

## 能看到什么

### 首页

列出已保存的对话与当前状态。

![首页](docs/assets/home.png)

### 测试面板

点「运行」后逐项实时点亮，不是等几秒看一次性结果。全部离线，不接触真实模型。

![测试面板](docs/assets/tests.png)

### 对话

真的调模型。右侧实时显示工具调用卡片，能看见它读了哪些文件。

![对话](docs/assets/chat-streaming.png)

### 对话回放

每次对话都落成 `.jsonl`，可从事件日志投影出完整过程。

![对话回放](docs/assets/session.png)

注意那行说明：**本页内容由事件日志投影得出，不是另存的聊天记录**。这可以在代码里验证——它调的就是 `deriveMessages()`。

### 教程

十篇，左侧目录右侧正文。

![教程页](docs/assets/docs.png)

### 评测

20 条用例，四类能力。会调用真实模型并消耗额度。

![评测](docs/assets/eval.png)

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm run ui` | 启动本地面板，默认 7801 端口 |
| `npm run chat` | 终端对话 |
| `npm test` | 全部离线检查（约 5 秒） |
| `npm run test:quick` | 只跑类型 + 单元测试 |
| `npm run test:list` | 看有哪些检查项 |
| `npm run eval` | 跑 20 条评测用例 |
| `npm run eval:list` | 看评测用例清单 |
| `npm run trace <文件>` | 重放一个 trace |
| `npm run index` | 重新生成对话索引 |
| `npm run models` | 查当前可用的免费模型 |

## 目录结构

```
src/
  core/       消息类型、agent 主循环、工具注册表、schema 校验、流水线、上下文裁剪
  providers/  SSE 解析、OpenAI 兼容适配、重试
  tools/      文件系统 seam、内置工具（读文件 / 列目录 / grep / 抓网页）
  trace/      事件类型、JSONL 日志、消息投影、会话索引
  eval/       评测执行器、评分器
web/          本地面板（node:http 手写，零依赖）
apps/         chat 与 cli 两个入口
test/         与 src 镜像的测试目录
evals/        20 条评测用例与数据集
docs/         教程、设计文档、配图
data/         对话日志与测试评测结果
```

## 三个核心设计

**日志即事实源。** 历史不是内存数组，每次从事件日志投影。重放、恢复、评测、调试读同一份数据。

**工具错误回灌。** 工具失败时返回 `ok=false` 的结果而非抛错，模型往往能在同一轮内自我纠正。

**评测写进代码。** 非 baseline 时拒绝生成正式报表——免费端点的模型会变，用它跑的数字不可复现。

## 目录

- [教程](docs/README.md) — 十篇，每篇讲一个设计决定背后的取舍
- [设计方案](docs/design.md) — 目标、边界、技术选型、三份契约

## 边界

**不做**：可视化编排 UI、插件市场、多租户鉴权、cordis 式插件容器、subagent、线上部署。

这是一个**本地可跑、可读、可验证**的项目，不是生产级框架。

## 局限

- **`allowPaths` 不是安全边界**。它用 `realpath` 挡 `../` 和符号链接，但挡不住 TOCTOU 竞态、硬链接。真正的隔离要靠进程级沙箱。
- **重试不重跑整个用例**。只重试单次请求（429/5xx/瞬时网络错误），已产出内容后不再重试。
- **投影是 O(n) 全量重算**。长对话会变慢。
- **没有 compaction**。上下文超限只做机械裁剪，不做摘要。
- **工具并发无上限**。一次返回 50 个调用会同时发起 50 个请求。
- **20 条用例统计意义有限**。±10% 以上的置信区间，不适合做细微的 A/B 对比。
- **免密车道会限流**。上游按出口 IP 与会话计数，打满返回 429。

## 零依赖

```bash
node -e "console.log(require('./package.json').dependencies)"   # {}
```

运行时无任何依赖。开发依赖只有 `typescript`（出类型与浏览器产物）和 `husky`（提交钩子）。
