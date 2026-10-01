import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { extract, refIndex, resolveAtlas } from "../extract.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..");
const { Window } = await import(
  path.join(repo, "node_modules/.pnpm/happy-dom@17.6.3/node_modules/happy-dom/lib/index.js")
);

function serveFrom(repo) {
  const { system, sources, symbols } = extract(repo);
  const read = (name) =>
    JSON.parse(fs.readFileSync(path.join(repo, "docs/site/atlas", `${name}.json`), "utf8"));
  const concepts = read("concepts");
  const index = refIndex(Object.assign({}, ...Object.values(sources)), symbols);
  const curated = resolveAtlas({ curated: read("curated"), concepts }, index, system);
  const routes = {
    "data/system.json": system,
    "data/curated.json": curated,
    "api/layout": {},
    "api/notes": {},
    "api/concepts": concepts,
  };
  for (const [dir, files] of Object.entries(sources)) routes[`source/${dir}.json`] = files;
  return { system, curated, concepts, routes };
}

function canvasContext() {
  const ctx = new Proxy(
    {},
    {
      get(target, key) {
        if (key in target) return target[key];
        if (key === "measureText") return (s) => ({ width: String(s).length * 6 });
        return () => ctx;
      },
      set(target, key, value) {
        target[key] = value;
        return true;
      },
    },
  );
  return ctx;
}

