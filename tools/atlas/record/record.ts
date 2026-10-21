import { fileURLToPath } from "node:url";

import { recordToolAndAsk } from "./tool-and-ask.ts";
import { recordCrashAndResume } from "./crash-and-resume.ts";
import { recordJsxAndHooks } from "./jsx-and-hooks.tsx";
import { writeTape, type TapeMeta, type TapeRow } from "./tape.ts";

const specimens = fileURLToPath(new URL("../machine/specimens/", import.meta.url));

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
  const path = `${specimens}${name}.tape.jsonl`;
  writeTape(path, meta, rows);
  console.log(`${name}: ${rows.length} rows -> ${path}`);
}
process.exit(0);
