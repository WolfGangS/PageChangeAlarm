// SPDX-License-Identifier: GPL-3.0-or-later
// Element picker, injected into the page on demand.
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  if (window.__pcaPicker) window.__pcaPicker.cancel();

  const Z = "2147483647";
  const box = document.createElement("div");
  box.style.cssText =
    `all:initial;position:fixed;pointer-events:none;z-index:${Z};` +
    "border:2px solid #f59e0b;background:rgba(245,158,11,.18);border-radius:2px;" +
    "transition:all 60ms ease-out;display:none;";

  const bar = document.createElement("div");
  bar.style.cssText =
    `all:initial;position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:${Z};` +
    "pointer-events:none;max-width:min(720px,calc(100vw - 32px));box-sizing:border-box;" +
    "padding:10px 14px;border-radius:8px;background:#111827;color:#f9fafb;" +
    "font:13px/1.4 system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.4);";
  const hint = document.createElement("div");
  hint.textContent = "Click the element to watch  ·  ↑ / ↓ widen / narrow  ·  Enter select  ·  Esc cancel";
  const info = document.createElement("div");
  info.style.cssText =
    "all:initial;display:block;margin-top:4px;color:#fbbf24;font:12px/1.4 ui-monospace,monospace;" +
    "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
  bar.append(hint, info);

  const root = document.documentElement;
  root.append(box, bar);

  let current = null;
  const narrowStack = [];

  const dom = window.__pcaDom; // from dom.js, injected just before this file
  const cssPath = (el) => dom.selectorFor(el);

  function draw() {
    if (!current) {
      box.style.display = "none";
      info.textContent = "";
      return;
    }
    const r = current.getBoundingClientRect();
    Object.assign(box.style, {
      display: "block",
      left: r.left - 2 + "px",
      top: r.top - 2 + "px",
      width: r.width + "px",
      height: r.height + "px",
    });
    const text = dom.textOf(current).replace(/\s+/g, " ").trim();
    info.textContent = cssPath(current) + (text ? `  —  "${text.slice(0, 80)}${text.length > 80 ? "…" : ""}"` : "");
  }

  function setCurrent(el, keepStack = false) {
    if (!el || el === box || el === bar || bar.contains(el)) return;
    if (!keepStack) narrowStack.length = 0;
    current = el;
    draw();
  }

  const swallow = (e) => {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  };

  function onMove(e) {
    const el = dom.elementFromPoint(e.clientX, e.clientY);
    if (el && el !== current) setCurrent(el);
  }

  function onClick(e) {
    swallow(e);
    const el = dom.elementFromPoint(e.clientX, e.clientY);
    if (el && !narrowStack.length) current = el;
    pick();
  }

  function onKey(e) {
    if (e.key === "Escape") {
      swallow(e);
      cancel();
    } else if (e.key === "ArrowUp" && current && dom.parentOf(current) && dom.parentOf(current) !== document.documentElement) {
      swallow(e);
      narrowStack.push(current);
      setCurrent(dom.parentOf(current), true);
    } else if (e.key === "ArrowDown" && narrowStack.length) {
      swallow(e);
      setCurrent(narrowStack.pop(), true);
    } else if (e.key === "Enter" && current) {
      swallow(e);
      pick();
    }
  }

  const blockers = ["mousedown", "mouseup", "pointerdown", "pointerup", "dblclick", "contextmenu", "auxclick"];
  const opts = { capture: true };

  function cleanup() {
    document.removeEventListener("mousemove", onMove, opts);
    document.removeEventListener("click", onClick, opts);
    document.removeEventListener("keydown", onKey, opts);
    window.removeEventListener("scroll", draw, opts);
    window.removeEventListener("resize", draw, opts);
    blockers.forEach((t) => document.removeEventListener(t, swallow, opts));
    box.remove();
    bar.remove();
    window.__pcaPicker = null;
  }

  function cancel() {
    cleanup();
  }

  function toast(text) {
    const t = document.createElement("div");
    t.textContent = text;
    t.style.cssText =
      `all:initial;position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:${Z};` +
      "padding:10px 14px;border-radius:8px;background:#065f46;color:#fff;max-width:calc(100vw - 32px);" +
      "box-sizing:border-box;font:13px/1.4 system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.4);";
    root.append(t);
    setTimeout(() => t.remove(), 4000);
  }

  function pick() {
    if (!current) return;
    const selector = cssPath(current);
    cleanup();
    try {
      Promise.resolve(api.runtime.sendMessage({ type: "picked", selector, index: window.__pcaPickIndex ?? 0 })).catch(() => {});
    } catch {}
    toast("Element selected. Click the Page Change Alarm icon to start watching.");
  }

  document.addEventListener("mousemove", onMove, opts);
  document.addEventListener("click", onClick, opts);
  document.addEventListener("keydown", onKey, opts);
  window.addEventListener("scroll", draw, opts);
  window.addEventListener("resize", draw, opts);
  blockers.forEach((t) => document.addEventListener(t, swallow, opts));

  window.__pcaPicker = { cancel };
})();
