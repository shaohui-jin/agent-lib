/*
 * 测试面板前端。
 *
 * 用 fetch + ReadableStream 读 SSE，而不是 EventSource——
 * EventSource 只支持 GET，而运行测试需要 POST 带参数。
 */

const statusEl = document.getElementById("run-status");
const barEl = document.querySelector(".run-bar");
const labelEl = document.querySelector(".run-label");
const listEl = document.getElementById("live-checks");
const reportEl = document.getElementById("report-section");
const buttons = document.querySelectorAll("[data-run]");

/** 正在进行的运行；用于避免重复点击 */
let running = false;

for (const btn of buttons) {
  btn.addEventListener("click", () => {
    if (running) return;
    run(btn.dataset.run || "offline");
  });
}

async function run(mode) {
  running = true;
  for (const b of buttons) b.disabled = true;

  statusEl.classList.remove("hidden");
  listEl.innerHTML = "";
  reportEl.innerHTML = "";
  setProgress(0, "启动中…");

  const startedAt = Date.now();
  let total = 0;
  let done = 0;

  try {
    const response = await fetch("/api/tests/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode }),
    });

    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status}`);
    }

    for await (const ev of readSse(response.body)) {
      switch (ev.type) {
        case "start":
          setProgress(0, `模式：${ev.mode}`);
          break;

        case "check-start": {
          total += 1;
          rowFor(ev).classList.add("running");
          setProgress(done, `正在跑：${ev.name}`);
          break;
        }

        case "check-end": {
          done += 1;
          const row = rowFor(ev);
          row.classList.remove("running");
          row.classList.add(ev.passed ? "ok" : "fail");
          const badge = row.querySelector(".badge");
          if (badge) {
            badge.textContent = ev.passed ? "通过" : "失败";
            badge.className = `badge badge-${ev.passed ? "ok" : "fail"}`;
          }
          const ms = row.querySelector(".check-ms");
          if (ms) ms.textContent = `${(ev.ms / 1000).toFixed(1)}s`;
          if (!ev.passed && ev.detail) {
            const d = document.createElement("details");
            d.className = "fail-detail";
            d.innerHTML = `<summary>查看详情</summary><pre></pre>`;
            d.querySelector("pre").textContent = ev.detail;
            row.appendChild(d);
          }
          setProgress(done, `${done}/${total} 完成`);
          break;
        }

        case "summary":
          total = ev.total;
          setProgress(total, ev.offline ? "完成（离线）" : "完成（含联网）");
          break;

        case "done": {
          const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
          labelEl.textContent = `完成，用时 ${secs}s`;
          break;
        }

        case "log":
          if (ev.stream === "stderr" && ev.text.trim()) {
            console.warn("[run-tests stderr]", ev.text);
          }
          break;
      }
    }
  } catch (err) {
    labelEl.textContent = `失败：${err.message}`;
  } finally {
    running = false;
    for (const b of buttons) b.disabled = false;
    setTimeout(() => {
      statusEl.classList.add("hidden");
      // 重新拉一次，显示服务端已保存的报告
      location.reload();
    }, 900);
  }
}

/** 按 id 找到或创建一行 */
function rowFor(ev) {
  let row = document.getElementById(`check-${ev.id}`);
  if (row) return row;

  row = document.createElement("div");
  row.id = `check-${ev.id}`;
  row.className = "check-row";
  row.innerHTML = `
    <div class="check-head">
      <span class="check-name"></span>
      <span class="badge badge-info">等待</span>
      <span class="check-ms">—</span>
    </div>
    <div class="check-what"></div>`;
  row.querySelector(".check-name").textContent = ev.name || ev.id;
  row.querySelector(".check-what").textContent = ev.what || "";
  listEl.appendChild(row);
  return row;
}

function setProgress(done, text) {
  const pct = totalGuess() === 0 ? 0 : Math.round((done / totalGuess()) * 100);
  if (barEl) barEl.style.width = `${pct}%`;
  if (labelEl && text) labelEl.textContent = text;
}

let _totalGuess = 5;
function totalGuess() {
  return _totalGuess;
}

/**
 * 解析 SSE 流。
 *
 * fetch 的 body 是字节流，需要处理「一个 chunk 里有多条事件」
 * 和「一条事件被切在两个 chunk 之间」两种情形。
 */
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
