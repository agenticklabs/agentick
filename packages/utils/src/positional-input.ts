import { isObject } from "./predicates.js";

/**
 * A verb's command input from either call shape: the input object whole —
 * `set({ key: "plan", value: "Pro" })` — or its fields positionally —
 * `set("plan", "Pro")`. A string first argument selects the positional form,
 * which must supply every field in `fields` order.
 */
export function positionalInput<I extends object>(
  verb: string,
  fields: readonly [keyof I & string, ...(keyof I & string)[]],
  args: readonly unknown[],
): I {
  const [first] = args;
  if (typeof first === "string" && args.length === fields.length) {
    return Object.fromEntries(fields.map((field, i) => [field, args[i]])) as I;
  }
  if (isObject(first) && args.length === 1) return first as I;
  throw new TypeError(
    `${verb}: call ${verb}(${fields.join(", ")}) or ${verb}({ ${fields.join(", ")} }); got ${describeArgs(args)}`,
  );
}

function describeArgs(args: readonly unknown[]): string {
  if (args.length === 0) return "no arguments";
  return `(${args.map((arg) => (arg === null ? "null" : typeof arg)).join(", ")})`;
}
