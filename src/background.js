// SPDX-License-Identifier: GPL-3.0-or-later
// Page Change Alarm — background (Chrome service worker / Firefox event page).
//
// Per-tab state lives in storage.session: it is kept in memory only, survives the
// background being suspended, and is wiped when the browser restarts. Nothing is
// written to disk and nothing is keyed by domain.

const api = globalThis.browser ?? globalThis.chrome;

const MIN_INTERVAL_SEC = 15;
const MAX_TEXT = 500_000;
const WATCHDOG_GRACE_SEC = 45;

const key = (tabId) => `tab:${tabId}`;

function defaultState() {
  return {
    selector: "",
    intervalSec: 60,
    status: "idle", // idle | running | alarm
    baseline: null,
    current: null,
    checks: 0,
    missing: 0,
    startedAt: null,
    lastCheck: null,
    nextAt: null,
    alarmAt: null,
    reason: null,
    lastError: null,
  };
}

async function getTabState(tabId) {
  const k = key(tabId);
  const r = await api.storage.session.get(k);
  return r[k] ?? null;
}

async function updateTabState(tabId, patch) {
  const s = { ...defaultState(), ...((await getTabState(tabId)) ?? {}), ...patch };
  await api.storage.session.set({ [key(tabId)]: s });
  return s;
}

async function allTabStates() {
  const all = await api.storage.session.get(null);
  return Object.entries(all)
    .filter(([k]) => k.startsWith("tab:"))
    .map(([k, v]) => ({ tabId: Number(k.slice(4)), ...v }));
}

async function exec(tabId, func, args = []) {
  const [r] = await api.scripting.executeScript({ target: { tabId }, func, args });
  return r?.result;
}

// ---------------------------------------------------------------------------
// Functions injected into the page (must be self-contained).

async function pageExtract(selector, opts) {
  const norm = (s) =>
    s
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[\p{Cf}]/gu, "") // zero-width & formatting chars
      .replace(/\p{P}+/gu, "") // punctuation
      .replace(/\s+/gu, " ") // whitespace runs (incl. newlines, nbsp)
      .trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const read = () => {
    let els;
    try {
      els = document.querySelectorAll(selector);
    } catch (e) {
      return { error: "Invalid selector: " + e.message };
    }
    if (!els.length) return { found: false };
    const raw = Array.from(els, (el) => el.innerText ?? el.textContent ?? "").join("\n");
    return { found: true, count: els.length, text: norm(raw) };
  };

  const deadline = Date.now() + opts.timeoutMs;
  let r = read();
  if (r.error) return r;
  // Wait for the element to appear (pages that render with JS).
  while (!r.found && Date.now() < deadline) {
    await sleep(250);
    r = read();
  }
  if (!r.found) return r;
  // Wait until the text stops changing for settleMs (progressive rendering).
  let stableSince = Date.now();
  while (Date.now() < deadline && Date.now() - stableSince < opts.settleMs) {
    await sleep(200);
    const n = read();
    if (!n.found) break;
    if (n.text !== r.text) {
      r = n;
      stableSince = Date.now();
    }
  }
  return r;
}

function pageScheduleReload(ms) {
  const api = globalThis.browser ?? globalThis.chrome;
  clearTimeout(window.__pcaReloadTimer);
  window.__pcaReloadTimer = setTimeout(() => {
    try {
      Promise.resolve(api.runtime.sendMessage({ type: "reloadDue" })).catch(() => {});
    } catch {}
  }, ms);
}

function pageCancelReload() {
  clearTimeout(window.__pcaReloadTimer);
  window.__pcaReloadTimer = null;
}

