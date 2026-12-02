// SPDX-License-Identifier: GPL-3.0-or-later
// End-to-end test of the Chrome build in a real headless Chromium.
//
// Serves a local page, loads build/chrome, and drives the extension's service
// worker over the DevTools protocol: start watching, verify refreshes, change
// the page, verify the alarm, verify dismiss, verify the element picker.
//
// Needs a Chromium that still allows --load-extension (Chromium or Chrome for
// Testing; branded Google Chrome 137+ does not). Set CHROME_PATH to choose it.
// Run after `node build.mjs`. Takes about 2 minutes.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXT = path.join(ROOT, "build", "chrome");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  for (const c of ["chromium", "chromium-browser", "chrome", "google-chrome-for-testing"]) {
    try {
      execFileSync("which", [c], { stdio: "pipe" });
      return c;
    } catch {}
  }
  throw new Error("No Chromium found. Set CHROME_PATH.");
}

let failures = 0;
function check(name, cond, detail = "") {
  if (cond) console.log(`  ok    ${name}`);
  else {
    failures++;
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
  }
}

// --- test page -------------------------------------------------------------
let content = "In stock: 5 items";
let price = "$10";
let loads = 0;
const server = http.createServer((req, res) => {
  if (req.url === "/") loads++;
  res.setHeader("content-type", "text/html");
  res.end(
    `<!doctype html><title>Shop</title><h1>Shop</h1>` +
      `<div id="x"><span>${content}</span></div><p id="t">${Date.now()}</p>` +
      // Shadow DOM: open root (with hidden text), closed root, and a slot.
      // Content that only appears 2.5 s after load (for the check delay).
      `<div id="late">Loading</div><script>setTimeout(() => { document.getElementById("late").textContent = "Ready" }, 2500)</script>` +
      `<price-box id="pb"></price-box><closed-box></closed-box><slot-host><em>Slotted A</em></slot-host>` +
      `<script>
        customElements.define("price-box", class extends HTMLElement { constructor() { super();
          this.attachShadow({ mode: "open" }).innerHTML =
            '<style>div{padding:4px}</style><div><span>Price: ${price}</span><span hidden>secret</span></div>'; } });
        customElements.define("closed-box", class extends HTMLElement { constructor() { super();
          window.__closed = this.attachShadow({ mode: "closed" });
          window.__closed.innerHTML = "<b>Closed one</b>"; } });
        customElements.define("slot-host", class extends HTMLElement { constructor() { super();
          this.attachShadow({ mode: "open" }).innerHTML =
            '<div>Prefix <slot></slot></div><p style="display:none">hidden</p>'; } });
      </script>`
  );
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const PAGE = `http://127.0.0.1:${server.address().port}/`;

// --- browser ---------------------------------------------------------------
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "pca-e2e-"));
const debugPort = 9300 + Math.floor(Math.random() * 500);
const args = [
  "--headless=new",
  `--user-data-dir=${profile}`,
  `--load-extension=${EXT}`,
  `--disable-extensions-except=${EXT}`,
  `--remote-debugging-port=${debugPort}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--autoplay-policy=no-user-gesture-required",
  PAGE,
];
if (process.env.CI) args.unshift("--no-sandbox");
const chrome = spawn(findChrome(), args, { stdio: "ignore" });

async function targets() {
  return (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    pending.get(m.id)?.(m);
    pending.delete(m.id);
  };
  const evaluate = (expression) =>
    new Promise((resolve, reject) => {
      const i = ++id;
      pending.set(i, (m) => {
        const r = m.result;
        if (r?.exceptionDetails) reject(new Error(r.exceptionDetails.exception?.description ?? "eval failed"));
        else resolve(r?.result?.value);
      });
      ws.send(
        JSON.stringify({ id: i, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } })
      );
    });
  return { evaluate, close: () => ws.close() };
}

async function waitFor(fn, timeoutMs, stepMs = 500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(stepMs);
  }
  return null;
}

let sw, page;
try {
  // Find our extension's service worker (component extensions have their own).
  sw = await waitFor(async () => {
    for (const t of (await targets()).filter((t) => t.type === "service_worker")) {
      const c = await connect(t.webSocketDebuggerUrl);
      if ((await c.evaluate("chrome.runtime.getManifest().name")) === "Page Change Alarm") return c;
      c.close();
    }
  }, 20000);
  if (!sw) throw new Error("extension service worker not found (does this Chromium allow --load-extension?)");

  const tabId = await waitFor(
    () => sw.evaluate(`chrome.tabs.query({}).then(t => t.find(t => (t.url||"").startsWith(${JSON.stringify(PAGE)}))?.id)`),
    15000
  );
  if (typeof tabId !== "number") throw new Error("test tab not found");
  await waitFor(() => sw.evaluate(`chrome.tabs.get(${tabId}).then(t => t.status === "complete")`), 15000);

  const state = () => sw.evaluate(`getTabState(${tabId})`);
  const offscreenCount = () =>
    sw.evaluate(`chrome.runtime.getContexts({contextTypes:["OFFSCREEN_DOCUMENT"]}).then(x => x.length)`);

  console.log("selector & validation");
  const preview = (sels) => sw.evaluate(`handleMessage({type:"preview", tabId:${tabId}, selectors:${JSON.stringify(sels)}}, {})`);
  const t = (await preview(["#x"])).results?.[0];
  check("test selector finds element", t?.found === true && t.count === 1, JSON.stringify(t));
  check("text is normalized", t?.text === "in stock 5 items", JSON.stringify(t?.text));
  const t0 = Date.now();
  const pv = await preview(["#x", "#", "#nope"]);
  const pvMs = Date.now() - t0;
  check("live preview reads all rows in one call", pv?.results?.length === 3 && pv.results[0].found &&
    !!pv.results[1].error && pv.results[2].found === false, JSON.stringify(pv));
  check("live preview doesn't wait for missing elements", pvMs < 1000, `${pvMs} ms`);
  const bad = await sw.evaluate(`startMonitoring(${tabId}, "#x", 10)`);
  check("interval below 15s is rejected", !!bad?.error, JSON.stringify(bad));
  const missing = await sw.evaluate(`startMonitoring(${tabId}, "#nope", 15)`);
  check("unknown selector is rejected", !!missing?.error, JSON.stringify(missing));
  const invalid = await sw.evaluate(`startMonitoring(${tabId}, "##bad[", 15)`);
  check("invalid selector is rejected", !!invalid?.error, JSON.stringify(invalid));

  console.log("monitoring");
  const started = await sw.evaluate(`startMonitoring(${tabId}, "#x", 15)`);
  check("start succeeds", started?.ok === true, JSON.stringify(started));
  const loads0 = loads;
  const afterReload = await waitFor(async () => {
    const s = await state();
    return s.checks >= 1 ? s : null;
  }, 25000);
  check("tab is refreshed and re-checked", !!afterReload && loads > loads0, `loads=${loads - loads0}`);
  check("unchanged content keeps running", afterReload?.status === "running", JSON.stringify(afterReload?.status));

  console.log("change detection");
  content = "OUT OF STOCK";
  const alarmed = await waitFor(async () => {
    const s = await state();
    return s.status === "alarm" ? s : null;
  }, 25000);
  check("alarm triggers on change", !!alarmed);
  check("new content recorded", alarmed?.current?.[0] === "out of stock", JSON.stringify(alarmed?.current));
  check("sound document running", (await offscreenCount()) === 1);

  const pageTarget = (await targets()).find((t) => t.type === "page" && t.url.startsWith(PAGE));
  page = await connect(pageTarget.webSocketDebuggerUrl);
  check("banner shown on page", await waitFor(() => page.evaluate(`!!document.getElementById("__pca_alarm")`), 5000));
  const loadsAtAlarm = loads;
  await sleep(5000);
  check("refreshing stopped after alarm", loads === loadsAtAlarm, `extra loads=${loads - loadsAtAlarm}`);

  console.log("dismiss");
  await sw.evaluate(`dismissAlarm(${tabId})`);
  const dismissed = await state();
  check("status back to idle", dismissed.status === "idle", dismissed.status);
  check("settings kept", dismissed.selectors?.[0] === "#x" && dismissed.intervalSec === 15, JSON.stringify(dismissed));
  check("sound stopped", (await waitFor(async () => (await offscreenCount()) === 0, 3000)) === true);
  check("banner removed", (await page.evaluate(`!!document.getElementById("__pca_alarm")`)) === false);

  console.log("picker");
  await sw.evaluate(`handleMessage({type:"startPicker", tabId:${tabId}}, {})`);
  await sleep(300);
  await page.evaluate(`(() => {
    const el = document.querySelector("#x span");
    const r = el.getBoundingClientRect();
    const o = { bubbles: true, clientX: r.left + 2, clientY: r.top + 2 };
    el.dispatchEvent(new MouseEvent("mousemove", o));
    el.dispatchEvent(new MouseEvent("click", o));
  })()`);
  const picked = await waitFor(async () => {
    const s = await state();
    return s.selectors[0] !== "#x" ? s.selectors[0] : null;
  }, 3000);
  check("picker produces selector", picked === "#x > span", JSON.stringify(picked));

  console.log("shadow DOM");
  const testSel = async (sel) => (await preview([sel])).results?.[0];
  let r = await testSel("#pb");
  check("host text includes shadow content, not hidden text", r?.text === "price $10", JSON.stringify(r));
  r = await testSel("closed-box >>> b");
  check("closed shadow root is readable", r?.text === "closed one", JSON.stringify(r));
  r = await testSel("slot-host");
  check("slotted content is read in rendered order", r?.text === "prefix slotted a", JSON.stringify(r));
  r = await testSel("slot-host >>> nope");
  check("missing element inside shadow root is not found", r?.found === false, JSON.stringify(r));
  r = await testSel(">>> b");
  check("empty >>> part is rejected", !!r?.error, JSON.stringify(r));

  // Pick an element by dispatching pointer events at its on-screen position.
  const pickAt = async (elementExpr, index = 0) => {
    const before = (await state()).selectors?.[index];
    await sw.evaluate(`handleMessage({type:"startPicker", tabId:${tabId}, index:${index}}, {})`);
    await sleep(300);
    await page.evaluate(`(() => {
      const r = (${elementExpr}).getBoundingClientRect();
      const o = { bubbles: true, clientX: r.left + 2, clientY: r.top + 2 };
      document.dispatchEvent(new MouseEvent("mousemove", o));
      document.dispatchEvent(new MouseEvent("click", o));
    })()`);
    return waitFor(async () => {
      const s = (await state()).selectors?.[index];
      return s !== before ? s : null;
    }, 3000);
  };
  const openSel = await pickAt(`document.querySelector("#pb").shadowRoot.querySelector("span")`);
  check("picker enters open shadow root", openSel === "#pb >>> div > span:nth-of-type(1)", JSON.stringify(openSel));
  const closedSel = await pickAt(`window.__closed.querySelector("b")`);
  check("picker enters closed shadow root", closedSel === "body > closed-box >>> b", JSON.stringify(closedSel));
  r = await testSel(openSel ?? "");
  check("picked shadow selector resolves", r?.found && r.count === 1 && r.text === "price $10", JSON.stringify(r));

  const shadowStart = await sw.evaluate(`startMonitoring(${tabId}, ${JSON.stringify(openSel)}, 15)`);
  check("monitoring inside shadow root starts", shadowStart?.ok === true, JSON.stringify(shadowStart));
  price = "$12";
  const shadowAlarm = await waitFor(async () => {
    const s = await state();
    return s.status === "alarm" ? s : null;
  }, 30000);
  check("change inside shadow root triggers alarm", shadowAlarm?.current?.[0] === "price $12", JSON.stringify(shadowAlarm?.current));
  await sw.evaluate(`dismissAlarm(${tabId})`);

  console.log("check delay");
  r = await sw.evaluate(`startMonitoring(${tabId}, "#late", 15, -1)`);
  check("negative delay is rejected", !!r?.error, JSON.stringify(r));
  r = await sw.evaluate(`startMonitoring(${tabId}, "#late", 15, 301)`);
  check("delay over 300 s is rejected", !!r?.error, JSON.stringify(r));
  await waitFor(() => page.evaluate(`document.getElementById("late").textContent === "Ready"`), 5000);
  r = await sw.evaluate(`startMonitoring(${tabId}, "#late", 15, 4)`);
  check("start with 4 s delay", r?.ok === true && (await state()).checkDelaySec === 4, JSON.stringify(r));
  const waiting = await waitFor(async () => {
    const s = await state();
    return s.checkAt ? s : null;
  }, 25000, 200);
  check("after reload, check is postponed", waiting?.status === "running" && waiting.checks === 0, JSON.stringify(waiting));
  // Without the delay the check would read "Loading" and raise a false alarm.
  const delayed = await waitFor(async () => {
    const s = await state();
    return s.checks >= 1 || s.status !== "running" ? s : null;
  }, 15000);
  check("delayed check sees late content (no false alarm)", delayed?.status === "running" && delayed.checks === 1,
    JSON.stringify({ status: delayed?.status, current: delayed?.current }));
  check("checkAt cleared after the check", delayed && !delayed.checkAt);
  await sw.evaluate(`stopMonitoring(${tabId})`);

  console.log("multiple elements");
  const p0 = await pickAt(`document.querySelector("#x span")`, 0);
  const p1 = await pickAt(`document.querySelector("#pb").shadowRoot.querySelector("span")`, 1);
  const afterPicks = await state();
  check("each pick fills its own row", p0 === "#x > span" && p1 === "#pb >>> div > span:nth-of-type(1)" &&
    afterPicks.selectors.length === 2, JSON.stringify(afterPicks.selectors));
  r = await sw.evaluate(`startMonitoring(${tabId}, ["#x", "#pb", "#nope"], 15)`);
  check("missing element is reported by number", r?.index === 2 && /^Element 3:/.test(r.error ?? ""), JSON.stringify(r));
  r = await sw.evaluate(`startMonitoring(${tabId}, ["#x", "", "${p1}", "slot-host"], 15)`);
  const multi = await state();
  check("start with 3 elements (blank row dropped)", r?.ok === true && multi.selectors.length === 3 && multi.baseline.length === 3,
    JSON.stringify({ r, selectors: multi.selectors }));
  content = "Back in stock";
  price = "$9";
  const multiAlarm = await waitFor(async () => {
    const s = await state();
    return s.status === "alarm" ? s : null;
  }, 30000);
  check("changed elements are listed", JSON.stringify(multiAlarm?.changed) === "[0,1]", JSON.stringify(multiAlarm?.changed));
  check("alarm reason names them", multiAlarm?.reason === "Elements 1 and 2 changed.", JSON.stringify(multiAlarm?.reason));
  check("unchanged element is not flagged", multiAlarm?.current?.[2] === multiAlarm?.baseline?.[2] && multiAlarm?.current?.[2] === "prefix slotted a",
    JSON.stringify(multiAlarm?.current));
  const outlines = () => page.evaluate(`JSON.stringify([
    document.querySelector("#x").style.outline,
    document.querySelector("#pb").shadowRoot.querySelector("span").style.outline,
    document.querySelector("slot-host").style.outline])`).then(JSON.parse);
  const o = await waitFor(async () => { const v = await outlines(); return v[0] ? v : null; }, 5000);
  check("both changed elements are highlighted, the other is not", !!o && /solid/.test(o[0]) && /solid/.test(o[1]) && o[2] === "", JSON.stringify(o));
  await sw.evaluate(`dismissAlarm(${tabId})`);
  check("highlights removed on dismiss", JSON.stringify(await outlines()) === JSON.stringify(["", "", ""]), JSON.stringify(await outlines()));

  console.log("refresh now");
  r = await sw.evaluate(`handleMessage({type:"refreshNow", tabId:${tabId}}, {})`);
  check("refresh now is refused when not watching", !!r?.error, JSON.stringify(r));
  r = await sw.evaluate(`startMonitoring(${tabId}, "#x", 60, 0)`); // 60 s: no timed reload during this test
  const loadsBefore = loads;
  const clicked = Date.now();
  r = await sw.evaluate(`handleMessage({type:"refreshNow", tabId:${tabId}}, {})`);
  check("refresh now accepted", r?.ok === true, JSON.stringify(r));
  const refreshed = await waitFor(async () => {
    const s = await state();
    return s.checks >= 1 ? s : null;
  }, 10000, 200);
  check("page reloads and is checked right away", !!refreshed && loads === loadsBefore + 1 && Date.now() - clicked < 10000,
    `loads=${loads - loadsBefore}, checks=${refreshed?.checks}`);
  check("still watching, next refresh rescheduled", refreshed?.status === "running" &&
    refreshed.nextAt > Date.now() + 50000, JSON.stringify({ status: refreshed?.status, inSec: (refreshed?.nextAt - Date.now()) / 1000 }));
  await sw.evaluate(`stopMonitoring(${tabId})`);

  console.log("badge countdown");
  r = await sw.evaluate(`(() => { const n = Date.now(); return [5261e3, 760e3, 33e3, 60e3, 3600e3, 59.4e3, 58.4e3].map((ms) => countdownLabel(n + ms)).concat(countdownLabel(null)) })()`);
  check("label shows the largest unit only", JSON.stringify(r) === '["1H","12M","33S","1M","1H","1M","59S","…"]', JSON.stringify(r));
  const badge = () => sw.evaluate(`chrome.action.getBadgeText({tabId:${tabId}})`);
  r = await sw.evaluate(`startMonitoring(${tabId}, "#x", 61, 0)`);
  const b1 = await badge();
  check("badge shows minutes after start", r?.ok === true && b1 === "1M", JSON.stringify({ r, b1 }));
  const b2 = await waitFor(async () => { const b = await badge(); return /^\d+S$/.test(b) ? b : null; }, 5000, 200);
  check("badge switches to seconds when under a minute", b2 === "59S" || b2 === "58S", JSON.stringify(b2));
  await sw.evaluate(`stopMonitoring(${tabId})`);
  check("badge cleared on stop", (await badge()) === "", JSON.stringify(await badge()));

  console.log("saved settings per host and path");
  const siteK = `site:127.0.0.1:${server.address().port}/`;
  const saved = await sw.evaluate(`api.storage.local.get(${JSON.stringify(siteK)}).then((r) => r[${JSON.stringify(siteK)}])`);
  check("Go saved the settings under host:port + path", JSON.stringify(saved?.selectors) === '["#x"]' &&
    saved.intervalSec === 61 && saved.checkDelaySec === 0, JSON.stringify(saved));
  // A fresh tab state stands in for a new tab on the same page.
  await sw.evaluate(`api.storage.session.remove(key(${tabId}))`);
  r = await sw.evaluate(`handleMessage({type:"getState", tabId:${tabId}}, {})`);
  check("only the popup's getState loads saved settings", r?.restored === false && r.state.selectors.length === 0, JSON.stringify(r?.state?.selectors));
  r = await sw.evaluate(`handleMessage({type:"getState", fromPopup:true, tabId:${tabId}}, {})`);
  check("first popup open restores them", r?.restored === true && JSON.stringify(r.state.selectors) === '["#x"]' &&
    r.state.intervalSec === 61 && r.state.checkDelaySec === 0, JSON.stringify({ restored: r?.restored, sel: r?.state?.selectors }));
  await sw.evaluate(`handleMessage({type:"setConfig", tabId:${tabId}, selectors:["#late"], intervalSec:120}, {})`);
  r = await sw.evaluate(`handleMessage({type:"getState", fromPopup:true, tabId:${tabId}}, {})`);
  check("later popup opens don't reload them", r?.restored === false && JSON.stringify(r.state.selectors) === '["#late"]' &&
    r.state.intervalSec === 120, JSON.stringify({ restored: r?.restored, sel: r?.state?.selectors }));
  await sw.evaluate(`api.storage.local.clear()`);
} catch (e) {
  failures++;
  console.log(`  FAIL  ${e.message}`);
} finally {
  sw?.close();
  page?.close();
  chrome.kill();
  server.close();
  await sleep(300);
  fs.rmSync(profile, { recursive: true, force: true });
}

if (failures) {
  console.log(`\n${failures} e2e check(s) failed`);
  process.exit(1);
}
console.log("\nall e2e checks passed");
process.exit(0);
