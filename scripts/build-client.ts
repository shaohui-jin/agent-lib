/**
 * 把 markdown 渲染器编译成浏览器可加载的 ESM。
 *
 *   node scripts/build-client.ts
 *   → web/static/markdown.mjs
 *
 * 为什么不重写一份浏览器版：两份实现必然分叉，而 markdown 解析是
 * 最容易在细节上分叉的地方（未闭合标记、表格列数、转义规则）。
 * 复用同一份源码，38 条测试才真正对新旧两端都有效。
 *
 * 产物**提交进仓库**，这样启动服务不需要先构建；同时也能在 diff 里
 * 看到浏览器端代码的变化。
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const exec = promisify(execFile);

const SRC = "web/render/markdown.ts";
const OUT = "web/static/markdown.mjs";
const TMP_DIR = ".tmp-client-build";

console.log(`编译 ${SRC} → ${OUT}`);

await rm(TMP_DIR, { recursive: true, force: true });

/*
 * 用 tsc 单独编译这一个文件。
 *
 * 关键参数：
 * - module esnext + target es2022：浏览器原生支持
 * - 不带 moduleResolution nodenext，避免要求 .ts 后缀
 * - 输出到临时目录再搬运：tsc 会自己建目录结构
 */
try {
  await exec(
    process.execPath,
    [
      "node_modules/typescript/bin/tsc",
      SRC,
      "--outDir",
      TMP_DIR,
      "--module",
      "esnext",
      "--target",
      "es2022",
      "--moduleResolution",
      "bundler",
      "--strict",
      "--skipLibCheck",
      // 只编译这一个文件，不连带整个项目
      "--noEmitOnError",
    ],
    { cwd: process.cwd() },
  );
} catch (err) {
  const e = err as { stdout?: string; stderr?: string; message?: string };
  console.error("编译失败：");
  console.error(e.stdout ?? "");
  console.error(e.stderr ?? e.message ?? "");
  process.exit(1);
}

// tsc 会把 web/render/markdown.ts 输出成 .tmp-client-build/render/markdown.js
// 或 .tmp-client-build/markdown.js，视 rootDir 推断而定。两种都找一下。
const candidates = [
  `${TMP_DIR}/render/markdown.js`,
  `${TMP_DIR}/markdown.js`,
  `${TMP_DIR}/web/render/markdown.js`,
];

let compiled: string | undefined;
for (const p of candidates) {
  try {
    compiled = await readFile(p, "utf8");
    break;
  } catch {
    // 试下一个
  }
}

if (compiled === undefined) {
  console.error(`找不到编译产物，试过：\n  ${candidates.join("\n  ")}`);
  process.exit(1);
}

/*
 * 输出成浏览器可用形态：
 * - 保留 ESM export（浏览器原生 import 支持）
 * - 加一行文件头，说明这是生成产物、不要手改
 */
const header = `// 由 scripts/build-client.ts 从 ${SRC} 生成，请勿手改。
// 改渲染逻辑请改源码，然后运行 npm run build:client。
`;

await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, header + compiled, "utf8");

await rm(TMP_DIR, { recursive: true, force: true });

const size = (await readFile(OUT, "utf8")).length;
console.log(`完成：${OUT}（${(size / 1024).toFixed(1)} KB）`);
