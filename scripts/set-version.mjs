#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Sets the version in src/manifest.json and package.json.
//
//   node scripts/set-version.mjs 1.2.3
//   node scripts/set-version.mjs v1.2.3     (a leading "v" is stripped, so a git tag works)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = process.argv[2] ?? "";
const version = arg.replace(/^v/, "");

// Browser extension versions must be 1-4 dot-separated integers (0-65535, no leading zeros).
const part = "(0|[1-9]\\d{0,4})";
if (!new RegExp(`^${part}(\\.${part}){0,3}$`).test(version) || version.split(".").some((n) => Number(n) > 65535)) {
  console.error(`Invalid version "${arg}". Expected something like 1.2.3 or v1.2.3.`);
  process.exit(1);
}

for (const file of ["src/manifest.json", "package.json"]) {
  const p = path.join(ROOT, file);
  const json = JSON.parse(fs.readFileSync(p, "utf8"));
  const old = json.version;
  json.version = version;
  fs.writeFileSync(p, JSON.stringify(json, null, 2) + "\n");
  console.log(old === version ? `${file}: ${version} (unchanged)` : `${file}: ${old} -> ${version}`);
}
