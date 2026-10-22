import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { recordToolAndAsk } from "./tool-and-ask.ts";
import { recordCrashAndResume } from "./crash-and-resume.ts";
import { recordJsxAndHooks } from "./jsx-and-hooks.tsx";
import { writeTape, type TapeMeta, type TapeRow } from "./tape.ts";

const specimens = fileURLToPath(new URL("../machine/specimens/", import.meta.url));
const commit = execFileSync("git", ["rev-parse", "--short=9", "HEAD"], { encoding: "utf8" }).trim();
const generation = fileURLToPath(new URL(`../machine/generations/${commit}/`, import.meta.url));
mkdirSync(generation, { recursive: true });

const scenarios: Record<string, () => Promise<{ meta: TapeMeta; rows: TapeRow[] }>> = {
  "tool-and-ask": recordToolAndAsk,
  "jsx-and-hooks": recordJsxAndHooks,
  "crash-and-resume": recordCrashAndResume,
  "crash-and-resume-shared-journal": () => recordCrashAndResume({ journalSurvives: true }),
};

const requested = process.argv.slice(2);
for (const name of requested.length > 0 ? requested : Object.keys(scenarios)) {
  const record = scenarios[name];
  if (!record)
    throw new Error(`unknown scenario ${name}; known: ${Object.keys(scenarios).join(", ")}`);
  const { meta, rows } = await record();
  writeTape(`${specimens}${name}.tape.jsonl`, meta, rows);
  writeTape(`${generation}${name}.tape.jsonl`, meta, rows);
  console.log(`${name}: ${rows.length} rows -> specimens/ and generations/${commit}/`);
}
process.exit(0);
