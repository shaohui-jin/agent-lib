/**
 * 会话正文渲染：本地服务与静态站共用。
 *
 * 抽出来是因为两处都要渲染同一段对话。各写一份必然分叉——
 * 改了本地页忘了改静态页，是最常见的不一致来源。
 *
 * 链接前缀通过参数注入，这样静态站能带上部署子路径（如 /agent-lib）。
 */

import type { SessionEvent } from "../../src/trace/events.ts";
import type { SessionMeta } from "../../src/trace/session-index.ts";
import type { Message } from "../../src/core/messages.ts";
import { renderMarkdown } from "./markdown.ts";

export interface SessionRenderDeps {
  /** 链接前缀函数，本地站返回 ""，静态站返回 "/repo-name" */
  href: (path: string) => string;
  deriveMessages: (events: readonly SessionEvent[]) => Message[];
  validate: (events: readonly SessionEvent[]) => { rule: string; message: string }[];
}

function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

function textOf(m: Message): string {
  const c = (m as { content: unknown }).content;
  return typeof c === "string" ? c : JSON.stringify(c);
}

/** 生成会话页正文（不含 <html> 外壳） */
export function renderSessionPageBody(
  meta: SessionMeta,
  events: readonly SessionEvent[],
  deps: SessionRenderDeps,
): string {
  const messages = deps.deriveMessages(events);
  const violations = deps.validate(events);

  const bubbles = messages
    .map((m) => {
      if (m.role === "user") {
        return `<div class="msg msg-user"><div class="msg-role">你</div><div class="msg-body">${esc(textOf(m))}</div></div>`;
      }
      if (m.role === "assistant") {
        const calls = (m.toolCalls ?? [])
          .map(
            (c) =>
              `<div class="tool-inline"><span class="tool-name">→ ${esc(c.name)}</span><code>${esc(c.arguments)}</code></div>`,
          )
          .join("");
        const text = m.content
          ? `<div class="msg-body markdown">${renderMarkdown(m.content).html}</div>`
          : "";
        if (!text && !calls) return "";
        return `<div class="msg msg-assistant"><div class="msg-role">Agent</div>${text}${calls}</div>`;
      }
      if (m.role === "tool") {
        return `<div class="msg msg-tool"><div class="msg-role">工具结果</div><pre>${esc(m.content)}</pre></div>`;
      }
      return "";
    })
    .join("");

  const results = events.filter(
    (e): e is Extract<SessionEvent, { t: "tool/result" }> => e.t === "tool/result",
  );

  const toolDetail =
    results.length === 0
      ? ""
      : `<section class="tool-table">
  <h2>工具执行明细</h2>
  <table class="md-table">
    <thead><tr><th>状态</th><th>耗时</th><th>输出</th></tr></thead>
    <tbody>
      ${results
        .map(
          (r) =>
            `<tr><td>${r.ok ? '<span class="badge badge-ok">成功</span>' : '<span class="badge badge-fail">失败</span>'}</td>
             <td>${r.ms}ms</td>
             <td><pre class="inline-pre">${esc(r.output.slice(0, 400))}</pre></td></tr>`,
        )
        .join("")}
    </tbody>
  </table>
</section>`;

  const validBadge =
    violations.length === 0
      ? '<span class="badge badge-ok">不变量全部通过</span>'
      : `<span class="badge badge-fail">${violations.length} 处违规</span>`;

  return `<h1>${esc(meta.title)}</h1>
<div class="session-stats">
  <span>${meta.turns} 轮</span>
  <span>${meta.tools} 次工具调用${meta.toolFailures > 0 ? `（${meta.toolFailures} 次失败）` : ""}</span>
  <span>${meta.tokens} tokens</span>
  <span>${(meta.durationMs / 1000).toFixed(1)}s</span>
  <span>${esc(meta.models.join(", ") || "未知模型")}</span>
  ${validBadge}
</div>
<p class="note">
  本页内容由事件日志投影得出，不是另存的聊天记录。
  同一份 <code>.jsonl</code> 既用于重放，也是模型看到的上下文来源。
</p>
<div class="chat-log">${bubbles}</div>
${toolDetail}
<p><a href="${deps.href("/sessions/index.html")}">← 所有对话</a></p>`;
}
