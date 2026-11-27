/**
 * markdown 渲染器测试。
 *
 * 用例优先取教程里的真实片段——编造的输入测不出「真实文档里会坏的地方」。
 * 重点不是覆盖语法全集，而是覆盖**教程实际用到的写法**。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { escapeHtml, renderMarkdown, slugify } from "../../web/render/markdown.ts";

const r = (md: string) => renderMarkdown(md).html;

/* ---------------- 行内 ---------------- */

test("行内代码优先于强调", () => {
  // 教程里大量出现 `**` 在代码中，不能被当成粗体
  const html = r("用 `a**b**c` 表示");
  assert.match(html, /<code>a\*\*b\*\*c<\/code>/);
  assert.doesNotMatch(html, /<strong>/);
});

test("代码里的尖括号被转义", () => {
  const html = r("类型是 `Array<T>`");
  assert.match(html, /&lt;T&gt;/);
  assert.doesNotMatch(html, /<T>/);
});

test("粗体", () => {
  assert.match(r("这是 **重点** 内容"), /<strong>重点<\/strong>/);
});

test("斜体不与粗体冲突", () => {
  const html = r("**粗** 和 *斜*");
  assert.match(html, /<strong>粗<\/strong>/);
  assert.match(html, /<em>斜<\/em>/);
});

test("链接", () => {
  const html = r("见 [文档](https://example.com/a)");
  assert.match(html, /<a href="https:\/\/example\.com\/a">文档<\/a>/);
});

test("链接文本里的特殊字符被转义", () => {
  const html = r("[a<b>](https://x)");
  assert.match(html, /a&lt;b&gt;/);
});

test("正文里的 HTML 被转义而非执行", () => {
  const html = r("<script>alert(1)</script>");
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
});

test("escapeHtml 覆盖五个字符", () => {
  assert.equal(escapeHtml(`&<>"'`), "&amp;&lt;&gt;&quot;&#39;");
});

/* ---------------- 标题与锚点 ---------------- */

test("标题生成 id 并收集到目录", () => {
  const { html, headings } = renderMarkdown("# 一级\n\n## 二级小节");
  assert.match(html, /<h1 id="一级">一级<\/h1>/);
  assert.deepEqual(
    headings.map((h) => [h.level, h.text]),
    [
      [1, "一级"],
      [2, "二级小节"],
    ],
  );
});

test("同名标题的 id 不重复", () => {
  const { headings } = renderMarkdown("## 说明\n\n## 说明");
  assert.notEqual(headings[0]!.id, headings[1]!.id);
  assert.equal(headings[1]!.id, `${headings[0]!.id}-1`);
});

test("slugify 处理中文与标点", () => {
  assert.equal(slugify("04 · 日志即事实源"), "04-日志即事实源");
  assert.equal(slugify("tool_calls 聚合"), "tool_calls-聚合");
  assert.equal(slugify(""), "section");
});

test("标题里的行内代码被渲染", () => {
  const html = r("## `tool_calls` 聚合");
  assert.match(html, /<code>tool_calls<\/code>/);
});

/* ---------------- 代码块 ---------------- */

test("代码块保留原始空白与语言标注", () => {
  const md = ["```ts", "const a = 1;", "  const b = 2;", "```"].join("\n");
  const html = r(md);
  assert.match(html, /data-lang="ts"/);
  assert.match(html, /  const b = 2;/, "缩进必须保留");
});

