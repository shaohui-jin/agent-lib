/**
 * 生成会话索引：扫描 data/traces/ 下的 jsonl，写成 data/sessions.json。
 *
 * 这是「保存对话」的收口动作：对话正文本来就在 jsonl 里，这个脚本让
 * 「有哪些对话」变成可列出的一份清单。索引只存元数据，正文永远从
 * jsonl 读，避免同一内容存两处后分叉。
 *
 * 用法：
 *   node scripts/tools/build-index.ts
 *   node scripts/tools/build-index.ts --dir data/traces --out data/sessions.json
 */

import { buildIndex, writeIndex } from "../../src/trace/session-index.ts";

const argv = process.argv.slice(2);
let dir = "data/traces";
let out = "data/sessions.json";

for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--dir" && argv[i + 1]) dir = argv[++i]!;
  else if (argv[i] === "--out" && argv[i + 1]) out = argv[++i]!;
  else if (argv[i] === "--help" || argv[i] === "-h") {
    console.log("用法：node scripts/tools/build-index.ts [--dir data/traces] [--out data/sessions.json]");
    process.exit(0);
  }
}

const { index, warnings } = await buildIndex(dir);

for (const w of warnings) console.error(`警告：${w}`);

await writeIndex(index, out);

const total = index.sessions.length;
const invalid = index.sessions.filter((s) => !s.valid).length;
const totalTurns = index.sessions.reduce((n, s) => n + s.turns, 0);
const totalTools = index.sessions.reduce((n, s) => n + s.tools, 0);

console.log(`索引已写入 ${out}`);
console.log(`  会话 ${total} 个，共 ${totalTurns} 轮、${totalTools} 次工具调用`);
if (invalid > 0) {
  console.log(`  其中 ${invalid} 个会话存在不变量违规，页面上会标出`);
}

if (total > 0) {
  console.log("");
  for (const s of index.sessions.slice(0, 8)) {
    const mark = s.valid ? " " : "!";
    console.log(
      `  ${mark} ${s.id.padEnd(30)} ${String(s.turns).padStart(2)} 轮 ` +
        `${String(s.tools).padStart(2)} 工具  ${s.title}`,
    );
  }
  if (total > 8) console.log(`  …另有 ${total - 8} 个`);
}
