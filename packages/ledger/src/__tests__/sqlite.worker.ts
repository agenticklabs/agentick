import { createLedger } from "../engine.js";
import { sqlite } from "../sqlite.js";

const [path, idText, appendsText] = process.argv.slice(2) as [string, string, string];
const id = Number(idText);
const appends = Number(appendsText);
const encode = (text: string) => new TextEncoder().encode(text);

let backoffs = 0;
const ledger = createLedger(
  sqlite(path, { partitions: 4, synchronous: "OFF", sweepIntervalMs: 0 }),
  { observe: (event) => void (event.kind === "backoff" && backoffs++) },
);
const positions: number[] = [];
for (let i = 0; i < appends; i++) {
  const shared = await ledger.append("inbox/shared", {
    expect: "any",
    entries: [{ type: "w.shared", data: encode(`${id}:${i}`) }],
    writeId: `w${id}-shared-${i}`,
  });
  if (shared.kind !== "ok") throw new Error(`shared append ${i} of worker ${id}: ${shared.kind}`);
  positions.push(shared.first);
  const own = await ledger.append(`own/${id}`, {
    expect: { next: i },
    entries: [{ type: "w.own", data: encode(`${id}:${i}`) }],
    writeId: `w${id}-own-${i}`,
  });
  if (own.kind !== "ok") throw new Error(`own append ${i} of worker ${id}: ${own.kind}`);
}
await ledger[Symbol.asyncDispose]();
process.send!({ positions, backoffs });
