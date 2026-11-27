// 由 scripts/build-client.ts 从 web/render/markdown.ts 生成，请勿手改。
// 改渲染逻辑请改源码，然后运行 npm run build:client。
/**
 * 极简 markdown 渲染器。
 *
 * 为什么手写：教程有一万八千多字，但只用到有限的语法子集
 * （标题、代码块、表格、列表、引用、行内代码、粗体、链接）。
 * 引一个 markdown 库会带来几十个依赖，而这里只需 250 行可测代码。
 *
 * 支持的语法（按教程实际出现频次）：
 *   代码块 196 · 表格 81 行 · 无序列表 80 · 有序列表 42 · 引用 11 · mermaid 3
 *
 * 刻意不支持：HTML 内联、脚注、定义列表、嵌套引用、setext 标题。
 * 需要时再加，而不是提前实现。
 *
 * 安全前提：只渲染本仓库自己的文档，不做 HTML 转义之外的消毒。
 * 若将来渲染外部内容，必须先加白名单。
 */
const ENTITIES = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
};
/** HTML 转义。渲染前必须做，否则 `<T>` 这类泛型会被当标签 */
export function escapeHtml(text) {
    return text.replace(/[&<>"']/g, (c) => ENTITIES[c]);
}
/**
 * 行内格式：代码 > 粗体 > 斜体 > 链接。
 *
 * 顺序有意义：先处理行内代码并把它保护起来，否则代码里的 `*` 会被
 * 当成粗体标记——教程里大量出现 `**` 出现在代码中。
 */
function renderInline(text) {
    // 用占位符保护行内代码与其他已处理片段
    const placeholders = [];
    const protect = (html) => {
        placeholders.push(html);
        return `\u0000${placeholders.length - 1}\u0000`;
    };
    let out = text;
    // 行内代码（最优先，内部一律不解析）
    out = out.replace(/`([^`]+)`/g, (_m, code) => protect(`<code>${escapeHtml(code)}</code>`));
    // 图片（教程暂未使用，但保留以便加配图）
    out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt, src) => protect(`<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" loading="lazy">`));
    // 链接
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, href) => protect(`<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`));
    // 其余文本需要转义，再叠加强调标记
    out = escapeHtml(out);
    // 粗体先于斜体，否则 **x** 会被斜体规则吃掉一层
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
    // 还原占位符
    out = out.replace(/\u0000(\d+)\u0000/g, (_m, i) => placeholders[Number(i)]);
    return out;
}
/** 把标题文本转成锚点 id */
export function slugify(text, prefix = "") {
    const base = text
        .replace(/`/g, "")
        .trim()
        .toLowerCase()
        // 保留中日韩、字母数字、下划线、连字符、空白；其余转分隔
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");
    return prefix ? `${prefix}-${base}` : base || "section";
}
/**
 * 渲染 markdown。
 */
export function renderMarkdown(markdown, options = {}) {
    const { mermaid = "code", idPrefix = "" } = options;
    // 统一行尾并去掉 BOM
    const lines = markdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
    const html = [];
    const headings = [];
    const usedIds = new Map();
    let i = 0;
    /** 分配唯一 id（同名标题加序号） */
    const uniqueId = (text) => {
        const base = slugify(text, idPrefix);
        const n = usedIds.get(base) ?? 0;
        usedIds.set(base, n + 1);
        return n === 0 ? base : `${base}-${n}`;
    };
    while (i < lines.length) {
        const line = lines[i];
        // ---- 代码围栏 ----
        const fence = /^(\s*)```(\S*)\s*$/.exec(line);
        if (fence) {
            const indent = fence[1] ?? "";
            const lang = (fence[2] ?? "").toLowerCase();
            const body = [];
            i += 1;
            while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
                body.push(lines[i]);
                i += 1;
            }
            i += 1; // 跳过结束围栏
            const code = body.map((l) => (indent ? l.replace(new RegExp(`^${indent}`), "") : l)).join("\n");
            if (lang === "mermaid" && mermaid === "placeholder") {
                html.push(`<div class="diagram-placeholder"><p>图表见同目录的 SVG，或点击展开源码。</p>` +
                    `<details><summary>mermaid 源码</summary><pre class="code"><code>${escapeHtml(code)}</code></pre></details></div>`);
            }
            else {
                const langAttr = lang ? ` data-lang="${escapeHtml(lang)}"` : "";
                html.push(`<pre class="code"${langAttr}><code>${escapeHtml(code)}</code></pre>`);
            }
            continue;
        }
        // ---- 标题 ----
        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        if (heading) {
            const level = heading[1].length;
            const text = heading[2].trim();
            const id = uniqueId(text);
            headings.push({ level, text, id });
            html.push(`<h${level} id="${id}">${renderInline(text)}</h${level}>`);
            i += 1;
            continue;
        }
        // ---- 分隔线 ----
        if (/^\s*---+\s*$/.test(line)) {
            html.push("<hr>");
            i += 1;
            continue;
        }
        // ---- 表格 ----
        if (isTableStart(lines, i)) {
            const { table, next } = renderTable(lines, i);
            html.push(table);
            i = next;
            continue;
        }
        // ---- 引用块 ----
        if (/^>\s?/.test(line)) {
            const body = [];
            while (i < lines.length && /^>\s?/.test(lines[i])) {
                body.push(lines[i].replace(/^>\s?/, ""));
                i += 1;
            }
            html.push(`<blockquote>${renderInline(body.join(" "))}</blockquote>`);
            continue;
        }
        // ---- 列表 ----
        if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
            const { list, next } = renderList(lines, i);
            html.push(list);
            i = next;
            continue;
        }
        // ---- 空行 ----
        if (line.trim() === "") {
            i += 1;
            continue;
        }
        // ---- 段落（连续非空行合并） ----
        const para = [];
        while (i < lines.length && lines[i].trim() !== "" && !isBlockStart(lines, i)) {
            para.push(lines[i]);
            i += 1;
        }
        if (para.length > 0) {
            html.push(`<p>${renderInline(para.join(" "))}</p>`);
        }
    }
    return { html: html.join("\n"), headings };
}
/** 判断某行是否是块级结构的起始（用于段落边界） */
function isBlockStart(lines, i) {
    const line = lines[i];
    return (/^(\s*)```/.test(line) ||
        /^#{1,6}\s/.test(line) ||
        /^\s*---+\s*$/.test(line) ||
        /^>\s?/.test(line) ||
        /^\s*[-*+]\s+/.test(line) ||
        /^\s*\d+\.\s+/.test(line) ||
        isTableStart(lines, i));
}
/** 表格：至少两行，第二行是 |---|---| 形式 */
function isTableStart(lines, i) {
    const head = lines[i];
    const sep = lines[i + 1];
    if (!head || !sep)
        return false;
    // 表头必须看起来像一行表格：有竖线，或至少两列被竖线分隔
    if (!head.includes("|"))
        return false;
    /*
     * 分隔行判定：允许首尾竖线省略，例如
     *   | --- | --- |
     *   --- | ---
     * 所以不能只匹配「以 | 开头」。要求整行只由 | - : 空格组成，
     * 且至少有一个 -。
     */
    const t = sep.trim();
    if (!/^\|?[\s:|-]+\|?$/.test(t))
        return false;
    if (!t.includes("-"))
        return false;
    // 表头与分隔行的列数应一致（宽松：至少 1 列有内容）
    return splitRow(head).length >= 1 && splitRow(sep).length >= 1;
}
function renderTable(lines, start) {
    const headCells = splitRow(lines[start]);
    let i = start + 2; // 跳过表头与分隔行
    const rows = [];
    while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(splitRow(lines[i]));
        i += 1;
    }
    const thead = headCells.map((c) => `<th>${renderInline(c)}</th>`).join("");
    const tbody = rows
        .map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join("")}</tr>`)
        .join("");
    return {
        table: `<table class="md-table"><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table>`,
        next: i,
    };
}
/** 拆表格行：去掉首尾竖线后按 | 切分 */
function splitRow(line) {
    let t = line.trim();
    if (t.startsWith("|"))
        t = t.slice(1);
    if (t.endsWith("|"))
        t = t.slice(0, -1);
    // 支持转义的 \| 不切分
    const cells = [];
    let buf = "";
    for (let k = 0; k < t.length; k += 1) {
        const ch = t[k];
        if (ch === "\\" && t[k + 1] === "|") {
            buf += "|";
            k += 1;
            continue;
        }
        if (ch === "|") {
            cells.push(buf.trim());
            buf = "";
            continue;
        }
        buf += ch;
    }
    cells.push(buf.trim());
    return cells;
}
/**
 * 列表。
 *
 * 支持一层嵌套。实现上先收集「项 + 它下面更深的行」，再统一渲染，
 * 避免边扫边拼导致第一项被吞。
 */
