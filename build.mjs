#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Builds browser-specific extensions from ./src into ./build.
//
//   build/chrome/                         unpacked Chrome extension
//   build/firefox/                        unpacked Firefox extension
//   build/page-change-alarm-<ver>-chrome.zip
//   build/page-change-alarm-<ver>-firefox.xpi
//
// No dependencies: node build.mjs  (or: npm run build)

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(ROOT, "src");
const OUT = path.join(ROOT, "build");

const base = JSON.parse(fs.readFileSync(path.join(SRC, "manifest.json"), "utf8"));

const targets = {
  chrome: {
    ext: "zip",
    exclude: [],
    manifest(m) {
      m.background = { service_worker: "background.js" };
      delete m.browser_specific_settings;
      return m;
    },
  },
  firefox: {
    ext: "xpi",
    // Firefox has no offscreen documents; the background page plays the sound itself.
    exclude: ["offscreen.html", "offscreen.js"],
    manifest(m) {
      m.background = { scripts: ["sound.js", "background.js"] };
      m.permissions = m.permissions.filter((p) => p !== "offscreen");
      return m;
    },
  },
};

function listFiles(dir, rel = "") {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((d) => {
    const r = path.posix.join(rel, d.name);
    if (d.name.startsWith(".")) return [];
    return d.isDirectory() ? listFiles(dir, r) : [r];
  });
}

// --- minimal ZIP writer (deflate, no external tools) -----------------------
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(entries) {
  // Fixed timestamp (1980-01-01) so builds are reproducible.
  const DOS_TIME = 0, DOS_DATE = (0 << 9) | (1 << 5) | 1;
  const locals = [], centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const comp = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6); // UTF-8 names
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt16LE(DOS_TIME, 10);
    lh.writeUInt16LE(DOS_DATE, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(DOS_TIME, 12);
    ch.writeUInt16LE(DOS_DATE, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + comp.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

// --- build -----------------------------------------------------------------
const only = process.argv.slice(2);
const selected = only.length ? only : Object.keys(targets);
for (const t of selected) if (!targets[t]) throw new Error(`Unknown target "${t}" (use: ${Object.keys(targets).join(", ")})`);

fs.mkdirSync(OUT, { recursive: true });
const files = listFiles(SRC).filter((f) => f !== "manifest.json");

for (const name of selected) {
  const t = targets[name];
  const dir = path.join(OUT, name);
  fs.rmSync(dir, { recursive: true, force: true });

  const manifest = t.manifest(structuredClone(base));
  const entries = [{ name: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2) + "\n") }];
  for (const f of files) {
    if (t.exclude.includes(f)) continue;
    entries.push({ name: f, data: fs.readFileSync(path.join(SRC, f)) });
  }
  entries.push({ name: "LICENSE", data: fs.readFileSync(path.join(ROOT, "LICENSE")) });
  entries.sort((a, b) => (a.name === "manifest.json" ? -1 : b.name === "manifest.json" ? 1 : a.name.localeCompare(b.name)));

  for (const e of entries) {
    const p = path.join(dir, e.name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, e.data);
  }

  const pkg = path.join(OUT, `page-change-alarm-${base.version}-${name}.${t.ext}`);
  for (const old of fs.readdirSync(OUT)) {
    if (old.startsWith("page-change-alarm-") && old.endsWith(`-${name}.${t.ext}`)) fs.rmSync(path.join(OUT, old));
  }
  fs.writeFileSync(pkg, zip(entries));
  console.log(`${name.padEnd(8)} ${entries.length} files -> ${path.relative(ROOT, dir)}/ and ${path.relative(ROOT, pkg)}`);
}
