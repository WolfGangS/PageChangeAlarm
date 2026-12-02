// SPDX-License-Identifier: GPL-3.0-or-later
// Page Change Alarm — background (Chrome service worker / Firefox event page).
//
// Per-tab state lives in storage.session: it is kept in memory only, survives the
// background being suspended, and is wiped when the browser restarts.
//
// The settings (selectors, interval, check delay) are also saved in storage.local
// under the page's host (with port) and path whenever watching starts. They are
// read once per tab: the first time the popup is opened on a web page in that tab.

const api = globalThis.browser ?? globalThis.chrome;

const MIN_INTERVAL_SEC = 15;
const MAX_CHECK_DELAY_SEC = 300;
const DEFAULT_CHECK_DELAY_SEC = 1;
const MAX_TEXT = 500_000;
const MAX_SELECTORS = 20;
const WATCHDOG_GRACE_SEC = 45;

const key = (tabId) => `tab:${tabId}`;

// "example.com:8080/some/path" for http(s), "/path/to/file.html" for file: URLs.
// URL.host includes the port whenever it isn't the scheme's default.
function siteKey(url) {
  try {
    const u = new URL(url);
    if (!/^(https?|file):$/.test(u.protocol)) return null;
    return `site:${u.host}${u.pathname}`;
  } catch {
    return null;
  }
}

async function tabSiteKey(tabId) {
  try {
    return siteKey((await api.tabs.get(tabId)).url);
  } catch {
    return null;
  }
}

async function saveSiteSettings(tabId, s) {
  const k = await tabSiteKey(tabId);
  if (!k) return;
  await api.storage.local.set({
    [k]: { selectors: s.selectors, intervalSec: s.intervalSec, checkDelaySec: s.checkDelaySec, savedAt: Date.now() },
  });
}

// On the first popup open for a tab, take the settings saved for its page. Once
// that has been looked up for a web page the tab is marked and never reads them
// again, so later edits in this tab are kept even if the tab navigates.
async function loadSiteSettingsOnce(tabId) {
  const s = await getTabState(tabId);
  if (s?.siteLoaded) return false;
  const k = await tabSiteKey(tabId);
  if (!k) return false; // e.g. a new-tab page: try again once it shows a website
  const saved = (await api.storage.local.get(k))[k];
  const patch = { siteLoaded: true };
  let restored = false;
  if (saved && (!s || s.status === "idle") && Array.isArray(saved.selectors) && saved.selectors.length) {
    patch.selectors = saved.selectors.slice(0, MAX_SELECTORS).map((x) => String(x ?? ""));
    if (Number(saved.intervalSec) >= MIN_INTERVAL_SEC) patch.intervalSec = Math.round(Number(saved.intervalSec));
    const d = Number(saved.checkDelaySec);
    if (Number.isFinite(d) && d >= 0 && d <= MAX_CHECK_DELAY_SEC) patch.checkDelaySec = Math.round(d);
    restored = true;
  }
  await updateTabState(tabId, patch);
  return restored;
}