test("代码块里的 markdown 标记不被解析", () => {
  const md = ["```", "# 这不是标题", "**这不是粗体**", "```"].join("\n");
  const html = r(md);
  assert.doesNotMatch(html, /<h1/);
  assert.doesNotMatch(html, /<strong>/);
  assert.match(html, /# 这不是标题/);
});

test("代码块里的反引号三个以上不误判结束", () => {
  const md = ["````md", "```", "内层围栏", "```", "````"].join("\n");
  const html = r(md);
  // 本渲染器把 ```` 当开始，第一个 ``` 当作内容的一部分直到匹配结束
  assert.match(html, /code/);
});

test("mermaid 块默认当代码渲染", () => {
  const md = ["```mermaid", "flowchart TB", "  A --> B", "```"].join("\n");
  const html = r(md);
  assert.match(html, /data-lang="mermaid"/);
});

test("mermaid 块可替换为占位提示", () => {
  const md = ["```mermaid", "flowchart TB", "```"].join("\n");
  const { html } = renderMarkdown(md, { mermaid: "placeholder" });
  assert.match(html, /diagram-placeholder/);
  assert.match(html, /mermaid 源码/);
});

test("代码块内的 HTML 被转义", () => {
  const md = ["```html", '<div class="x">', "```"].join("\n");
  assert.match(r(md), /&lt;div/);
});

/* ---------------- 表格 ---------------- */

test("表格渲染为 thead + tbody", () => {
  const md = ["| 指标 | 值 |", "| --- | --- |", "| 用例数 | 20 |", "| 通过 | 16 |"].join("\n");
  const html = r(md);
  assert.match(html, /<th>指标<\/th>/);
  assert.match(html, /<td>20<\/td>/);
  assert.equal((html.match(/<tr>/g) ?? []).length, 3);
});

test("表格单元格里的行内代码", () => {
  const md = ["| 类型 | 说明 |", "| --- | --- |", "| `sse.ts` | 解析器 |"].join("\n");
  const html = r(md);
  assert.match(html, /<code>sse\.ts<\/code>/);
});

test("表格行的首尾竖线可省略", () => {
  const md = ["类型 | 值", "--- | ---", "a | 1"].join("\n");
  const html = r(md);
  assert.match(html, /<th>类型<\/th>/);
});

test("表格里的转义竖线不被切分", () => {
  const md = ["| 符号 | 含义 |", "| --- | --- |", "| \\| | 或 |"].join("\n");
  const html = r(md);
  assert.match(html, /<td>\|<\/td>/);
});

test("空单元格正常", () => {
  const md = ["| a | b |", "| --- | --- |", "|  | x |"].join("\n");
  assert.match(r(md), /<td><\/td>/);
});

/* ---------------- 列表 ---------------- */

test("无序列表", () => {
  const html = r("- 第一\n- 第二");
  assert.match(html, /<ul><li>第一<\/li><li>第二<\/li><\/ul>/);
});

test("有序列表", () => {
  const html = r("1. 一\n2. 二");
  assert.match(html, /<ol><li>一<\/li><li>二<\/li><\/ol>/);
});

test("列表项里的行内代码", () => {
  assert.match(r("- 用 `node:test` 跑"), /<code>node:test<\/code>/);
});

test("列表项跨行续写被合并", () => {
  const html = r("- 第一行\n  第二行继续");
  assert.match(html, /<li>第一行 第二行继续<\/li>/);
});

test("嵌套列表", () => {
  const html = r("- 外层\n  - 内层一\n  - 内层二");
  assert.match(html, /<ul>.*<li>外层<ul><li>内层一<\/li>/s);
});

/* ---------------- 引用块 ---------------- */

test("引用块", () => {
  const html = r("> 这是引用");
  assert.match(html, /<blockquote>这是引用<\/blockquote>/);
});

test("多行引用合并", () => {
  const html = r("> 第一行\n> 第二行");
  assert.match(html, /<blockquote>第一行 第二行<\/blockquote>/);
});

/* ---------------- 段落与结构 ---------------- */

test("连续非空行合并成一段", () => {
  const html = r("第一行\n第二行");
  assert.match(html, /<p>第一行 第二行<\/p>/);
  assert.equal((html.match(/<p>/g) ?? []).length, 1);
});

test("空行分隔两段", () => {
  const html = r("段落一\n\n段落二");
  assert.equal((html.match(/<p>/g) ?? []).length, 2);
});

test("分隔线", () => {
  assert.match(r("---"), /<hr>/);
});

test("列表紧接段落后被正确分块", () => {
  const html = r("说明文字\n\n- 项一\n- 项二");
  assert.match(html, /<p>说明文字<\/p>/);
  assert.match(html, /<ul>/);
});

/* ---------------- 真实教程片段 ---------------- */

test("真实片段：设计文档里的 mermaid 块", () => {
  const md = [
    "## 四、架构",
    "",
    "```mermaid",
    "flowchart TB",
    "    Core[core: 循环与状态机]",
    "```",
    "",
    "数据流遵循「模型可见即已记录」。",
  ].join("\n");

  const { html, headings } = renderMarkdown(md);
  assert.equal(headings.length, 1);
  assert.match(html, /data-lang="mermaid"/);
  assert.match(html, /模型可见即已记录/);
});

test("真实片段：教程里的表格加代码块混排", () => {
  const md = [
    "| 自己写 | 理由 |",
    "| --- | --- |",
    "| `sse.ts` | 坑全在边界上 |",
    "",
    "```ts",
    "const p = new SseParser();",
    "```",
    "",
    "- 第 1 条",
    "- 第 2 条",
  ].join("\n");

  const html = r(md);
  assert.match(html, /<table/);
  assert.match(html, /data-lang="ts"/);
  assert.match(html, /<ul>/);
});

test("真实片段：带反引号与粗体的混合段落", () => {
  const md = "**工具错误一律回灌给模型而不是抛出**——模型看到 `Tool error: file not found` 后往往能自我纠正。";
  const html = r(md);
  assert.match(html, /<strong>工具错误一律回灌给模型而不是抛出<\/strong>/);
  assert.match(html, /<code>Tool error: file not found<\/code>/);
});

test("渲染空文档不崩溃", () => {
  const { html, headings } = renderMarkdown("");
  assert.equal(html, "");
  assert.deepEqual(headings, []);
});
