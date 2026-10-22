#!/usr/bin/env node
// The System Atlas, served locally: node tools/atlas/serve.mjs [--port 4747] [--editor vscode|cursor|webstorm|zed]
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extract, refIndex, resolveAtlas } from "./extract.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const dataDir = path.join(repo, "docs/site/atlas");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : (process.env[`ATLAS_${name.toUpperCase()}`] ?? fallback);
};
const port = Number(arg("port", 4747));
const editor = arg("editor", "vscode");

const docFile = (name) => path.join(dataDir, `${name}.json`);
const readDoc = (name) => {
  try {
    return JSON.parse(fs.readFileSync(docFile(name), "utf8"));
  } catch {
    return {};
  }
};
const ownWrites = new Map();
function writeDoc(name, value) {
  fs.mkdirSync(dataDir, { recursive: true });
  const body = JSON.stringify(value, null, 2) + "\n";
  const tmp = docFile(name) + ".tmp";
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, docFile(name));
  ownWrites.set(name, body);
  if (name === "concepts") refreshCurated();
}

let current = rebuild();
function rebuild() {
  const t0 = performance.now();
  const { system, sources, symbols } = extract(repo);
  system.editor = editor;
  const json = JSON.stringify(system);
  const index = refIndex(Object.assign({}, ...Object.values(sources)), symbols);
  console.log(
    `[atlas] extracted ${system.files.length} files in ${Math.round(performance.now() - t0)}ms`,
  );
  return { system, sources, json, index, curated: resolveCurated(system, index) };
}
function resolveCurated(system, index) {
  if (!fs.existsSync(docFile("curated"))) return null;
  return JSON.stringify(
    resolveAtlas({ curated: readDoc("curated"), concepts: readDoc("concepts") }, index, system),
  );
}
function refreshCurated() {
  const next = resolveCurated(current.system, current.index);
  if (next === current.curated) return;
  current.curated = next;
  broadcast("curated", {});
}

const clients = new Set();
let view = null;
function broadcast(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(frame);
}

