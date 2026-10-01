import assert from "node:assert/strict";
import { test } from "node:test";
import { anchorRef, refIndex, resolveAtlas, resolveRef } from "../extract.mjs";

const A = "packages/a/src/a.ts";
const A2 = "packages/a/src/a2.ts";
const B = "packages/b/src/b.ts";

const source = (...lines) => lines.join("\n");
const original = source(
  "export function first() {",
  "  const total = compute(1);",
  "  return total;",
  "}",
  "export function second() {",
  "  const other = compute(2);",
  "  return other;",
  "}",
);
const symbols = {
  [A]: [
    { name: "first", start: 1, end: 4 },
    { name: "second", start: 5, end: 8 },
  ],
};
const ref = (line, index) => ({ file: A, line, ...anchorRef({ file: A, line }, index) });

test("a reference on its curated line is ok", () => {
  const index = refIndex({ [A]: original }, symbols);
  assert.deepEqual(resolveRef(ref(2, index), index), { status: "ok", file: A, line: 2 });
});

test("a reference whose line moved within the file is shifted to the new line", () => {
  const r = ref(6, refIndex({ [A]: original }, symbols));
  const edited = source("// header", "// header", original);
  const index = refIndex(
    { [A]: edited },
    {
      [A]: [
        { name: "first", start: 3, end: 6 },
        { name: "second", start: 7, end: 10 },
      ],
    },
  );
  assert.deepEqual(resolveRef(r, index), { status: "shifted", file: A, line: 8 });
});

test("a reference whose line left the file is found in another file, same package first", () => {
  const r = ref(2, refIndex({ [A]: original }, symbols));
  const rest = source("export function second() {", "  return 2;", "}");
  const moved = source("", "  const total = compute(1);");
  const index = refIndex(
    { [A]: rest, [B]: moved, [A2]: source("  const total = compute(1);") },
    {},
  );
  assert.deepEqual(resolveRef(r, index), { status: "moved", file: A2, line: 1 });
});

test("a reference whose line is gone everywhere is lost, pointing at its symbol if it remains", () => {
  const r = ref(2, refIndex({ [A]: original }, symbols));
  const edited = original.replace("compute(1)", "computeAll()");
  const index = refIndex({ [A]: edited }, symbols);
  assert.deepEqual(resolveRef(r, index), { status: "lost", file: A, line: 1 });
});

test("a generic line is anchored by its symbol and offset, not by the nearest match", () => {
  const r = ref(8, refIndex({ [A]: original }, symbols));
  assert.equal(r.text, "}");
  assert.equal(r.symbol, "second");
  assert.equal(r.offset, 3);
  const grown = original.replace(
    "  return total;",
    "  log(total);\n  log(total);\n  log(total);\n  return total;",
  );
  const index = refIndex(
    { [A]: grown },
    {
      [A]: [
        { name: "first", start: 1, end: 7 },
        { name: "second", start: 8, end: 11 },
      ],
    },
  );
  assert.deepEqual(resolveRef(r, index), { status: "shifted", file: A, line: 11 });
});

test("a generic line whose symbol is gone is lost rather than matched blindly", () => {
  const r = ref(8, refIndex({ [A]: original }, symbols));
  const index = refIndex({ [A]: original }, { [A]: [{ name: "first", start: 1, end: 4 }] });
  assert.equal(resolveRef(r, index).status, "lost");
});

test("a reference without captured text is unanchored until check --fix anchors it", () => {
  const index = refIndex({ [A]: original }, symbols);
  assert.equal(resolveRef({ file: A, line: 3 }, index).status, "unanchored");
  assert.equal(resolveRef({ file: A, line: 99 }, index).status, "lost");
});

test("resolveAtlas serves current lines for every curated reference without touching the document", () => {
  const step = ref(6, refIndex({ [A]: original }, symbols));
  const curated = { flows: [{ id: "f", steps: [{ action: "computes", ...step }] }] };
  const edited = source("// header", original);
  const index = refIndex(
    { [A]: edited },
    {
      [A]: [
        { name: "first", start: 2, end: 5 },
        { name: "second", start: 6, end: 9 },
      ],
    },
  );
  const served = resolveAtlas({ curated, concepts: {} }, index, { files: [], constructions: [] });
  assert.equal(served.flows[0].steps[0].line, 7);
  assert.equal(served.flows[0].steps[0].status, "shifted");
  assert.equal(curated.flows[0].steps[0].line, 6);
  assert.deepEqual(served.drift.counts, { ok: 0, shifted: 1, moved: 0, lost: 0, unanchored: 0 });
  assert.equal(served.drift.refs[0].path, "curated/flows/f/steps/0");
});
