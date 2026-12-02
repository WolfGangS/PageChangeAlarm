// SPDX-License-Identifier: GPL-3.0-or-later
const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

let tabId = null;
let minInterval = 15;
let maxCheckDelay = 300;
let defaultCheckDelay = 1;
let maxSelectors = 20;
let lastState = null;
let initialized = false;
let running = false;

const send = (msg) => api.runtime.sendMessage({ tabId, ...msg });

// ---------------------------------------------------------------------------
// Watched element rows (one per selector, each with its own Pick and Test)

let rows = [];

function selectorsFromUI() {
  return rows.map((r) => r.input.value.trim());
}

function addRow(value = "", focus = false) {
  const root = $("watchTpl").content.firstElementChild.cloneNode(true);
  const q = (sel) => root.querySelector(sel);
  const row = {
    root,
    label: q(".watch-label"),
    tag: q(".tag"),
    remove: q(".remove"),
    input: q(".sel"),
    pick: q(".pick"),
    result: q(".test-result"),
    preview: q(".preview"),
    seq: 0, // bumped per preview request; stale responses are ignored
    timer: null,
  };
  row.input.value = value;
  row.input.addEventListener("input", () => {
    row.root.classList.remove("invalid");
    saveConfig();
    // Live preview once typing pauses.
    clearTimeout(row.timer);
    row.seq++; // anything in flight for this row is now stale
    row.root.classList.add("pending"); // fade the old result until the new one arrives
    row.timer = setTimeout(() => {
      row.timer = null;
      previewRows([row]);
    }, 300);
  });
  row.input.addEventListener("keydown", (e) => e.key === "Enter" && go());
  row.pick.addEventListener("click", () => pick(row));
  row.remove.addEventListener("click", () => removeRow(row));
  $("watchList").append(root);
  rows.push(row);
  updateRows();
  if (focus) row.input.focus();
  return row;
}

function removeRow(row) {
  rows = rows.filter((r) => r !== row);
  row.root.remove();
  if (!rows.length) addRow();
  updateRows();
  saveNow();
}

function buildRows(selectors) {
  $("watchList").replaceChildren();
  rows = [];
  for (const sel of selectors?.length ? selectors : [""]) addRow(sel);
  previewRows(rows);
}

function updateRows() {
  const single = rows.length === 1;
  rows.forEach((r, i) => {
    r.input.id = `sel-${i}`;
    r.label.htmlFor = r.input.id;
    r.label.textContent = single ? "Element to watch" : `Element ${i + 1}`;
    r.remove.hidden = single || running;
    for (const el of [r.input, r.pick, r.remove]) el.disabled = running;
  });
  $("add").hidden = running || rows.length >= maxSelectors;
}

// ---------------------------------------------------------------------------
// Helpers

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

function diffBlock(before, after) {
  const box = document.createDocumentFragment();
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
  return box;
}

// One before/after block per changed element.
function renderDiffs(st) {
  const box = $("diff");
  box.replaceChildren();
  const multi = (st.selectors?.length ?? 0) > 1;
  for (const i of st.changed ?? []) {
    const item = document.createElement("div");
    item.className = "diff-item";
    if (multi) item.append(Object.assign(document.createElement("h3"), { textContent: `Element ${i + 1}` }));
    const after = st.current?.[i] ?? "";
    if (after === "" && (st.missing?.[i] ?? 0) >= 2) item.append("No longer on the page.");
    else item.append(diffBlock(st.baseline?.[i], after));
    box.append(item);
  }
}

// ---------------------------------------------------------------------------
// Rendering

function render(res) {
  const st = res.state;
  minInterval = res.minInterval ?? 15;
  maxCheckDelay = res.maxCheckDelay ?? 300;
  defaultCheckDelay = res.defaultCheckDelay ?? 1;
  maxSelectors = res.maxSelectors ?? 20;
  $("interval").title = `Minimum ${minInterval} seconds`;

  running = st.status === "running";
  const alarming = st.status === "alarm";

  if (!initialized) {
    buildRows(st.selectors);
    setIntervalFields(st.intervalSec || 60);
    const delay = st.checkDelaySec ?? defaultCheckDelay;
    $("checkDelay").value = String(delay);
    // Collapsed by default, but don't hide a setting that was changed.
    $("advanced").open = delay !== defaultCheckDelay;
    initialized = true;
  } else if (
    st.status !== "idle" &&
    !rows.some((r) => r.input === document.activeElement) &&
    JSON.stringify(st.selectors ?? []) !== JSON.stringify(selectorsFromUI())
  ) {
    buildRows(st.selectors); // e.g. blank rows dropped when watching started
  }

  const pill = $("status");
  pill.className = "pill " + st.status;
  pill.textContent = { idle: "Idle", running: "Watching", alarm: "Changed!" }[st.status];

  $("go").hidden = running;
  $("go").textContent = alarming ? "Restart" : "Go";
  $("go").title = alarming ? "Dismiss the alarm and start watching again, from the page as it is now" : "";
  $("stop").hidden = !running;
  for (const id of ["interval", "unit", "checkDelay"]) $(id).disabled = running;
  updateRows();

  rows.forEach((r, i) => {
    const changed = alarming && (st.changed ?? []).includes(i);
    r.root.classList.toggle("changed", changed);
    r.tag.hidden = !changed;
  });

  $("alarm").hidden = !alarming;
  if (alarming) {
    $("alarmReason").textContent = st.reason || "Content changed";
    if (!lastState || lastState.alarmAt !== st.alarmAt) renderDiffs(st);
  }

  const info = [];
  if (running) {
    const n = st.selectors?.length ?? 0;
    if (n > 1) info.push(`${n} elements`);
    info.push(`Check #${st.checks} — last ${ago(st.lastCheck)}`);
    if (st.checkAt) info.push(`page loaded, checking in ${inSec(st.checkAt)}`);
    else if (st.nextAt) info.push(`next refresh in ${inSec(st.nextAt)}`);
  } else if (restoredNote && st.status === "idle") {
    info.push("Restored the settings last used on this page.");
  } else if (alarming) {
    info.push(`Changed ${ago(st.alarmAt)} after ${st.checks} check${st.checks === 1 ? "" : "s"}. Dismiss to stop the sound; your settings are kept.`);
  }
  $("infoText").textContent = info.join(" · ") + (running ? " ·" : "");
  $("refreshNow").hidden = !running;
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

let restoredNote = false; // settings were just restored from the ones saved for this page
async function refresh() {
  const res = await send({ type: "getState", fromPopup: true });
  if (res?.restored) restoredNote = true;
  if (res?.state) render(res);
}

// ---------------------------------------------------------------------------
// Actions

function saveNow() {
  clearTimeout(saveTimer);
  return send({
    type: "setConfig",
    selectors: selectorsFromUI(),
    intervalSec: intervalSec(),
    checkDelaySec: checkDelaySec(),
  });
}

let saveTimer = null;
function saveConfig() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 200);
}