let pendingDirs = new Set();
let rebuildTimer;
fs.watch(path.join(repo, "packages"), { recursive: true }, (_, file) => {
  if (!file || !/\/src\/.*\.tsx?$/.test(file) || /node_modules|\/dist\//.test(file)) return;
  pendingDirs.add(file.split(path.sep)[0]);
  clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(() => {
    const dirs = [...pendingDirs];
    pendingDirs = new Set();
    try {
      current = rebuild();
      broadcast("system", { dirs });
    } catch (error) {
      console.error("[atlas] extract failed:", error.message);
    }
  }, 300);
});
fs.mkdirSync(dataDir, { recursive: true });
fs.watch(dataDir, (_, file) => {
  const name = file?.replace(/\.json$/, "");
  if (!name || !["notes", "layout", "curated", "concepts"].includes(name)) return;
  let body;
  try {
    body = fs.readFileSync(docFile(name), "utf8");
  } catch {
    return;
  }
  if (ownWrites.get(name) === body) return;
  ownWrites.set(name, body);
  if (name === "curated") current.curated = resolveCurated(current.system, current.index);
  broadcast(name, {});
  if (name === "concepts") refreshCurated();
});

const types = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json",
  ".js": "text/javascript",
};
const send = (res, status, body, type = "application/json") => {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
};
const readBody = (req) =>
  new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (error) {
        reject(error);
      }
    });
  });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  try {
    if (p === "/" || p === "/index.html")
      return send(res, 200, fs.readFileSync(path.join(here, "index.html")), types[".html"]);
    if (p === "/machine" || p === "/machine.html")
      return send(res, 200, fs.readFileSync(path.join(here, "machine.html")), types[".html"]);
    const part = p.match(/^\/machine\/([\w.-]+\.js)$/);
    if (part)
      return send(
        res,
        200,
        fs.readFileSync(path.join(here, "machine", part[1])),
        "text/javascript; charset=utf-8",
      );
    if (p === "/lineup" || p === "/lineup.html")
      return send(res, 200, fs.readFileSync(path.join(here, "lineup.html")), types[".html"]);
    if (p === "/specimens") {
      const dir = path.join(here, "machine", "specimens");
      const names = fs.existsSync(dir)
        ? fs.readdirSync(dir).filter((f) => f.endsWith(".tape.jsonl"))
        : [];
      return send(res, 200, JSON.stringify(names));
    }
    if (p === "/generations") {
      const root = path.join(here, "machine", "generations");
      const generations = fs.existsSync(root)
        ? fs.readdirSync(root).map((commit) => {
            const names = fs
              .readdirSync(path.join(root, commit))
              .filter((f) => f.endsWith(".tape.jsonl"));
            const meta = JSON.parse(
              fs.readFileSync(path.join(root, commit, names[0]), "utf8").split("\n")[0],
            );
            return { commit, recordedAt: meta.recordedAt, names };
          })
        : [];
      generations.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
      return send(res, 200, JSON.stringify(generations));
    }
    const generation = p.match(/^\/generations\/(\w+)\/([\w.-]+\.tape\.jsonl)$/);
    if (generation) {
      const file = path.join(here, "machine", "generations", generation[1], generation[2]);
      return fs.existsSync(file)
        ? send(res, 200, fs.readFileSync(file), "application/x-ndjson")
        : send(res, 404, "{}");
    }
    const specimen = p.match(/^\/specimens\/([\w.-]+\.tape\.jsonl)$/);
    if (specimen) {
      const file = path.join(here, "machine", "specimens", specimen[1]);
      return fs.existsSync(file)
        ? send(res, 200, fs.readFileSync(file), "application/x-ndjson")
        : send(res, 404, "{}");
    }
    if (p === "/data/system.json") return send(res, 200, current.json);
    if (p === "/data/curated.json")
      return current.curated ? send(res, 200, current.curated) : send(res, 404, "{}");
    const src = p.match(/^\/source\/([\w.-]+)\.json$/);
    if (src)
      return current.sources[src[1]]
        ? send(res, 200, JSON.stringify(current.sources[src[1]]))
        : send(res, 404, "{}");
    if (p === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write(": connected\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    if (p === "/api/view") {
      if (req.method === "PUT") {
        view = { ...(await readBody(req)), at: new Date().toISOString() };
        return send(res, 200, "{}");
      }
      return send(
        res,
        200,
        JSON.stringify(view ?? { at: null, note: "No page has reported its view yet." }, null, 2),
      );
    }
    if (p === "/api/drive" && req.method === "POST") {
      const command = await readBody(req);
      if (!clients.size) return send(res, 409, JSON.stringify({ error: "No atlas page is open." }));
      broadcast("drive", command);
      return send(res, 200, JSON.stringify({ delivered: clients.size }));
    }
    const doc = p.match(/^\/api\/(notes|layout|concepts)(?:\/([\w.:@+~-]+))?$/);
    if (doc) {
      const [, name, id] = doc;
      const all = readDoc(name);
      if (req.method === "GET") return send(res, 200, JSON.stringify(id ? (all[id] ?? null) : all));
      if (!id) return send(res, 400, JSON.stringify({ error: "an id is required" }));
      if (req.method === "DELETE") delete all[id];
      else if (req.method === "PUT") all[id] = await readBody(req);
      else if (req.method === "PATCH") all[id] = { ...(all[id] ?? {}), ...(await readBody(req)) };
      else return send(res, 405, "{}");
      writeDoc(name, all);
      broadcast(name, { id, from: req.headers["x-atlas-client"] });
      return send(res, 200, JSON.stringify(all[id] ?? null));
    }
    send(res, 404, "{}");
  } catch (error) {
    send(res, 500, JSON.stringify({ error: String(error?.message ?? error) }));
  }
});
server.listen(port, "127.0.0.1", () =>
  console.log(`[atlas] http://localhost:${port}  (editor links: ${editor})`),
);
