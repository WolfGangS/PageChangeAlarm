// SPDX-License-Identifier: GPL-3.0-or-later
// Static checks on the source and the build output. Run after `node build.mjs`.
// No dependencies; exits non-zero on the first failing group.

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "src");
const BUILD = path.join(ROOT, "build");

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ok    ${name}`);
  } catch (e) {
    failures++;
    console.log(`  FAIL  ${name}\n        ${e.message}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const src = readJson(path.join(SRC, "manifest.json"));

console.log("source");
for (const f of fs.readdirSync(SRC).filter((f) => f.endsWith(".js"))) {
  check(`syntax ${f}`, () => execFileSync(process.execPath, ["--check", path.join(SRC, f)], { stdio: "pipe" }));
}
check("manifest version is x.y.z", () => assert(/^\d+\.\d+\.\d+$/.test(src.version), `got "${src.version}"`));
check("package.json version matches manifest", () => {
  const pkg = readJson(path.join(ROOT, "package.json"));
  assert(pkg.version === src.version, `package.json ${pkg.version} != manifest ${src.version}`);
});
check("files referenced by HTML exist", () => {
  for (const html of fs.readdirSync(SRC).filter((f) => f.endsWith(".html"))) {
    const text = fs.readFileSync(path.join(SRC, html), "utf8");
    for (const [, ref] of text.matchAll(/(?:src|href)="([^"]+)"/g)) {
      if (/^[a-z]+:/i.test(ref)) continue;
      assert(fs.existsSync(path.join(SRC, ref)), `${html} references missing ${ref}`);
    }
  }
});
check("files injected by background.js exist", () => {
  const bg = fs.readFileSync(path.join(SRC, "background.js"), "utf8");
  const refs = [...bg.matchAll(/(?:url:\s*|getURL\()"([^"]+)"/g)].map((m) => m[1]);
  for (const [, list] of bg.matchAll(/files:\s*\[([^\]]*)\]/g)) refs.push(...[...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
  assert(refs.includes("dom.js") && refs.includes("picker.js"), `expected dom.js and picker.js among ${refs}`);
  for (const ref of refs) assert(fs.existsSync(path.join(SRC, ref)), `background.js references missing ${ref}`);
});

function checkBuild(name, pkgExt, expect) {
  console.log(`build: ${name}`);
  const dir = path.join(BUILD, name);
  const m = readJson(path.join(dir, "manifest.json"));
  check("manifest_version 3", () => assert(m.manifest_version === 3, `got ${m.manifest_version}`));
  check("version matches source", () => assert(m.version === src.version, `got ${m.version}`));
  check("icons exist", () => {
    for (const p of [...Object.values(m.icons), ...Object.values(m.action.default_icon)])
      assert(fs.existsSync(path.join(dir, p)), `missing ${p}`);
  });
  check("popup exists", () => assert(fs.existsSync(path.join(dir, m.action.default_popup)), "missing popup"));
  check("LICENSE included", () => assert(fs.existsSync(path.join(dir, "LICENSE")), "missing LICENSE"));
  check("background config", () => expect(m, dir));
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".js"))) {
    check(`syntax ${f}`, () => execFileSync(process.execPath, ["--check", path.join(dir, f)], { stdio: "pipe" }));
  }
  check(`package .${pkgExt} is a valid zip with all files`, () => {
    const pkg = path.join(BUILD, `page-change-alarm-${src.version}-${name}.${pkgExt}`);
    const buf = fs.readFileSync(pkg);
    const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    assert(eocd >= 0, "no end-of-central-directory record");
    const count = buf.readUInt16LE(eocd + 10);
    const listFiles = (d, rel = "") =>
      fs.readdirSync(path.join(d, rel), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? listFiles(d, path.join(rel, e.name)) : [e.name]
      );
    const onDisk = listFiles(dir).length;
    assert(count === onDisk, `zip has ${count} entries, build dir has ${onDisk}`);
  });
}

checkBuild("chrome", "zip", (m, dir) => {
  assert(m.background.service_worker === "background.js", "expected service_worker");
  assert(!m.background.scripts, "chrome build must not use background.scripts");
  assert(m.permissions.includes("offscreen"), "chrome build needs offscreen permission");
  assert(fs.existsSync(path.join(dir, "offscreen.html")), "missing offscreen.html");
  assert(!m.browser_specific_settings, "chrome build must not have browser_specific_settings");
});

checkBuild("firefox", "xpi", (m, dir) => {
  assert(Array.isArray(m.background.scripts) && m.background.scripts.includes("background.js"), "expected scripts");
  assert(!m.background.service_worker, "firefox build must not use service_worker");
  assert(!m.permissions.includes("offscreen"), "firefox build must not request offscreen");
  assert(!fs.existsSync(path.join(dir, "offscreen.html")), "offscreen.html should be excluded");
  assert(m.browser_specific_settings?.gecko?.id, "missing gecko id");
  for (const s of m.background.scripts) assert(fs.existsSync(path.join(dir, s)), `missing ${s}`);
});

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall static checks passed");
