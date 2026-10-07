import { AgentickError } from "@agentick/spec";
export { AgentickError, registerAgentickError } from "@agentick/spec";

/** The class an operation may fail with; `errors: [...]` on a descriptor infers its `E`. */
export type ErrorClass<E> = abstract new (...args: never) => E;

/** Narrows a failure by its tag: within a typed channel to that member, from `unknown` to the tag. */
export function isTag<E extends AgentickError, T extends E["_tag"]>(
  error: E,
  tag: T,
): error is Extract<E, { readonly _tag: T }>;
export function isTag<T extends string>(
  error: unknown,
  tag: T,
): error is AgentickError & { readonly _tag: T };
export function isTag(error: unknown, tag: string): boolean {
  return error instanceof AgentickError && error._tag === tag;
}
