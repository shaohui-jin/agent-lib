/**
 * 本地服务启动入口。
 *
 *   npm run ui
 *   npm run ui -- --port 7802
 *
 * 只监听 127.0.0.1。这是刻意的：这台机器上能看到就够了，
 * 对外暴露会多出一整套鉴权、限流、沙箱的需求。
 */

import { createAppServer } from "./server.ts";

const argv = process.argv.slice(2);
let port = 7801;
const host = "127.0.0.1";

for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--port" && argv[i + 1]) {
    const n = Number(argv[++i]);
    if (!Number.isInteger(n) || n <= 0 || n > 65535) {
      console.error(`端口无效：${argv[i]}`);
      process.exit(1);
    }
    port = n;
  } else if (argv[i] === "--help" || argv[i] === "-h") {
    console.log(`用法：node web/server-main.ts [--port 7801]

启动后访问 http://127.0.0.1:<port>

页面：
  /          首页
  /tests     测试面板（可点运行，实时状态）
  /docs      教程九篇
  /chat      浏览器对话
  /eval      评测看板
`);
    process.exit(0);
  }
}

const server = createAppServer({ port, host });

server.on("listening", () => {
  console.log("");
  console.log("Agent 内核 · 本地服务");
  console.log(`  http://${host}:${port}`);
  console.log("");
  console.log("  首页      /");
  console.log("  测试      /tests");
  console.log("  教程      /docs");
  console.log("  对话      /chat");
  console.log("  评测      /eval");
  console.log("");
  console.log("Ctrl+C 停止。");
  console.log("");
});

server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`端口 ${port} 已被占用。换一个：npm run ui -- --port ${port + 1}`);
    process.exit(1);
  }
  console.error(err);
  process.exit(1);
});

// 优雅退出，避免子进程变孤儿
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    console.log("\n正在关闭…");
    server.close(() => process.exit(0));
    // 兜底：2 秒后强制退出
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
