/**
 * `@agentick/app/react` — React-defaulted `createApp` entry point.
 *
 * Thin wrapper over `@agentick/app`'s `createApp` that defaults
 * `options.compiler` to `reactCompiler()` when not supplied.
 * Adopters writing React agents do:
 *
 * ```ts
 * import { createApp } from "@agentick/app/react";
 *
 * const app = await createApp(<Agent />, {
 *   model: openai("gpt-4o"),
 * });
 * ```
 *
 * The root is an element; the React compiler is wired automatically. Adopters who
 * want to customize the compiler (custom contributors, devtools opt-in,
 * etc.) pass an explicit `compiler: reactCompiler({ ... })` to
 * override the default.
 *
 * Adopters using a non-React compiler import directly from
 * `@agentick/app` and pass their own compiler factory; the React-
 * specific wiring stays out of their dependency graph.
 *
 * Everything else from `@agentick/app` is re-exported here for
 * single-import convenience.
 */

import type { ReactElement } from "react";
import { reactCompiler } from "@agentick/compiler-react";
import type { CompilerFactory, CompilerProtocol } from "@agentick/spec";

import { createApp as baseCreateApp, type CreateAppOptions } from "./create-app.js";
import type { AppHarness } from "./harness.js";
import { run as baseRun, type RunHandle, type RunOptions } from "./run.js";

export type ReactCreateAppOptions<P = unknown> = Omit<
  CreateAppOptions<P, ReactElement>,
  "compiler"
> & {
  /** Defaults to `reactCompiler()`. */
  readonly compiler?: CompilerProtocol | CompilerFactory<ReactElement>;
};

/** `createApp(<Agent />)`; a component (`createApp(Agent)`) is a type error. */
export async function createApp<P = unknown>(
  root: ReactElement,
  options: ReactCreateAppOptions<P> = {},
): Promise<AppHarness<P, ReactElement>> {
  return baseCreateApp<P, ReactElement>(root, {
    ...options,
    compiler: options.compiler ?? reactCompiler(),
  });
}

/**
 * React-defaulted `run()` — one-shot execution with the React
 * compiler wired automatically. See `@agentick/app`'s `run`.
 *
 * ```ts
 * const result = await run(<Agent />, { model: openai("gpt-4o"), messages }).result;
 * ```
 */
export function run<P = unknown>(
  root: ReactElement,
  options: Omit<RunOptions<P, ReactElement>, "compiler"> & ReactCreateAppOptions<P> = {},
): RunHandle {
  return baseRun<P, ReactElement>(root, {
    ...options,
    compiler: options.compiler ?? reactCompiler(),
  });
}

// Re-export the rest of the public surface so adopters can pull
// everything from this subpath.
export { AppHarness, type AppHarnessOptions } from "./harness.js";
export { type CreateAppOptions } from "./create-app.js";
export type { ReactElement } from "react";
export { type RunHandle, type RunOptions } from "./run.js";
export {
  createTelemetry,
  buildTelemetryExport,
  type BuiltTelemetryExport,
} from "./telemetry-wiring.js";
