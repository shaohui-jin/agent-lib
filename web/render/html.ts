/**
 * 页面布局：所有页面共用的 HTML 外壳。
 *
 * 抽出来是为了让导航、主题、字体在一处定义——四个页面各写一遍
 * 会出现「换个导航要改四处」的问题。
 */

export interface PageMeta {
  title: string;
  /** 当前激活的导航项 */
  active?: "home" | "tests" | "docs" | "chat" | "eval";
  /** 副标题，显示在标题下方 */
  subtitle?: string;
}

const NAV: { key: NonNullable<PageMeta["active"]>; href: string; label: string }[] = [
  { key: "home", href: "/", label: "首页" },
  { key: "tests", href: "/tests", label: "测试" },
  { key: "docs", href: "/docs", label: "教程" },
  { key: "chat", href: "/chat", label: "对话" },
  { key: "eval", href: "/eval", label: "评测" },
];

/** 完整页面 */
export function layout(meta: PageMeta, bodyHtml: string, headExtra = ""): string {
  const nav = NAV.map(
    (n) =>
      `<a href="${n.href}" class="${n.key === meta.active ? "active" : ""}">${n.label}</a>`,
  ).join("");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeAttr(meta.title)} · Agent 内核</title>
<link rel="stylesheet" href="/static/app.css">
${headExtra}
</head>
<body>
<header class="topbar">
  <a class="brand" href="/">Agent 内核</a>
  <nav class="nav">${nav}</nav>
</header>
<main class="page">
${meta.subtitle ? `<p class="subtitle">${escapeAttr(meta.subtitle)}</p>` : ""}
${bodyHtml}
</main>
<footer class="footer">
  <span>零依赖 TypeScript Agent 内核 · 本地服务只监听 127.0.0.1</span>
</footer>
</body>
</html>`;
}

/** 最小 HTML 转义，用于插值到属性与文本 */
export function escapeAttr(text: string): string {
  return text.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

/** 简单的状态徽标 */
export function badge(text: string, kind: "ok" | "fail" | "warn" | "info" = "info"): string {
  return `<span class="badge badge-${kind}">${escapeAttr(text)}</span>`;
}

/** 空状态提示 */
export function emptyState(title: string, hint: string): string {
  return `<div class="empty"><p class="empty-title">${escapeAttr(title)}</p><p class="empty-hint">${escapeAttr(hint)}</p></div>`;
}
