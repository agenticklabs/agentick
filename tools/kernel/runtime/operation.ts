import type { Schema } from "./schema.ts";

/** Whether invoking the operation opens an Execution. */
export type Boundary = "always" | "child" | "auto" | "none";

export interface Operation<I, O> {
  readonly name: string;
  readonly input: Schema<I>;
  readonly output: Schema<O>;
  readonly boundary: Boundary;
}

export function operation<I, O>(
  name: string,
  spec: { input: Schema<I>; output: Schema<O>; boundary?: Boundary },
): Operation<I, O> {
  return Object.freeze({
    name,
    input: spec.input,
    output: spec.output,
    boundary: spec.boundary ?? "none",
  });
}
