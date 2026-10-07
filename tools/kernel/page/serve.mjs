#!/usr/bin/env node
// The kernel page, served locally: node tools/kernel/page/serve.mjs [--port 4748] [--no-specs]
// Extracts once at start (TLC and vitest take ~15 s); POST /rebuild re-extracts.
import { readFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { extract } from "./extract.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const flag = (name) => process.argv.indexOf(`--${name}`);
const port = Number(
  flag("port") > 0 ? process.argv[flag("port") + 1] : (process.env.KERNEL_PAGE_PORT ?? 4748),
);
const withSpecs = flag("no-specs") < 0;

const build = () => {
  console.log(`[kernel] extracting${withSpecs ? " (runs TLC and vitest)" : ""}…`);
  const data = extract({ withSpecs });
  console.log(`[kernel] extracted in ${data.ms}ms`);
  return JSON.stringify(data);
};

let data = build();
const page = readFileSync(join(here, "index.html"));

http
  .createServer((req, res) => {
    if (req.url === "/data.json") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(data);
    }
    if (req.url === "/rebuild" && req.method === "POST") {
      data = build();
      res.writeHead(204);
      return res.end();
    }
    if (req.url === "/" || req.url === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(page);
    }
    res.writeHead(404);
    res.end();
  })
  .listen(port, "127.0.0.1", () => console.log(`[kernel] http://127.0.0.1:${port}`));
