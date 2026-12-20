/**
 * The text psychoscript runs, built around the text the model wrote.
 *
 * psychoscript answers `undefined`, a missing `return` and `null` alike as `null`, so the program
 * runs as the body of an async function whose answer comes back boxed: `[]` is no value, `[v]`
 * is `v`. Line 1 is ours: a `console` that writes through the host, and a freeze over every
 * binding that holds data. The model's program starts on line 2, and {@link programLines} shifts
 * every location psychoscript reports back by one.
 */

import type { CodeThrown } from "@agentick/code";

/** The host function the program's `console` writes through. Reserved: no binding may take it. */
export const WRITE = "__agentick_write";

const CONSOLE =
  "(() => {" +
  " const shown = (value) => { if (typeof value === 'string') return value;" +
  " try { const json = JSON.stringify(value); return json === undefined ? String(value) : json; }" +
  " catch { return String(value); } };" +
  ` const to = (stream) => (...values) => { ${WRITE}(stream, values.map(shown).join(' ') + '\\n'); };` +
  " return Object.freeze({ log: to('stdout'), info: to('stdout'), debug: to('stdout')," +
  " warn: to('stderr'), error: to('stderr') }); })()";

const FREEZE =
  "(value) => { if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return;" +
  " Object.freeze(value); for (const key of Object.keys(value)) freeze(value[key]); }";

export interface ProgramFrame {
  /** Bindings that hold data, frozen before the program runs. */
  readonly frozen: readonly string[];
  /** False when the caller bound a `console` of its own, which then wins. */
  readonly console: boolean;
}

export function programText(source: string, frame: ProgramFrame): string {
  const prelude = [
    frame.console ? `const console = ${CONSOLE};` : "",
    frame.frozen.length === 0
      ? ""
      : `(() => { const freeze = ${FREEZE}; ${frame.frozen.map((name) => `freeze(${name});`).join(" ")} })();`,
    "return await (async () => {",
  ];
  return `${prelude.join(" ")}\n${source}\n})().then((value) => (value === undefined ? [] : [value]));`;
}

/** The boxed answer {@link programText} returns, read back. */
export function unboxed(
  value: unknown,
): { readonly answered: true; readonly value: unknown } | { readonly answered: false } {
  if (Array.isArray(value) && value.length === 1) return { answered: true, value: value[0] };
  return { answered: false };
}

/** Locations in the wrapped text, renumbered to the lines the model wrote. */
export function programLines(text: string): string {
  return text.replace(/<program>:(\d+):(\d+)/g, (whole, line: string, column: string) => {
    const shifted = Number(line) - 1;
    return shifted < 1 ? whole : `<program>:${shifted}:${column}`;
  });
}

/**
 * What the program raised, from psychoscript's report of it. The report reads as Node prints an
 * uncaught error — `Name: message` and the program's stack — so the first line splits into the
 * two fields and the whole report is the stack.
 */
export function thrownFrom(report: string): CodeThrown {
  const [first = report] = report.split("\n", 1);
  const named = /^([A-Za-z_$][\w$]*): ([\s\S]*)$/.exec(first);
  if (named !== null) return { name: named[1]!, message: named[2]!, stack: report };
  return { message: first.replace(/^Uncaught /, ""), stack: report };
}