function renderList(lines, start) {
    const first = lines[start];
    const ordered = /^\s*\d+\.\s+/.test(first);
    const tag = ordered ? "ol" : "ul";
    /** 每项：文本 + 其下的嵌套行 */
    const items = [];
    let i = start;
    while (i < lines.length) {
        const line = lines[i];
        const itemMatch = ordered
            ? /^(\s*)\d+\.\s+(.*)$/.exec(line)
            : /^(\s*)[-*+]\s+(.*)$/.exec(line);
        // 不是列表项就结束
        if (!itemMatch)
            break;
        const indent = itemMatch[1].length;
        const content = itemMatch[2];
        // 顶层项（缩进 < 2）开启新的一项
        if (indent < 2) {
            const item = { text: content, nested: [] };
            i += 1;
            // 收集该项的续行与嵌套项
            while (i < lines.length) {
                const l = lines[i];
                if (l.trim() === "")
                    break;
                const deeper = /^(\s+)(?:[-*+]|\d+\.)\s+(.*)$/.exec(l);
                if (deeper && deeper[1].length >= 2) {
                    item.nested.push(deeper[2]);
                    i += 1;
                    continue;
                }
                // 缩进续写（非列表）
                if (/^\s{2,}\S/.test(l) && !isBlockStart(lines, i)) {
                    item.text += ` ${l.trim()}`;
                    i += 1;
                    continue;
                }
                break;
            }
            items.push(item);
            continue;
        }
        // 缩进 >= 2 但还没归入任何项：说明列表从嵌套层开始，按嵌套处理
        // 归到最近一个顶层项；若没有，则当成新的一项（容错）
        if (items.length === 0) {
            items.push({ text: content, nested: [] });
        }
        else {
            items[items.length - 1].nested.push(content);
        }
        i += 1;
    }
    const rendered = items
        .map((item) => {
        const nested = item.nested.length > 0
            ? `<ul>${item.nested.map((n) => `<li>${renderInline(n)}</li>`).join("")}</ul>`
            : "";
        return `<li>${renderInline(item.text)}${nested}</li>`;
    })
        .join("");
    return { list: `<${tag}>${rendered}</${tag}>`, next: i };
}
