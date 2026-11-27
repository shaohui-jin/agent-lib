/*
 * 评测看板前端。
 *
 * 20 条用例 × 真实模型可能跑几分钟，所以必须有：
 * 逐条进度、当前用例名、可中断。
 */

const statusEl = document.getElementById("eval-status");
const barEl = document.querySelector(".run-bar");
const labelEl = document.querySelector(".run-label");
const casesEl = document.getElementById("eval-cases");
const reportEl = document.getElementById("eval-report");
const buttons = document.querySelectorAll("[data-eval]");
const stopBtn = document.getElementById("eval-stop");

let running = false;
/** 用于中断：AbortController 会让 fetch 断开，服务端随之杀子进程 */
let controller = null;

for (const btn of buttons) {
  btn.addEventListener("click", () => {
    if (running) return;
    runEval(btn.dataset.eval || "all");
  });
}

stopBtn?.addEventListener("click", () => {
  if (!controller) return;
  controller.abort();
  labelEl.textContent = "已中断";
  finish();
});

async function runEval(only) {
  running = true;
  controller = new AbortController();
  for (const b of buttons) b.disabled = true;

  statusEl.classList.remove("hidden");
  casesEl.innerHTML = "";
  reportEl.innerHTML = "";
  barEl.style.width = "0%";
  labelEl.textContent = "启动中…";

  let total = 0;

  try {
    const response = await fetch("/api/eval/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ only }),
      signal: controller.signal,
    });

    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);

    for await (const ev of readSse(response.body)) {
      switch (ev.type) {
        case "start":
          labelEl.textContent = `用例范围：${ev.only}`;
          break;

        case "case": {
          total = ev.total;
          addCaseRow(ev);
          const pct = Math.round((ev.done / ev.total) * 100);
          barEl.style.width = `${pct}%`;
          labelEl.textContent = `${ev.done}/${ev.total} 完成 · ${ev.passed ? "通过" : "失败"} ${ev.id}`;
          break;
        }

        case "log":
          if (/错误|失败|Error/i.test(ev.text) && ev.text.trim()) {
            console.warn("[eval]", ev.text);
          }
          break;

        case "done":
          barEl.style.width = "100%";
          labelEl.textContent = `完成，退出码 ${ev.code}`;
          break;
      }
    }
  } catch (err) {
    if (err.name === "AbortError") {
      labelEl.textContent = "已中断";
    } else {
      labelEl.textContent = `失败：${err.message}`;
    }
  } finally {
    finish();
    setTimeout(() => {
      statusEl.classList.add("hidden");
      location.reload();
    }, 1200);
  }
}

function finish() {
  running = false;
  controller = null;
  for (const b of buttons) b.disabled = false;
}

function addCaseRow(ev) {
  const row = document.createElement("div");
  row.className = `check-row ${ev.passed ? "ok" : "fail"}`;
  row.innerHTML = `
    <div class="check-head">
      <span class="check-name"></span>
      <span class="badge badge-${ev.passed ? "ok" : "fail"}">${ev.passed ? "通过" : "失败"}</span>
      <span class="check-ms">${(ev.ms / 1000).toFixed(1)}s</span>
    </div>
    ${ev.detail ? `<div class="check-what"></div>` : ""}`;
  row.querySelector(".check-name").textContent = ev.id;
  const what = row.querySelector(".check-what");
  if (what) what.textContent = ev.detail;
  casesEl.appendChild(row);
}

/* ---------- SSE 解析（与其它脚本同逻辑） ---------- */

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