async function openPage(routes) {
  const window = new Window({
    url: "http://localhost:4747/",
    width: 1400,
    height: 900,
    settings: {
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
      handleDisabledFileLoadingAsSuccess: true,
    },
  });
  const errors = [];
  window.addEventListener("error", (e) => errors.push(e.error ?? e.message));
  window.console.error = (...args) => errors.push(args.join(" "));
  const sources = [];
  const views = [];
  window.fetch = async (url, init) => {
    const key = String(url)
      .replace(/^https?:\/\/[^/]+\//, "")
      .replace(/^\//, "");
    if (key === "api/view" && init?.method === "PUT") {
      views.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({}) };
    }
    const body = routes[key];
    return {
      ok: body !== undefined,
      status: body === undefined ? 404 : 200,
      json: async () => structuredClone(body ?? null),
    };
  };
  window.EventSource = class {
    constructor() {
      sources.push(this);
      this.listeners = {};
    }
    addEventListener(name, fn) {
      this.listeners[name] = fn;
    }
    emit(name, data = {}) {
      this.listeners[name]?.({ data: JSON.stringify(data) });
    }
    close() {}
  };
  window.Path2D = class {
    moveTo() {}
    lineTo() {}
    quadraticCurveTo() {}
    bezierCurveTo() {}
    arc() {}
    rect() {}
    closePath() {}
  };
  window.HTMLCanvasElement.prototype.getContext = () => canvasContext();
  const html = fs.readFileSync(path.join(repo, "tools/atlas/index.html"), "utf8");
  window.document.write(html);
  await settle(window);
  return { window, document: window.document, errors, views, events: () => sources[0] };
}

const settle = async (window) => {
  for (let i = 0; i < 5; i++) await new Promise((r) => window.setTimeout(r, 20));
};

async function search(page, q, kind) {
  const input = page.document.querySelector("#q");
  input.value = q;
  input.dispatchEvent(new page.window.Event("input"));
  const hit = [...page.document.querySelectorAll("#results button")].find(
    (b) => b.querySelector(".k")?.textContent === kind && b.querySelector(".n")?.textContent === q,
  );
  assert.ok(hit, `search result ${kind} ${q}`);
  hit.click();
  await settle(page.window);
}

const text = (page, sel) => page.document.querySelector(sel)?.textContent ?? "";

test(
  "selecting a package, a file, a concept, a runtime object and a flow step updates the panel",
  { timeout: 60_000 },
  async (t) => {
    const { system, curated, concepts, routes } = serveFrom(repo);
    const page = await openPage(routes);
    t.after(async () => {
      await page.window.happyDOM.abort();
      await page.window.happyDOM.close();
    });
    assert.deepEqual(page.errors, []);

    await search(page, "session", "pkg");
    assert.equal(text(page, "#pane h2"), "@agentick/session");
    assert.match(text(page, "#crumbs"), /session/);

    const file = system.files.find(
      (f) => f.id === "packages/runtime/src/substrate/base-harness.ts",
    );
    await search(page, "base-harness.ts", "file");
    assert.equal(text(page, "#pane h2"), "base-harness.ts");
    assert.match(text(page, "#crumbs"), /substrate\/base-harness\.ts/);
    assert.equal(page.document.querySelector("#dock").hidden, false);
    assert.match(text(page, "#dock"), new RegExp(file.exports[0].name));

    const [conceptId, concept] = Object.entries(concepts)[0];
    await search(page, concept.name, "concept");
    assert.equal(page.document.querySelector("#pane .edit.name").value, concept.name);
    assert.match(text(page, "#crumbs"), new RegExp(concept.name));
    assert.ok(conceptId);

    const node = curated.ownership.nodes.find((n) => n.id === "session");
    await search(page, node.label, "runtime");
    assert.equal(text(page, "#pane h2"), node.label);
    assert.match(text(page, "#pane"), /Constructed in code/);
    assert.match(text(page, "#crumbs"), new RegExp(node.label.replace(/[()]/g, ".")));

    const flow = curated.flows[0];
    const flowSel = page.document.querySelector("#flowSel");
    flowSel.value = flow.id;
    flowSel.dispatchEvent(new page.window.Event("change"));
    await settle(page.window);
    page.document.querySelector("#stNext").click();
    await settle(page.window);
    const step = flow.steps[1];
    assert.equal(text(page, "#stNum"), `2/${flow.steps.length}`);
    assert.match(text(page, "#stNote"), new RegExp(`${step.file}:${step.line}`));
    assert.equal(text(page, "#pane h2"), step.file.split("/").pop());

    page.events().emit("curated");
    page.events().emit("system", { dirs: [] });
    await settle(page.window);

    page.document.querySelector('.tabs button[data-tab="findings"]').click();
    await settle(page.window);
    assert.match(text(page, "#pane"), /Drift/);

    assert.deepEqual(page.errors, []);
  },
);

test(
  "Claude's drive commands move the page and it reports what it shows",
  { timeout: 60_000 },
  async (t) => {
    const { curated, routes } = serveFrom(repo);
    const page = await openPage(routes);
    t.after(async () => {
      await page.window.happyDOM.abort();
      await page.window.happyDOM.close();
    });
    const reports = page.views;
    const drive = async (command) => {
      page.events().emit("drive", command);
      await settle(page.window);
      await new Promise((r) => page.window.setTimeout(r, 1000));
    };

    await drive({
      action: "show",
      target: "packages/runtime/src/substrate/base-harness.ts:120",
      caption: "Look here",
    });
    assert.equal(text(page, "#pane h2"), "base-harness.ts");
    assert.equal(page.document.querySelector("#caption").hidden, false);
    assert.match(text(page, "#captionText"), /Look here/);
    assert.deepEqual(reports.at(-1).selection, {
      kind: "file",
      id: "packages/runtime/src/substrate/base-harness.ts",
      line: 120,
    });

    await drive({ action: "highlight", targets: ["session", "tool-executor", "not-a-thing"] });
    assert.ok(reports.at(-1).selection === null);
    assert.match(text(page, "#toast"), /not-a-thing/);

    const flow = curated.flows[0];
    await drive({ action: "path", flow: flow.id, step: 3 });
    assert.equal(text(page, "#stNum"), `3/${flow.steps.length}`);
    assert.deepEqual(reports.at(-1).path, { id: flow.id, step: 3, of: flow.steps.length });

    await drive({ action: "clear" });
    assert.equal(page.document.querySelector("#caption").hidden, true);
    assert.deepEqual(page.errors, []);
  },
);