function pageShowAlarm(reason, selector) {
  const api = globalThis.browser ?? globalThis.chrome;
  const send = (msg) => {
    try {
      Promise.resolve(api.runtime.sendMessage(msg)).catch(() => {});
    } catch {}
  };
  if (document.getElementById("__pca_alarm")) return;

  const host = document.createElement("div");
  host.id = "__pca_alarm";
  host.style.cssText = "all:initial;position:fixed;top:0;left:0;right:0;z-index:2147483647;";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
    <style>
      .bar{display:flex;align-items:center;gap:12px;padding:12px 16px;background:#b91c1c;color:#fff;
        font:600 15px/1.3 system-ui,sans-serif;box-shadow:0 2px 12px rgba(0,0,0,.35)}
      .msg{flex:1;min-width:0}
      .sub{font-weight:400;font-size:13px;opacity:.9}
      button{font:600 14px system-ui,sans-serif;padding:8px 16px;border:0;border-radius:6px;
        background:#fff;color:#b91c1c;cursor:pointer}
      button:hover{background:#fee2e2}
    </style>
    <div class="bar">
      <div class="msg">🔔 Page Change Alarm: the watched content changed<div class="sub"></div></div>
      <button type="button">Dismiss</button>
    </div>`;
  root.querySelector(".sub").textContent = reason || "";
  root.querySelector("button").addEventListener("click", () => send({ type: "dismiss" }));
  (document.body || document.documentElement).appendChild(host);

  try {
    const el = selector && document.querySelector(selector);
    if (el) {
      window.__pcaOutlined = { el, outline: el.style.outline };
      el.style.outline = "3px solid #dc2626";
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  } catch {}

  window.__pcaOrigTitle = document.title;
  window.__pcaTitleTimer = setInterval(() => {
    document.title = document.title.startsWith("🔔")
      ? window.__pcaOrigTitle
      : "🔔 CHANGED – " + window.__pcaOrigTitle;
  }, 1000);
  // Keeps the background alive (Firefox event page) while the alarm sounds.
  window.__pcaKeepAlive = setInterval(() => send({ type: "keepalive" }), 20000);
}

function pageHideAlarm() {
  document.getElementById("__pca_alarm")?.remove();
  clearInterval(window.__pcaTitleTimer);
  clearInterval(window.__pcaKeepAlive);
  if (window.__pcaOrigTitle != null) document.title = window.__pcaOrigTitle;
  window.__pcaOrigTitle = null;
  if (window.__pcaOutlined) {
    window.__pcaOutlined.el.style.outline = window.__pcaOutlined.outline;
    window.__pcaOutlined = null;
  }
}

// ---------------------------------------------------------------------------
// Badge, sound, notifications

async function setBadge(tabId, status) {
  const map = {
    running: ["ON", "#16a34a"],
    alarm: ["!", "#dc2626"],
  };
  const [text, color] = map[status] ?? ["", "#000000"];
  try {
    await api.action.setBadgeText({ tabId, text });
    if (text) await api.action.setBadgeBackgroundColor({ tabId, color });
  } catch {}
}

let soundOp = Promise.resolve();
function syncSound() {
  // Serialize so concurrent calls can't double-create the offscreen document.
  soundOp = soundOp.then(doSyncSound).catch((e) => console.warn("sound", e));
  return soundOp;
}

async function doSyncSound() {
  const wanted = (await allTabStates()).some((t) => t.status === "alarm");
  if (api.offscreen) {
    const existing = await api.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    if (wanted && !existing.length) {
      await api.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["AUDIO_PLAYBACK"],
        justification: "Play an alarm when a watched page changes",
      });
    } else if (!wanted && existing.length) {
      await api.offscreen.closeDocument();
    }
  } else if (self.PCASound) {
    wanted ? self.PCASound.start() : self.PCASound.stop();
  }
}

async function notify(tabId, reason) {
  let title = "";
  try {
    title = (await api.tabs.get(tabId)).title ?? "";
  } catch {}
  const opts = {
    type: "basic",
    iconUrl: api.runtime.getURL("icons/icon128.png"),
    title: "Page changed",
    message: `${title}\n${reason}`.trim(),
  };
  try {
    await api.notifications.create(`pca:${tabId}`, { ...opts, requireInteraction: true });
  } catch {
    try {
      await api.notifications.create(`pca:${tabId}`, opts);
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// Monitoring

const watchdogName = (tabId) => `wd:${tabId}`;

// Safety net: if the in-page timer never fires (tab discarded, error page,
// content blocked...), the alarm reloads the tab anyway.
function scheduleWatchdog(tabId, delaySec) {
  api.alarms.create(watchdogName(tabId), { when: Date.now() + delaySec * 1000 });
}

async function scheduleNext(tabId, s) {
  const ms = s.intervalSec * 1000;
  await updateTabState(tabId, { nextAt: Date.now() + ms });
  try {
    await exec(tabId, pageScheduleReload, [ms]);
    scheduleWatchdog(tabId, s.intervalSec + WATCHDOG_GRACE_SEC);
  } catch {
    scheduleWatchdog(tabId, s.intervalSec);
  }
  await setBadge(tabId, "running");
}

async function stopTimers(tabId) {
  await api.alarms.clear(watchdogName(tabId));
  try {
    await exec(tabId, pageCancelReload);
  } catch {}
}

const checking = new Set();

async function runCheck(tabId) {
  if (checking.has(tabId)) return;
  checking.add(tabId);
  try {
    let s = await getTabState(tabId);
    if (s?.status !== "running") return;

    let res;
    try {
      res = await exec(tabId, pageExtract, [s.selector, { timeoutMs: 10000, settleMs: 1000 }]);
    } catch (e) {
      // Page not scriptable right now (e.g. network error page). Retry later.
      await updateTabState(tabId, { lastCheck: Date.now(), lastError: "Could not read the page: " + e.message });
      scheduleWatchdog(tabId, s.intervalSec);
      await setBadge(tabId, "running");
      return;
    }

    s = await getTabState(tabId); // may have been stopped meanwhile
    if (s?.status !== "running") return;
    const now = Date.now();

    if (!res || res.error) {
      await stopTimers(tabId);
      await updateTabState(tabId, { status: "idle", lastError: res?.error ?? "Unknown error" });
      await setBadge(tabId, "idle");
      return;
    }

    if (!res.found) {
      const missing = s.missing + 1;
      if (missing >= 2) {
        await triggerAlarm(tabId, "The watched element is no longer on the page.", "");
        return;
      }
      await updateTabState(tabId, {
        missing,
        checks: s.checks + 1,
        lastCheck: now,
        lastError: "Element not found on this load; will check once more before alarming.",
      });
      await scheduleNext(tabId, s);
      return;
    }

    const text = res.text.slice(0, MAX_TEXT);
    if (text !== s.baseline) {
      await triggerAlarm(tabId, "The watched content changed.", text);
      return;
    }

    await updateTabState(tabId, { missing: 0, checks: s.checks + 1, lastCheck: now, lastError: null });
    await scheduleNext(tabId, s);
  } finally {
    checking.delete(tabId);
  }
}

async function triggerAlarm(tabId, reason, current) {
  await stopTimers(tabId);
  const s = await updateTabState(tabId, {
    status: "alarm",
    reason,
    current,
    alarmAt: Date.now(),
    lastCheck: Date.now(),
    nextAt: null,
  });
  await setBadge(tabId, "alarm");
  try {
    await exec(tabId, pageShowAlarm, [reason, s.selector]);
  } catch {}
  await syncSound();
  await notify(tabId, reason);
}

async function startMonitoring(tabId, selector, intervalSec) {
  selector = (selector ?? "").trim();
  intervalSec = Math.round(Number(intervalSec));
  if (!selector) return { error: "Enter a CSS selector or pick an element first." };
  if (!Number.isFinite(intervalSec) || intervalSec < MIN_INTERVAL_SEC)
    return { error: `The refresh interval must be at least ${MIN_INTERVAL_SEC} seconds.` };

  const prev = await getTabState(tabId);
  if (prev?.status === "alarm") await dismissAlarm(tabId);
  await updateTabState(tabId, { selector, intervalSec });
  let res;
  try {
    res = await exec(tabId, pageExtract, [selector, { timeoutMs: 3000, settleMs: 300 }]);
  } catch (e) {
    return { error: "This page can't be accessed by the extension: " + e.message };
  }
  if (res?.error) return { error: res.error };
  if (!res?.found) return { error: "No element matches that selector on this page." };

  const s = await updateTabState(tabId, {
    status: "running",
    baseline: res.text.slice(0, MAX_TEXT),
    current: null,
    checks: 0,
    missing: 0,
    startedAt: Date.now(),
    lastCheck: Date.now(),
    alarmAt: null,
    reason: null,
    lastError: null,
  });
  await scheduleNext(tabId, s);
  return { ok: true };
}

async function stopMonitoring(tabId) {
  await stopTimers(tabId);
  await updateTabState(tabId, { status: "idle", nextAt: null, lastError: null });
  await setBadge(tabId, "idle");
}

async function dismissAlarm(tabId) {
  await stopTimers(tabId);
  await updateTabState(tabId, { status: "idle", nextAt: null });
  await setBadge(tabId, "idle");
  try {
    await exec(tabId, pageHideAlarm);
  } catch {}
  try {
    await api.notifications.clear(`pca:${tabId}`);
  } catch {}
  await syncSound();
}

async function listOthers(exceptTabId) {
  const states = (await allTabStates()).filter((t) => t.tabId !== exceptTabId && t.status !== "idle");
  const out = [];
  for (const t of states) {
    try {
      const tab = await api.tabs.get(t.tabId);
      out.push({ tabId: t.tabId, windowId: tab.windowId, title: tab.title || tab.url, status: t.status });
    } catch {}
  }
  return out;
}

// ---------------------------------------------------------------------------
// Messages

async function handleMessage(msg, sender) {
  const tabId = msg.tabId ?? sender.tab?.id;
  switch (msg.type) {
    case "getState":
      return {
        state: { ...defaultState(), ...((await getTabState(tabId)) ?? {}) },
        others: await listOthers(tabId),
        minInterval: MIN_INTERVAL_SEC,
      };
    case "setConfig": {
      const patch = {};
      if (typeof msg.selector === "string") patch.selector = msg.selector;
      if (msg.intervalSec != null) patch.intervalSec = Number(msg.intervalSec);
      await updateTabState(tabId, patch);
      return { ok: true };
    }
    case "test": {
      try {
        const res = await exec(tabId, pageExtract, [msg.selector, { timeoutMs: 1500, settleMs: 0 }]);
        return res ?? { error: "No result" };
      } catch (e) {
        return { error: "This page can't be accessed by the extension: " + e.message };
      }
    }
    case "startPicker":
      try {
        await api.scripting.executeScript({ target: { tabId }, files: ["picker.js"] });
        return { ok: true };
      } catch (e) {
        return { error: "This page can't be accessed by the extension: " + e.message };
      }
    case "picked":
      await updateTabState(tabId, { selector: msg.selector });
      try {
        await api.action.openPopup();
      } catch {}
      return { ok: true };
    case "start":
      return startMonitoring(tabId, msg.selector, msg.intervalSec);
    case "stop":
      await stopMonitoring(tabId);
      return { ok: true };
    case "dismiss":
      await dismissAlarm(tabId);
      return { ok: true };
    case "reloadDue": {
      const s = await getTabState(tabId);
      if (s?.status === "running") await api.tabs.reload(tabId);
      return { ok: true };
    }
    case "focusTab":
      await api.tabs.update(msg.tabId, { active: true });
      if (msg.windowId != null) await api.windows.update(msg.windowId, { focused: true });
      return { ok: true };
    case "keepalive":
      return { ok: true };
  }
  return undefined;
}

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return false;
  handleMessage(msg, sender).then(sendResponse, (e) => sendResponse({ error: String(e?.message ?? e) }));
  return true;
});

// ---------------------------------------------------------------------------
// Tab / alarm events

api.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.status !== "complete") return;
  const s = await getTabState(tabId);
  if (!s) return;
  if (s.status === "running") {
    await setBadge(tabId, "running");
    runCheck(tabId);
  } else if (s.status === "alarm") {
    // Page was reloaded/navigated while alarming: restore the banner.
    await setBadge(tabId, "alarm");
    try {
      await exec(tabId, pageShowAlarm, [s.reason, s.selector]);
    } catch {}
  }
});

api.tabs.onRemoved.addListener(async (tabId) => {
  await api.alarms.clear(watchdogName(tabId));
  await api.storage.session.remove(key(tabId));
  try {
    await api.notifications.clear(`pca:${tabId}`);
  } catch {}
  await syncSound();
});

api.alarms.onAlarm.addListener(async (alarm) => {
  if (!alarm.name.startsWith("wd:")) return;
  const tabId = Number(alarm.name.slice(3));
  const s = await getTabState(tabId);
  if (s?.status !== "running") return;
  try {
    await api.tabs.reload(tabId);
  } catch {
    await api.storage.session.remove(key(tabId)); // tab is gone
  }
});

api.notifications.onClicked.addListener(async (id) => {
  if (!id.startsWith("pca:")) return;
  const tabId = Number(id.slice(4));
  try {
    const tab = await api.tabs.update(tabId, { active: true });
    await api.windows.update(tab.windowId, { focused: true });
  } catch {}
});

// When the background wakes up, make sure the sound matches the current state.
syncSound();
