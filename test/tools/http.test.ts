/**
 * http.ts 测试。
 *
 * 用本地服务器而非真实外网：测试必须可离线、可重复。
 * 重点验证三件事——体积上限会中止下载、HTML 被转成纯文本、
 * 超时能真的中断（否则一次慢响应会卡死循环）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ToolRegistry } from "../../src/core/registry.ts";
import { createFetchUrlTool, htmlToText } from "../../src/tools/http.ts";
import type { ToolCall } from "../../src/core/messages.ts";

interface TestServer {
  url: string;
  close: () => Promise<void>;
}

async function startServer(
  handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void,
): Promise<TestServer> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function makeRegistry(options?: Parameters<typeof createFetchUrlTool>[0]): ToolRegistry {
  return new ToolRegistry().register(createFetchUrlTool(options));
}

const call = (url: string): ToolCall => ({
  id: "c1",
  name: "fetch_url",
  arguments: JSON.stringify({ url }),
});

test("抓取 HTML 并转成纯文本", async () => {
  const server = await startServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end("<html><body><h1>标题</h1><p>正文内容</p></body></html>");
  });

  try {
    const r = await makeRegistry().execute(call(server.url));
    assert.equal(r.ok, true);
    assert.match(r.output, /标题/);
    assert.match(r.output, /正文内容/);
    assert.doesNotMatch(r.output, /<h1>/, "标签必须被去掉");
  } finally {
    await server.close();
  }
});

test("HTTP 错误状态码报成失败", async () => {
  const server = await startServer((_req, res) => {
    res.statusCode = 404;
    res.end("not found");
  });

  try {
    const r = await makeRegistry().execute(call(server.url));
    assert.equal(r.ok, false);
    assert.match(r.output, /HTTP 404/);
  } finally {
    await server.close();
  }
});

test("超过体积上限时中止下载而非读完再截断", async () => {
  let serverClosed = false;
  const server = await startServer((_req, res) => {
    res.setHeader("content-type", "text/plain");
    // 持续输出，模拟无限大的响应
    const timer = setInterval(() => {
      if (serverClosed) {
        clearInterval(timer);
        return;
      }
      res.write("x".repeat(4096));
    }, 1);
    res.on("close", () => {
      clearInterval(timer);
      serverClosed = true;
    });
  });

  try {
    const r = await makeRegistry({ maxBytes: 10_000 }).execute(call(server.url));
    // 要么失败说明超限，要么成功但注明截断
    assert.ok(
      !r.ok || /截断/.test(r.output),
      `应在超限时中止，实际输出：${r.output.slice(0, 200)}`,
    );
  } finally {
    await server.close();
  }
});

test("content-length 声明的超限被提前拒绝", async () => {
  const server = await startServer((_req, res) => {
    res.setHeader("content-type", "text/plain");
    res.setHeader("content-length", "999999");
    res.end("short");
  });

  try {
    const r = await makeRegistry({ maxBytes: 100 }).execute(call(server.url));
    assert.equal(r.ok, false);
    assert.match(r.output, /超过上限/);
  } finally {
    await server.close();
  }
});

test("超时被中断", async () => {
  const server = await startServer((_req, _res) => {
    // 永不响应
  });

  try {
    const r = await makeRegistry({ timeoutMs: 100 }).execute(call(server.url));
    assert.equal(r.ok, false);
    assert.match(r.output, /超时/);
  } finally {
    await server.close();
  }
});

test("JSON 响应被格式化", async () => {
  const server = await startServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ a: 1, b: [2, 3] }));
  });

  try {
    const r = await makeRegistry().execute(call(server.url));
    assert.equal(r.ok, true);
    assert.match(r.output, /"a": 1/);
  } finally {
    await server.close();
  }
});

test("非法 JSON 原样返回而不崩溃", async () => {
  const server = await startServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end("{坏掉");
  });

  try {
    const r = await makeRegistry().execute(call(server.url));
    assert.equal(r.ok, true);
    assert.match(r.output, /\{坏掉/);
  } finally {
    await server.close();
  }
});

test("非 http 协议被拒绝", async () => {
  const r = await makeRegistry().execute(call("file:///etc/passwd"));
  assert.equal(r.ok, false);
  assert.match(r.output, /不支持的协议/);
});

test("非法 URL 给出可读错误", async () => {
  const r = await makeRegistry().execute(call("不是url"));
  assert.equal(r.ok, false);
  assert.match(r.output, /不是合法 URL/);
});

test("长内容被截断并注明原始长度", async () => {
  const server = await startServer((_req, res) => {
    res.setHeader("content-type", "text/plain");
    res.end("y".repeat(5000));
  });

  try {
    const r = await makeRegistry({ maxChars: 100 }).execute(call(server.url));
    assert.equal(r.ok, true);
    assert.match(r.output, /内容被截断/);
    assert.match(r.output, /5000/);
  } finally {
    await server.close();
  }
});

/* ---------------- htmlToText 单元测试 ---------------- */

test("htmlToText 去掉 script 与 style", () => {
  const html = `
    <html><head><style>.a{color:red}</style></head>
    <body><script>console.log(1)</script><p>可见内容</p></body></html>`;
  const text = htmlToText(html);
  assert.match(text, /可见内容/);
  assert.doesNotMatch(text, /color:red/);
  assert.doesNotMatch(text, /console\.log/);
});

test("htmlToText 去掉 nav 与 footer 噪音", () => {
  const html = `<nav>菜单项</nav><main>正文</main><footer>版权信息</footer>`;
  const text = htmlToText(html);
  assert.match(text, /正文/);
  assert.doesNotMatch(text, /菜单项/);
  assert.doesNotMatch(text, /版权信息/);
});

test("htmlToText 解码实体", () => {
  assert.match(htmlToText("<p>a &amp; b &lt;c&gt; &quot;d&quot;</p>"), /a & b <c> "d"/);
  assert.match(htmlToText("<p>&#65;&#x42;</p>"), /AB/);
  assert.match(htmlToText("<p>&nbsp;间隔</p>"), /间隔/);
});

test("htmlToText 把 li 转成列表项", () => {
  const text = htmlToText("<ul><li>第一</li><li>第二</li></ul>");
  assert.match(text, /- 第一/);
  assert.match(text, /- 第二/);
});

test("htmlToText 压缩多余空白", () => {
  const text = htmlToText("<p>a</p>\n\n\n\n<p>b</p>");
  assert.doesNotMatch(text, /\n{3,}/);
});

test("htmlToText 处理 br", () => {
  const text = htmlToText("第一行<br>第二行");
  assert.match(text, /第一行\n第二行/);
});

test("htmlToText 不破坏纯文本", () => {
  const plain = "这是一段没有标签的文本";
  assert.equal(htmlToText(plain), plain);
});