async function pick(row) {
  await saveNow(); // so the row exists in the tab state when the pick comes back
  const r = await send({ type: "startPicker", index: rows.indexOf(row) });
  if (r?.error) showError(r.error);
  else window.close();
}

// Live preview: what each row's selector matches right now. All rows are read
// in one pass. A response is applied to a row only if the row hasn't been
// edited since the request was sent.
let pageReadable = true;
async function previewRows(list) {
  if (!pageReadable) return;
  const targets = list.filter((r) => rows.includes(r));
  const sent = [];
  for (const row of targets) {
    const selector = row.input.value.trim();
    if (!selector) {
      showPreview(row, null);
      continue;
    }
    sent.push({ row, selector, seq: row.seq });
  }
  if (!sent.length) return;
  const res = await send({ type: "preview", selectors: sent.map((x) => x.selector) }).catch(() => null);
  if (!res?.results) return; // page not readable right now (e.g. reloading): keep what's shown
  sent.forEach((x, i) => {
    if (x.row.seq === x.seq && rows.includes(x.row)) showPreview(x.row, res.results[i] ?? null);
  });
}

function showPreview(row, r) {
  row.root.classList.remove("pending");
  row.result.classList.toggle("found", !!r?.found);
  row.preview.hidden = !r?.found;
  // Short text: it shares the header line with the label; the tooltip has the full version.
  if (!r) {
    row.result.textContent = row.result.title = "";
  } else if (r.error) {
    // Often just a half-typed selector, so keep it low-key.
    row.result.textContent = r.error.startsWith("Invalid selector") ? "Not a valid selector (yet)" : r.error;
    row.result.title = r.error;
  } else if (!r.found) {
    row.result.textContent = "No match on this page";
    row.result.title = "No element on this page matches this selector.";
  } else {
    row.result.textContent = `✓ ${r.count} match${r.count === 1 ? "" : "es"} · ${r.text.length} chars`;
    row.result.title = `${r.count} element${r.count === 1 ? "" : "s"} matched, ${r.text.length} characters of text`;
    row.preview.textContent = r.text || "(no text)";
    row.preview.title = r.text.slice(0, 2000);
  }
}

async function go() {
  showError("");
  rows.forEach((r) => r.root.classList.remove("invalid"));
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
  const r = await send({ type: "start", selectors: selectorsFromUI(), intervalSec: sec, checkDelaySec: delay });
  $("go").disabled = false;
  if (r?.error) {
    showError(r.error);
    // r.index counts non-blank selectors only; map it back to the row.
    const filled = rows.filter((row) => row.input.value.trim());
    filled[r.index]?.root.classList.add("invalid");
  }
  await refresh();
}

async function init() {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id ?? null;

  const url = tab?.url ?? "";
  if (!/^(https?|file):/i.test(url)) {
    pageReadable = false;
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
  $("add").addEventListener("click", () => {
    addRow("", true);
    saveNow();
  });
  $("interval").addEventListener("input", saveConfig);
  $("unit").addEventListener("change", saveConfig);
  $("checkDelay").addEventListener("input", saveConfig);
  $("go").addEventListener("click", go);
  $("refreshNow").addEventListener("click", async () => {
    const link = $("refreshNow");
    link.disabled = true;
    const r = await send({ type: "refreshNow" });
    link.textContent = r?.busy ? "Checking, try again in a moment" : r?.ok ? "Refreshing…" : "Refresh now";
    if (r?.error) showError(r.error);
    setTimeout(() => {
      link.disabled = false;
      link.textContent = "Refresh now";
    }, r?.ok ? 3000 : 1500);
    await refresh();
  });
  $("stop").addEventListener("click", async () => {
    await send({ type: "stop" });
    await refresh();
  });
  $("dismiss").addEventListener("click", async () => {
    await send({ type: "dismiss" });
    await refresh();
  });

  await refresh();
  let tick = 0;
  setInterval(() => {
    refresh();
    // Keep previews current while the popup is open (the page may change).
    if (++tick % 3 === 0 && !rows.some((r) => r.timer)) previewRows(rows);
  }, 1000);
}

init();