function defaultState() {
  return {
    selectors: [], // one CSS selector (">>>" for shadow roots) per watched element
    intervalSec: 60,
    checkDelaySec: DEFAULT_CHECK_DELAY_SEC, // wait this long after each page load before checking
    status: "idle", // idle | running | alarm
    baseline: null, // normalized text per selector, captured at Go
    current: null, // normalized text per selector at the alarm
    changed: [], // indexes of the selectors that differ (or disappeared)
    checks: 0,
    missing: [], // consecutive loads each selector was not found
    startedAt: null,
    lastCheck: null,
    siteLoaded: false, // saved settings for the page have been looked up (once per tab)
    nextAt: null,
    checkAt: null,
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

// Like exec, but first injects dom.js (shadow-DOM-aware selector lookup and
// text reading, as window.__pcaDom) for functions that need it.
async function execDom(tabId, func, args = []) {
  await api.scripting.executeScript({ target: { tabId }, files: ["dom.js"] });
  return exec(tabId, func, args);
}

// ---------------------------------------------------------------------------
// Functions injected into the page (must be self-contained, apart from
// window.__pcaDom when run through execDom).

// Reads every selector; returns { results: [{ found, count, text } | { error }] }.
async function pageExtract(selectors, opts) {
  const norm = (s) =>
    s
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[\p{Cf}]/gu, "") // zero-width & formatting chars
      .replace(/\p{P}+/gu, "") // punctuation
      .replace(/\s+/gu, " ") // whitespace runs (incl. newlines, nbsp)
      .trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const readOne = (selector) => {
    let els;
    try {
      els = window.__pcaDom.queryAll(selector);
    } catch (e) {
      return { error: "Invalid selector: " + e.message };
    }
    if (!els.length) return { found: false };
    const raw = els.map((el) => window.__pcaDom.textOf(el)).join("\n");
    return { found: true, count: els.length, text: norm(raw) };
  };
  const readAll = () => selectors.map(readOne);
  const key = (rs) => JSON.stringify(rs.map((r) => (r.found ? r.text : null)));

  const deadline = Date.now() + opts.timeoutMs;
  let r = readAll();
  if (r.some((x) => x.error)) return { results: r };
  // Wait for the elements to appear (pages that render with JS).
  while (r.some((x) => !x.found) && Date.now() < deadline) {
    await sleep(250);
    r = readAll();
  }
  if (r.every((x) => !x.found)) return { results: r };
  // Wait until the texts stop changing for settleMs (progressive rendering).
  let stableSince = Date.now();
  while (Date.now() < deadline && Date.now() - stableSince < opts.settleMs) {
    await sleep(200);
    const n = readAll();
    if (key(n) !== key(r)) {
      r = n;
      stableSince = Date.now();
    }
  }
  return { results: r };
}

function pageScheduleReload(ms) {
  const api = globalThis.browser ?? globalThis.chrome;
  const send = (msg) => {
    try {
      Promise.resolve(api.runtime.sendMessage(msg)).catch(() => {});
    } catch {}
  };
  clearTimeout(window.__pcaReloadTimer);
  window.__pcaReloadTimer = setTimeout(() => send({ type: "reloadDue" }), ms);

  // Badge countdown: wake the background exactly when the label (largest unit
  // only: 2H, 12M, 33S) changes, so it can redraw it. Mirrors countdownLabel().
  const due = Date.now() + ms;
  clearTimeout(window.__pcaBadgeTimer);
  const tick = () => {
    const rem = due - Date.now();
    const total = Math.ceil(rem / 1000);
    if (total <= 0) return;
    const unit = total >= 3600 ? 3600 : total >= 60 ? 60 : 1;
    const value = Math.floor(total / unit);
    // The label changes once fewer than value*unit seconds (rounded up) remain.
    const wait = rem - (value * unit - 1) * 1000;
    window.__pcaBadgeTimer = setTimeout(() => {
      send({ type: "badgeTick" });
      tick();
    }, Math.max(wait, 0) + 20);
  };
  tick();
}

// After a page load, wait the configured delay in the page, then ask the
// background to check. (The page keeps the timer, so the background can be
// suspended meanwhile.)
function pageScheduleCheck(ms) {
  const api = globalThis.browser ?? globalThis.chrome;
  clearTimeout(window.__pcaCheckTimer);
  window.__pcaCheckTimer = setTimeout(() => {
    try {
      Promise.resolve(api.runtime.sendMessage({ type: "checkDue" })).catch(() => {});
    } catch {}
  }, ms);
}

function pageCancelReload() {
  clearTimeout(window.__pcaReloadTimer);
  clearTimeout(window.__pcaBadgeTimer);
  clearTimeout(window.__pcaCheckTimer);
  window.__pcaReloadTimer = null;
  window.__pcaCheckTimer = null;
}

function pageShowAlarm(reason, selectors) {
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

  // Outline every element that changed; scroll to the first.
  window.__pcaOutlined = [];
  for (const selector of selectors ?? []) {
    try {
      for (const el of window.__pcaDom?.queryAll(selector) ?? []) {
        window.__pcaOutlined.push({ el, outline: el.style.outline, offset: el.style.outlineOffset });
        el.style.outline = "3px solid #dc2626";
        el.style.outlineOffset = "2px";
      }
    } catch {}
  }
  window.__pcaOutlined[0]?.el.scrollIntoView({ block: "center", behavior: "smooth" });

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
  for (const o of window.__pcaOutlined ?? []) {
    o.el.style.outline = o.outline;
    o.el.style.outlineOffset = o.offset;
  }
  window.__pcaOutlined = null;
}

// ---------------------------------------------------------------------------
// Badge, sound, notifications

// Time until the next refresh, in its largest unit only and rounded down:
// 1 h 27 min 14 s -> "1H", 12 min 40 s -> "12M", 33 s -> "33S".
function countdownLabel(nextAt) {
  if (!nextAt) return "…"; // reloading or checking: no refresh scheduled yet
  const total = Math.max(0, Math.ceil((nextAt - Date.now()) / 1000));
  if (total >= 3600) return Math.floor(total / 3600) + "H";
  if (total >= 60) return Math.floor(total / 60) + "M";
  return total + "S";
}

// While running, the badge counts down to the next refresh. nextAt is read
// from the tab state unless given.
async function setBadge(tabId, status, nextAt) {
  let text = "";
  let color = "#000000";
  if (status === "running") {
    if (nextAt === undefined) nextAt = (await getTabState(tabId))?.nextAt;
    [text, color] = [countdownLabel(nextAt), "#16a34a"];
  } else if (status === "alarm") {
    [text, color] = ["!", "#dc2626"];
  }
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
  const nextAt = Date.now() + ms;
  await updateTabState(tabId, { nextAt });
  try {
    await exec(tabId, pageScheduleReload, [ms]);
    scheduleWatchdog(tabId, s.intervalSec + WATCHDOG_GRACE_SEC);
  } catch {
    scheduleWatchdog(tabId, s.intervalSec);
  }
  await setBadge(tabId, "running", nextAt);
}

async function stopTimers(tabId) {
  await api.alarms.clear(watchdogName(tabId));
  try {
    await exec(tabId, pageCancelReload);
  } catch {}
}

// Called when a watched tab finishes loading: check now, or after the delay.
async function onPageLoaded(tabId, s) {
  await setBadge(tabId, "running", null);
  const delaySec = s.checkDelaySec || 0;
  if (!delaySec) return runCheck(tabId);
  await updateTabState(tabId, { nextAt: null, checkAt: Date.now() + delaySec * 1000 });
  // Keep the watchdog from reloading the page while we wait.
  scheduleWatchdog(tabId, delaySec + WATCHDOG_GRACE_SEC);
  try {
    await exec(tabId, pageScheduleCheck, [delaySec * 1000]);
  } catch {
    return runCheck(tabId); // page not scriptable; runCheck records the error
  }
}

const checking = new Set();

async function runCheck(tabId) {
  if (checking.has(tabId)) return;
  checking.add(tabId);
  try {
    let s = await getTabState(tabId);
    if (s?.status !== "running") return;
    if (s.checkAt) s = await updateTabState(tabId, { checkAt: null });

    let res;
    try {
      res = await execDom(tabId, pageExtract, [s.selectors, { timeoutMs: 10000, settleMs: 1000 }]);
    } catch (e) {
      // Page not scriptable right now (e.g. network error page). Retry later.
      await updateTabState(tabId, { lastCheck: Date.now(), lastError: "Could not read the page: " + e.message });
      scheduleWatchdog(tabId, s.intervalSec);
      await setBadge(tabId, "running", null);
      return;
    }

    s = await getTabState(tabId); // may have been stopped meanwhile
    if (s?.status !== "running") return;
    const now = Date.now();
    const results = res?.results;

    const bad = results ? results.findIndex((r) => r.error) : -1;
    if (!results || bad >= 0) {
      await stopTimers(tabId);
      const err = results ? elementLabel(s.selectors, bad) + results[bad].error : "Unknown error";
      await updateTabState(tabId, { status: "idle", lastError: err });
      await setBadge(tabId, "idle");
      return;
    }

    // Compare each element with its baseline. An element that is missing on
    // two loads in a row counts as changed.
    const missing = results.map((r, i) => (r.found ? 0 : (s.missing?.[i] ?? 0) + 1));
    const current = results.map((r) => (r.found ? r.text.slice(0, MAX_TEXT) : ""));
    const changed = [];
    results.forEach((r, i) => {
      if (r.found ? current[i] !== s.baseline[i] : missing[i] >= 2) changed.push(i);
    });

    if (changed.length) {
      await triggerAlarm(tabId, alarmReason(s.selectors, changed, results), current, changed, missing);
      return;
    }

    const notFound = missing.map((m, i) => (m ? i : -1)).filter((i) => i >= 0);
    await updateTabState(tabId, {
      missing,
      checks: s.checks + 1,
      lastCheck: now,
      lastError: notFound.length
        ? `${listLabel(s.selectors, notFound, "Element", "Elements")} not found on this load; will check once more before alarming.`
        : null,
    });
    await scheduleNext(tabId, s);
  } finally {
    checking.delete(tabId);
  }
}

// "Element 2: " prefix for messages, only when several elements are watched.
function elementLabel(selectors, i) {
  return selectors.length > 1 ? `Element ${i + 1}: ` : "";
}

// "Element 2" / "Elements 1 and 3" / "Elements 1, 2 and 4" ("The element" when only one is watched).
function listLabel(selectors, idx, one, many) {
  if (selectors.length === 1) return "The element";
  const n = idx.map((i) => i + 1);
  return n.length === 1 ? `${one} ${n[0]}` : `${many} ${n.slice(0, -1).join(", ")} and ${n.at(-1)}`;
}

function alarmReason(selectors, changed, results) {
  const differ = changed.filter((i) => results[i].found);
  const gone = changed.filter((i) => !results[i].found);
  if (selectors.length === 1)
    return gone.length ? "The watched element is no longer on the page." : "The watched content changed.";
  const parts = [];
  if (differ.length) parts.push(`${listLabel(selectors, differ, "Element", "Elements")} changed`);
  if (gone.length)
    parts.push(`${listLabel(selectors, gone, "element", "elements")} ${gone.length === 1 ? "is" : "are"} no longer on the page`);
  const text = parts.join("; ");
  return text.charAt(0).toUpperCase() + text.slice(1) + ".";
}

async function triggerAlarm(tabId, reason, current, changed, missing) {
  await stopTimers(tabId);
  const s = await updateTabState(tabId, {
    status: "alarm",
    reason,
    current,
    changed,
    missing,
    alarmAt: Date.now(),
    lastCheck: Date.now(),
    nextAt: null,
  });
  await setBadge(tabId, "alarm");
  try {
    await execDom(tabId, pageShowAlarm, [reason, changed.map((i) => s.selectors[i])]);
  } catch {}
  await syncSound();
  await notify(tabId, reason);
}

// selectors: array of CSS selectors (a single string is accepted too). Blank
// entries are dropped.
async function startMonitoring(tabId, selectors, intervalSec, checkDelaySec = DEFAULT_CHECK_DELAY_SEC) {
  if (typeof selectors === "string") selectors = [selectors];
  selectors = (Array.isArray(selectors) ? selectors : []).map((x) => String(x ?? "").trim()).filter(Boolean);
  intervalSec = Math.round(Number(intervalSec));
  checkDelaySec = Math.round(Number(checkDelaySec ?? DEFAULT_CHECK_DELAY_SEC));
  if (!selectors.length) return { error: "Enter a CSS selector or pick an element first." };
  if (selectors.length > MAX_SELECTORS) return { error: `You can watch at most ${MAX_SELECTORS} elements per tab.` };
  if (!Number.isFinite(intervalSec) || intervalSec < MIN_INTERVAL_SEC)
    return { error: `The refresh interval must be at least ${MIN_INTERVAL_SEC} seconds.` };
  if (!Number.isFinite(checkDelaySec) || checkDelaySec < 0 || checkDelaySec > MAX_CHECK_DELAY_SEC)
    return { error: `The check delay must be between 0 and ${MAX_CHECK_DELAY_SEC} seconds.` };

  const prev = await getTabState(tabId);
  if (prev?.status === "alarm") await dismissAlarm(tabId);
  await updateTabState(tabId, { selectors, intervalSec, checkDelaySec });
  let res;
  try {
    res = await execDom(tabId, pageExtract, [selectors, { timeoutMs: 3000, settleMs: 300 }]);
  } catch (e) {
    return { error: "This page can't be accessed by the extension: " + e.message };
  }
  const results = res?.results;
  if (!results) return { error: "Could not read the page." };
  for (const [i, r] of results.entries()) {
    if (r.error) return { error: elementLabel(selectors, i) + r.error, index: i };
    if (!r.found) return { error: elementLabel(selectors, i) + "No element matches that selector on this page.", index: i };
  }

  const s = await updateTabState(tabId, {
    status: "running",
    baseline: results.map((r) => r.text.slice(0, MAX_TEXT)),
    current: null,
    changed: [],
    checks: 0,
    missing: selectors.map(() => 0),
    startedAt: Date.now(),
    lastCheck: Date.now(),
    checkAt: null,
    alarmAt: null,
    reason: null,
    lastError: null,
    siteLoaded: true, // don't let a later first popup open overwrite these
  });
  try {
    await saveSiteSettings(tabId, s);
  } catch {}
  await scheduleNext(tabId, s);
  return { ok: true };
}

async function stopMonitoring(tabId) {
  await stopTimers(tabId);
  await updateTabState(tabId, { status: "idle", nextAt: null, checkAt: null, lastError: null });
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
    case "getState": {
      const restored = msg.fromPopup ? await loadSiteSettingsOnce(tabId) : false;
      return {
        restored,
        state: { ...defaultState(), ...((await getTabState(tabId)) ?? {}) },
        others: await listOthers(tabId),
        minInterval: MIN_INTERVAL_SEC,
        maxCheckDelay: MAX_CHECK_DELAY_SEC,
        maxSelectors: MAX_SELECTORS,
        defaultCheckDelay: DEFAULT_CHECK_DELAY_SEC,
      };
    }
    case "setConfig": {
      const patch = {};
      if (Array.isArray(msg.selectors)) patch.selectors = msg.selectors.slice(0, MAX_SELECTORS).map((x) => String(x ?? ""));
      if (msg.intervalSec != null) patch.intervalSec = Number(msg.intervalSec);
      if (msg.checkDelaySec != null) patch.checkDelaySec = Number(msg.checkDelaySec);
      await updateTabState(tabId, patch);
      return { ok: true };
    }
    case "preview": {
      // Live preview for the popup: read every selector once, without
      // waiting for elements to appear (the page is already loaded).
      const selectors = (Array.isArray(msg.selectors) ? msg.selectors : []).slice(0, MAX_SELECTORS).map(String);
      try {
        const res = await execDom(tabId, pageExtract, [selectors, { timeoutMs: 0, settleMs: 0 }]);
        return { results: res?.results ?? [] };
      } catch (e) {
        return { unavailable: true }; // page not scriptable right now (e.g. reloading)
      }
    }
    case "startPicker":
      try {
        // Remember which element row the pick is for; picker.js reports it back.
        await exec(tabId, (i) => (window.__pcaPickIndex = i), [Number(msg.index) || 0]);
        await api.scripting.executeScript({ target: { tabId }, files: ["dom.js", "picker.js"] });
        return { ok: true };
      } catch (e) {
        return { error: "This page can't be accessed by the extension: " + e.message };
      }
    case "picked": {
      const s = (await getTabState(tabId)) ?? defaultState();
      const selectors = [...(s.selectors ?? [])];
      const i = Math.min(Math.max(0, Number(msg.index) || 0), MAX_SELECTORS - 1);
      while (selectors.length <= i) selectors.push("");
      selectors[i] = msg.selector;
      await updateTabState(tabId, { selectors });
      try {
        await api.action.openPopup();
      } catch {}
      return { ok: true };
    }
    case "start":
      return startMonitoring(tabId, msg.selectors ?? msg.selector, msg.intervalSec, msg.checkDelaySec);
    case "stop":
      await stopMonitoring(tabId);
      return { ok: true };
    case "dismiss":
      await dismissAlarm(tabId);
      return { ok: true };
    case "refreshNow": {
      // Popup's "Refresh now": reload immediately instead of waiting for the timer.
      const s = await getTabState(tabId);
      if (s?.status !== "running") return { error: "Not watching this tab." };
      if (checking.has(tabId)) return { busy: true }; // a reload now would break the check in progress
      try {
        await exec(tabId, pageCancelReload);
      } catch {}
      scheduleWatchdog(tabId, s.intervalSec + WATCHDOG_GRACE_SEC); // safety net until the next check
      await updateTabState(tabId, { nextAt: null, checkAt: null });
      await setBadge(tabId, "running", null);
      await api.tabs.reload(tabId);
      return { ok: true };
    }
    case "reloadDue": {
      const s = await getTabState(tabId);
      if (s?.status === "running") {
        await updateTabState(tabId, { nextAt: null });
        await setBadge(tabId, "running", null);
        await api.tabs.reload(tabId);
      }
      return { ok: true };
    }
    case "focusTab":
      await api.tabs.update(msg.tabId, { active: true });
      if (msg.windowId != null) await api.windows.update(msg.windowId, { focused: true });
      return { ok: true };
    case "checkDue":
      runCheck(tabId);
      return { ok: true };
    case "badgeTick": {
      const s = await getTabState(tabId);
      if (s?.status === "running") await setBadge(tabId, "running", s.nextAt);
      return { ok: true };
    }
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
    await onPageLoaded(tabId, s);
  } else if (s.status === "alarm") {
    // Page was reloaded/navigated while alarming: restore the banner.
    await setBadge(tabId, "alarm");
    try {
      await execDom(tabId, pageShowAlarm, [s.reason, (s.changed ?? []).map((i) => s.selectors[i])]);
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
