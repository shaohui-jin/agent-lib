/*
 * 浏览器对话前端。
 *
 * 每次请求带 sessionId，服务端按它隔离 Agent 实例——
 * 多标签共用一个是会串话的。
 *
 * 用 <script type="module"> 加载，才能 import 编译好的 markdown 渲染器。
 */

import { renderMarkdown } from "/static/markdown.mjs";

const logEl = document.getElementById("chat-log");
const formEl = document.getElementById("chat-form");
const inputEl = document.getElementById("chat-text");
const toolEl = document.getElementById("tool-log");
const statsEl = document.getElementById("run-stats");
const newBtn = document.getElementById("new-session");

/** 会话 id 存 sessionStorage，刷新不换会话 */
let sessionId = sessionStorage.getItem("agent-session") || newSessionId();
sessionStorage.setItem("agent-session", sessionId);

let busy = false;

newBtn?.addEventListener("click", () => {
  sessionId = newSessionId();
  sessionStorage.setItem("agent-session", sessionId);
  logEl.innerHTML = `<div class="empty"><p class="empty-title">新会话</p><p class="empty-hint">之前的对话仍在 data/traces 里。</p></div>`;
  toolEl.innerHTML = `<p class="dim">暂无</p>`;
  statsEl.textContent = "—";
  inputEl?.focus();
});

formEl?.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = (inputEl?.value || "").trim();
  if (!text || busy) return;
  inputEl.value = "";
  send(text);
});

async function send(text) {
  busy = true;
  clearEmpty();
  appendUser(text);
  toolEl.innerHTML = "";
  statsEl.textContent = "运行中…";

  let assistantBuf = "";
  let assistantEl = null;
  let tools = 0;
  /**
   * 思考过程的累积缓冲区。
   *
   * reasoning 是逐块推送的，若每块都 appendSystem 会出现
   * 「思考：用」「思考：户」「思考：想」这种碎片。累积后在
   * 进入下一阶段（step 变化 / 开始输出正文 / 完成）时才显示一次。
   */
  let reasoningBuf = "";
  let reasoningEl = null;

  const flushReasoning = () => {
    if (reasoningBuf === "") return;
    const text = truncate(reasoningBuf, 400);
    if (reasoningEl) {
      reasoningEl.textContent = `思考：${text}`;
    } else {
      reasoningEl = appendSystem(`思考：${text}`, "reasoning");
    }
    reasoningBuf = "";
  };

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: text, sessionId }),
    });

    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);

    for await (const ev of readSse(response.body)) {
      switch (ev.type) {
        case "session":
          if (ev.fresh) console.info("新会话已创建");
          break;

        case "step":
          flushReasoning();
          appendSystem(`第 ${ev.step} 步`);
          // 一轮里可能有「工具调用前的说明 + 工具调用后的答案」两段文字，
          // 换步时清空累积，让下一段文字新建气泡
          assistantBuf = "";
          assistantEl = null;
          reasoningEl = null;
          break;

        case "reasoning":
          reasoningBuf += ev.text;
          break;

        // ---- 流式增量：累积后转 html ----
        case "text": {
          flushReasoning();
          if (!assistantEl) assistantEl = appendAssistant();
          assistantBuf += ev.text;
          // 每次增量都重新渲染。未闭合的 ** 或代码块会短暂显示原文，
          // 下一块到达后自动修正——这是 md 的固有行为，不做特殊处理。
          assistantEl.querySelector(".msg-body").innerHTML =
            renderMarkdown(assistantBuf).html;
          scrollDown();
          break;
        }

        case "tool-call":
          tools += 1;
          addToolCard(ev.callId, ev.name, ev.args);
          break;

        case "tool-result":
          updateToolCard(ev.callId, ev.ok, ev.ms, ev.output);
          break;

        case "llm-error":
          appendSystem(`模型出错：${ev.message}`, "error");
          break;

        case "done":
          flushReasoning();
          // 服务端没推送增量文本时，用最终文本兜底
          if (!assistantEl && ev.text) {
            assistantEl = appendAssistant();
            assistantEl.querySelector(".msg-body").innerHTML =
              renderMarkdown(ev.text).html;
          }
          statsEl.innerHTML = `${ev.steps} 步 · ${ev.tools} 次工具 · ${ev.tokens} tokens<br><span class="dim">${escapeHtml(ev.reason)}</span>`;
          break;

        case "error":
          appendSystem(`失败：${ev.message}`, "error");
          break;
      }
    }
  } catch (err) {
    appendSystem(`请求失败：${err.message}`, "error");
  } finally {
    busy = false;
  }
}

/* ---------- DOM 辅助 ---------- */

function clearEmpty() {
  const empty = logEl.querySelector(".empty");
  if (empty) empty.remove();
}

function appendUser(text) {
  const el = document.createElement("div");
  el.className = "msg msg-user";
  el.innerHTML = `<div class="msg-role">你</div><div class="msg-body"></div>`;
  el.querySelector(".msg-body").textContent = text;
  logEl.appendChild(el);
  scrollDown();
}

function appendAssistant(text = "") {
  const el = document.createElement("div");
  el.className = "msg msg-assistant";
  el.innerHTML = `<div class="msg-role">Agent</div><div class="msg-body markdown"></div>`;
  if (text) el.querySelector(".msg-body").textContent = text;
  logEl.appendChild(el);
  scrollDown();
  return el;
}

function appendSystem(text, kind = "info") {
  const el = document.createElement("div");
  el.className = "dim";
  el.style.paddingLeft = "8px";
  el.style.fontSize = "13px";
  if (kind === "error") el.style.color = "var(--fail)";
  if (kind === "reasoning") el.style.opacity = "0.75";
  el.textContent = text;
  logEl.appendChild(el);
  scrollDown();
  return el;
}

function addToolCard(callId, name, args) {
  const el = document.createElement("div");
  el.className = "tool-card";
  el.id = `tool-${callId}`;
  el.innerHTML = `<div class="tool-name">→ ${escapeHtml(name)}</div>
    <div class="tool-args"><code></code></div>
    <div class="tool-result dim">执行中…</div>`;
  el.querySelector("code").textContent = typeof args === "string" ? args : JSON.stringify(args);
  toolEl.appendChild(el);
}

function updateToolCard(callId, ok, ms, output) {
  const el = document.getElementById(`tool-${callId}`);
  if (!el) return;
  el.classList.add(ok ? "ok" : "fail");
  const r = el.querySelector(".tool-result");
  r.textContent = `${ok ? "✓" : "✗"} ${ms}ms  ${truncate(output, 400)}`;
  if (!ok) r.style.color = "var(--fail)";
}

function scrollDown() {
  logEl.scrollTop = logEl.scrollHeight;
}

function truncate(text, max) {
  const t = String(text).replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

function newSessionId() {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/* ---------- SSE 解析（与 tests.js 同逻辑） ---------- */

async function* readSse(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });

    let idx;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of raw.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        try {
          yield JSON.parse(line.slice(6));
        } catch {
          /* 忽略坏帧 */
        }
      }
    }
  }
}
