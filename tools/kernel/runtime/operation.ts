import { CommandDeclarationError } from "@agentick/spec";
import type { ErrorClass } from "./errors.ts";
import type { Schema } from "./schema.ts";

/** Whether invoking the operation opens an Execution. */
export type Boundary = "always" | "child" | "auto" | "none";

/** Declares `O = ReadableStream<C>`: every chunk is validated against `stream` as it passes. */
export interface StreamOutput<C> {
  readonly stream: Schema<C>;
}

export const stream = <C>(chunk: Schema<C>): StreamOutput<C> => Object.freeze({ stream: chunk });

export type Output<O> = Schema<O> | (O extends ReadableStream<infer C> ? StreamOutput<C> : never);

/** `E` is the operation's own failure channel; every procedure adds `ProcedureErrorChannel`. */
export interface Operation<I, O, E = never> {
  readonly name: string;
  readonly surface: string;
  readonly input: Schema<I>;
  readonly output: Output<O>;
  readonly errors: readonly ErrorClass<E>[];
  readonly boundary: Boundary;
}

type Classes = readonly ErrorClass<unknown>[];

/** The union of instances of the declared error classes. */
export type Raised<X extends Classes> = InstanceType<X[number]>;

interface Spec<I, Out, X extends Classes> {
  readonly surface: string;
  readonly input: Schema<I>;
  readonly output: Out;
  readonly errors?: X;
  readonly boundary?: Boundary;
}

export function operation<I, C, const X extends Classes = []>(
  name: string,
  spec: Spec<I, StreamOutput<C>, X>,
): Operation<I, ReadableStream<C>, Raised<X>>;
export function operation<I, O, const X extends Classes = []>(
  name: string,
  spec: Spec<I, Schema<O>, X>,
): Operation<I, O, Raised<X>>;
export function operation<I, O>(
  name: string,
  spec: Spec<I, Output<O>, Classes>,
): Operation<I, O, unknown> {
  if (!name.startsWith(`${spec.surface}:`)) {
    const reason = `operation prefix must match the declaring surface "${spec.surface}"`;
    throw new CommandDeclarationError({ command: name, reason });
  }
  return Object.freeze({
    name,
    surface: spec.surface,
    input: spec.input,
    output: spec.output,
    errors: spec.errors ?? [],
    boundary: spec.boundary ?? "none",
  });
}

export const isStreamOutput = <O>(output: Output<O>): output is StreamOutput<unknown> & Output<O> =>
  "stream" in output;
