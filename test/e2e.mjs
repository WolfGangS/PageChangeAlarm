// SPDX-License-Identifier: GPL-3.0-or-later
// End-to-end test of the Chrome build in a real headless Chromium.
//
// Serves a local page, loads build/chrome, and drives the extension's service
// worker over the DevTools protocol: start watching, verify refreshes, change
// the page, verify the alarm, verify dismiss, verify the element picker.
//
// Needs a Chromium that still allows --load-extension (Chromium or Chrome for
// Testing; branded Google Chrome 137+ does not). Set CHROME_PATH to choose it.
// Run after `node build.mjs`. Takes about 45 seconds.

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
let loads = 0;
const server = http.createServer((req, res) => {
  if (req.url === "/") loads++;
  res.setHeader("content-type", "text/html");
  res.end(
    `<!doctype html><title>Shop</title><h1>Shop</h1>` +
      `<div id="x"><span>${content}</span></div><p id="t">${Date.now()}</p>`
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
  const t = await sw.evaluate(`handleMessage({type:"test", tabId:${tabId}, selector:"#x"}, {})`);
  check("test selector finds element", t?.found === true && t.count === 1, JSON.stringify(t));
  check("text is normalized", t?.text === "in stock 5 items", JSON.stringify(t?.text));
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
  check("new content recorded", alarmed?.current === "out of stock", JSON.stringify(alarmed?.current));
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
  check("settings kept", dismissed.selector === "#x" && dismissed.intervalSec === 15, JSON.stringify(dismissed));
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
    return s.selector !== "#x" ? s.selector : null;
  }, 3000);
  check("picker produces selector", picked === "#x > span", JSON.stringify(picked));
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
