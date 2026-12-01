// SPDX-License-Identifier: GPL-3.0-or-later
// Shadow-DOM-aware helpers, injected into the page before the picker, the text
// reader and the alarm banner. Exposed as window.__pcaDom (content-script world).
//
// Selector format: ordinary CSS, with ">>>" stepping into an element's shadow
// root. Each part is matched inside the shadow roots of the previous part's
// matches, e.g.  "shop-app >>> #cart > span"  =  span inside shop-app's shadow root.
// Closed shadow roots are reachable too (extension-only APIs).

window.__pcaDom = (() => {
  const api = globalThis.browser ?? globalThis.chrome;

  function shadowRootOf(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.shadowRoot) return el.shadowRoot;
    try {
      if (api?.dom?.openOrClosedShadowRoot) return api.dom.openOrClosedShadowRoot(el) || null; // Chrome
      if (typeof el.openOrClosedShadowRoot === "function") return el.openOrClosedShadowRoot() || null; // Firefox
    } catch {}
    return null;
  }

  const isShadowRoot = (n) => n?.nodeType === 11 && !!n.host;

  function queryAll(selector) {
    const parts = selector.split(">>>").map((s) => s.trim());
    if (parts.some((p) => !p)) throw new SyntaxError(`"${selector}" has an empty part around >>>`);
    let scopes = [document];
    let found = [];
    parts.forEach((part, i) => {
      found = [];
      for (const scope of scopes) found.push(...scope.querySelectorAll(part));
      if (i < parts.length - 1) scopes = found.map(shadowRootOf).filter(Boolean);
    });
    return [...new Set(found)];
  }

  // Innermost element at a point, descending into shadow roots.
  function elementFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    for (let depth = 0; el && depth < 50; depth++) {
      const root = shadowRootOf(el);
      if (!root) break;
      const inner = root.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  // Parent element, stepping out of a shadow root to its host.
  function parentOf(el) {
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode();
    return isShadowRoot(root) ? root.host : null;
  }

  // Selector for el that is unique within its own root (document or shadow root).
  function pathInRoot(el, root) {
    const esc = CSS.escape;
    const unique = (s) => {
      try {
        return root.querySelectorAll(s).length === 1;
      } catch {
        return false;
      }
    };
    if (el.id && unique("#" + esc(el.id))) return "#" + esc(el.id);
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      if (node !== el && node.id && unique("#" + esc(node.id))) {
        parts.unshift("#" + esc(node.id));
        break;
      }
      let part = esc(node.localName);
      const siblings = node.parentElement ? node.parentElement.children : node.parentNode === root ? root.children : null;
      if (siblings && node !== document.body) {
        const same = Array.from(siblings).filter((c) => c.localName === node.localName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = node.parentElement;
    }
    return parts.join(" > ");
  }

  function selectorFor(el) {
    const segments = [];
    let node = el;
    for (let depth = 0; node && depth < 50; depth++) {
      const root = node.getRootNode();
      segments.unshift(pathInRoot(node, root));
      if (!isShadowRoot(root)) break;
      node = root.host;
    }
    return segments.join(" >>> ");
  }

  function hasShadowInside(el) {
    if (shadowRootOf(el)) return true;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT);
    while (walker.nextNode()) if (shadowRootOf(walker.currentNode)) return true;
    return false;
  }

  // Rendered text of el including shadow content (follows slots like the
  // browser renders them). Falls back to innerText when there is no shadow DOM.
  function textOf(el) {
    if (!hasShadowInside(el)) return el.innerText ?? el.textContent ?? "";
    const out = [];
    const SKIP = new Set(["script", "style", "template", "noscript"]);
    const walk = (node) => {
      if (node.nodeType === 3) {
        out.push(node.data);
        return;
      }
      if (node.nodeType !== 1 && node.nodeType !== 11) return;
      if (node.nodeType === 1) {
        if (SKIP.has(node.localName)) return;
        if (node.localName === "br") {
          out.push("\n");
          return;
        }
        const display = getComputedStyle(node).display;
        if (display === "none") return;
        const block = !display.startsWith("inline") && display !== "contents";
        if (block) out.push("\n");
        const root = shadowRootOf(node);
        if (root) walk(root);
        else if (node.localName === "slot") {
          const assigned = node.assignedNodes({ flatten: true });
          (assigned.length ? assigned : node.childNodes).forEach(walk);
        } else node.childNodes.forEach(walk);
        if (block) out.push("\n");
        return;
      }
      node.childNodes.forEach(walk); // shadow root
    };
    walk(el);
    return out.join("");
  }

  return { shadowRootOf, queryAll, elementFromPoint, parentOf, selectorFor, textOf };
})();
