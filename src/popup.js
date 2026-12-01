// SPDX-License-Identifier: GPL-3.0-or-later
const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

let tabId = null;
let minInterval = 15;
let maxCheckDelay = 300;
let defaultCheckDelay = 1;
let lastState = null;
let initialized = false;

const send = (msg) => api.runtime.sendMessage({ tabId, ...msg });

function intervalSec() {
  return Math.round(Number($("interval").value) * Number($("unit").value));
}

function checkDelaySec() {
  const v = $("checkDelay").value.trim();
  return v === "" ? defaultCheckDelay : Math.round(Number(v));
}

function setIntervalFields(sec) {
  let unit = 1;
  if (sec % 3600 === 0) unit = 3600;
  else if (sec % 60 === 0) unit = 60;
  $("unit").value = String(unit);
  $("interval").value = String(sec / unit);
}

function showError(text) {
  $("error").hidden = !text;
  $("error").textContent = text || "";
}

function ago(ts) {
  if (!ts) return "";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s ago`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ago`;
}

function inSec(ts) {
  if (!ts) return "";
  const s = Math.max(0, Math.round((ts - Date.now()) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function snippet(text, start, end) {
  // Show context around [start, end) with the changed part highlighted.
  const frag = document.createDocumentFragment();
  const from = Math.max(0, start - 60);
  const to = Math.min(text.length, end + 60);
  frag.append((from > 0 ? "…" : "") + text.slice(from, start));
  const m = document.createElement("mark");
  m.textContent = text.slice(start, end) || "∅";
  frag.append(m, text.slice(end, to) + (to < text.length ? "…" : ""));
  return frag;
}

function renderDiff(before, after) {
  const box = $("diff");
  box.replaceChildren();
  before = before ?? "";
  after = after ?? "";
  let p = 0;
  while (p < before.length && p < after.length && before[p] === after[p]) p++;
  let s = 0;
  while (
    s < before.length - p &&
    s < after.length - p &&
    before[before.length - 1 - s] === after[after.length - 1 - s]
  ) s++;
  const b = document.createElement("div");
  const a = document.createElement("div");
  b.append(Object.assign(document.createElement("b"), { textContent: "Before: " }), snippet(before, p, before.length - s));
  a.append(Object.assign(document.createElement("b"), { textContent: "After: " }), snippet(after, p, after.length - s));
  box.append(b, a);
}

function render(res) {
  const st = res.state;
  minInterval = res.minInterval ?? 15;
  maxCheckDelay = res.maxCheckDelay ?? 300;
  defaultCheckDelay = res.defaultCheckDelay ?? 1;
  $("intervalHint").textContent = `Minimum ${minInterval} seconds.`;

  if (!initialized) {
    $("selector").value = st.selector || "";
    setIntervalFields(st.intervalSec || 60);
    const delay = st.checkDelaySec ?? defaultCheckDelay;
    $("checkDelay").value = String(delay);
    // Collapsed by default, but don't hide a setting that was changed.
    $("advanced").open = delay !== defaultCheckDelay;
    initialized = true;
  } else if (document.activeElement !== $("selector") && st.selector !== $("selector").value && st.status !== "idle") {
    $("selector").value = st.selector;
  }

  const pill = $("status");
  pill.className = "pill " + st.status;
  pill.textContent = { idle: "Idle", running: "Watching", alarm: "Changed!" }[st.status];

  const running = st.status === "running";
  const alarming = st.status === "alarm";
  $("go").hidden = running;
  $("go").textContent = alarming ? "Dismiss & restart" : "Go";
  $("stop").hidden = !running;
  for (const id of ["selector", "pick", "interval", "unit", "checkDelay", "test"]) $(id).disabled = running;

  $("alarm").hidden = !alarming;
  if (alarming) {
    $("alarmReason").textContent = st.reason || "Content changed";
    if (!lastState || lastState.alarmAt !== st.alarmAt) renderDiff(st.baseline, st.current);
  }

  const info = [];
  if (running) {
    info.push(`Check #${st.checks} — last ${ago(st.lastCheck)}`);
    if (st.checkAt) info.push(`page loaded, checking in ${inSec(st.checkAt)}`);
    else if (st.nextAt) info.push(`next refresh in ${inSec(st.nextAt)}`);
  } else if (alarming) {
    info.push(`Changed ${ago(st.alarmAt)} after ${st.checks} check${st.checks === 1 ? "" : "s"}. Dismiss to stop the sound; your settings are kept.`);
  }
  $("info").textContent = info.join(" · ");
  if (st.lastError && st.status !== "alarm") showError(st.lastError);
  else if (running) showError("");

  const others = res.others ?? [];
  $("others").hidden = !others.length;
  $("othersList").replaceChildren(
    ...others.map((o) => {
      const li = document.createElement("li");
      const pillEl = document.createElement("span");
      pillEl.className = "pill " + o.status;
      pillEl.textContent = o.status === "alarm" ? "Changed!" : "Watching";
      const a = document.createElement("a");
      a.textContent = o.title;
      a.title = o.title;
      a.addEventListener("click", async () => {
        await send({ type: "focusTab", tabId: o.tabId, windowId: o.windowId });
        window.close();
      });
      li.append(pillEl, a);
      return li;
    })
  );

  lastState = st;
}

async function refresh() {
  const res = await send({ type: "getState" });
  if (res?.state) render(res);
}

let saveTimer = null;
function saveConfig() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => send({ type: "setConfig", selector: $("selector").value.trim(), intervalSec: intervalSec(), checkDelaySec: checkDelaySec() }), 200);
}

async function test() {
  const selector = $("selector").value.trim();
  $("preview").hidden = true;
  if (!selector) {
    $("testResult").textContent = "Enter a selector first.";
    return;
  }
  $("testResult").textContent = "Testing…";
  const r = await send({ type: "test", selector });
  if (r?.error) {
    $("testResult").textContent = r.error;
  } else if (!r?.found) {
    $("testResult").textContent = "No matching element on this page.";
  } else {
    $("testResult").textContent = `${r.count} element${r.count === 1 ? "" : "s"} matched, ${r.text.length} chars.`;
    $("preview").hidden = false;
    $("preview").textContent = r.text.slice(0, 600) + (r.text.length > 600 ? "…" : "") || "(no text)";
  }
}

async function go() {
  showError("");
  const sec = intervalSec();
  if (!Number.isFinite(sec) || sec < minInterval) {
    showError(`The refresh interval must be at least ${minInterval} seconds.`);
    return;
  }
  const delay = checkDelaySec();
  if (!Number.isFinite(delay) || delay < 0 || delay > maxCheckDelay) {
    $("advanced").open = true;
    showError(`The check delay must be between 0 and ${maxCheckDelay} seconds.`);
    return;
  }
  $("go").disabled = true;
  const r = await send({ type: "start", selector: $("selector").value.trim(), intervalSec: sec, checkDelaySec: delay });
  $("go").disabled = false;
  if (r?.error) showError(r.error);
  await refresh();
}

async function init() {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id ?? null;

  const url = tab?.url ?? "";
  if (!/^(https?|file):/i.test(url)) {
    $("unsupported").hidden = false;
    $("unsupported").textContent = "This page can't be watched. Open a regular website (http/https) and try again.";
    $("form").hidden = true;
  }

  try {
    const ok = await api.permissions.contains({ origins: ["<all_urls>"] });
    $("permission").hidden = ok;
  } catch {}

  $("grant").addEventListener("click", async () => {
    const ok = await api.permissions.request({ origins: ["<all_urls>"] });
    $("permission").hidden = ok;
  });
  $("selector").addEventListener("input", saveConfig);
  $("interval").addEventListener("input", saveConfig);
  $("unit").addEventListener("change", saveConfig);
  $("checkDelay").addEventListener("input", saveConfig);
  $("selector").addEventListener("keydown", (e) => e.key === "Enter" && go());
  $("test").addEventListener("click", test);
  $("pick").addEventListener("click", async () => {
    const r = await send({ type: "startPicker" });
    if (r?.error) showError(r.error);
    else window.close();
  });
  $("go").addEventListener("click", go);
  $("stop").addEventListener("click", async () => {
    await send({ type: "stop" });
    await refresh();
  });
  $("dismiss").addEventListener("click", async () => {
    await send({ type: "dismiss" });
    await refresh();
  });

  await refresh();
  setInterval(refresh, 1000);
}

init();
