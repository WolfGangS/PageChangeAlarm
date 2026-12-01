#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Serves the manual test pages in ./test on http://localhost:9000
// ("/" is test/shadow-root.html). No dependencies.
//
//   npm run serve:test          (PORT=8080 npm run serve:test for another port)

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "test");
const PORT = Number(process.env.PORT) || 9000;
const DEFAULT_PAGE = "shadow-root.html";
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css" };

const server = http.createServer((req, res) => {
  let rel;
  try {
    rel = decodeURIComponent(new URL(req.url, "http://localhost").pathname).replace(/^\/+/, "") || DEFAULT_PAGE;
  } catch {
    res.writeHead(400).end("Bad request");
    return;
  }
  const file = path.resolve(DIR, rel);
  if (!file.startsWith(DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    console.log(`404 ${req.url}`);
    return;
  }
  res.writeHead(200, {
    "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
    "cache-control": "no-store",
  });
  fs.createReadStream(file).pipe(res);
  console.log(`200 ${req.url}`);
});

server.on("error", (e) => {
  console.error(e.code === "EADDRINUSE" ? `Port ${PORT} is already in use. Try PORT=<port> npm run serve:test` : e.message);
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Serving ${path.relative(process.cwd(), DIR) || DIR}/ at http://localhost:${PORT}/  (Ctrl+C to stop)`);
  for (const f of fs.readdirSync(DIR).filter((f) => f.endsWith(".html"))) console.log(`  http://localhost:${PORT}/${f === DEFAULT_PAGE ? "" : f}`);
});
