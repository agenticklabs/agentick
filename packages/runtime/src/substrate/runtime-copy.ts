import { AgentickError, registerAgentickError } from "@agentick/spec";
import { RUNTIME_VERSION } from "../version.js";

export interface RuntimeCopy {
  readonly version: string;
  readonly url: string;
}

const RUNTIME_COPY = Symbol.for("agentick.runtime");

/**
 * Two copies of `@agentick/runtime` hold two namespace-slot registries, so a
 * slot registered in one is invisible to an app reading the other.
 */
export class DuplicateRuntimeError extends AgentickError {
  readonly _tag = "DuplicateRuntimeError" as const;
  readonly loaded: RuntimeCopy;
  readonly duplicate: RuntimeCopy;
  constructor({
    loaded,
    duplicate,
  }: {
    readonly loaded: RuntimeCopy;
    readonly duplicate: RuntimeCopy;
  }) {
    super(
      `@agentick/runtime is loaded twice: ${loaded.version} (${loaded.url}) and ` +
        `${duplicate.version} (${duplicate.url}). Install agentick and every @agentick/* ` +
        `package at one version so they share one runtime.`,
    );
    this.loaded = loaded;
    this.duplicate = duplicate;
  }
}

registerAgentickError("DuplicateRuntimeError", DuplicateRuntimeError);

/** Re-evaluating the same file (HMR, test isolation) is not a second copy; a second path is. */
export function claimRuntimeCopy(
  copy: RuntimeCopy,
  host: Record<symbol, unknown> = globalThis as unknown as Record<symbol, unknown>,
): void {
  const loaded = host[RUNTIME_COPY] as RuntimeCopy | undefined;
  if (loaded !== undefined && loaded.url !== copy.url)
    throw new DuplicateRuntimeError({ loaded, duplicate: copy });
  host[RUNTIME_COPY] = copy;
}

claimRuntimeCopy({ version: RUNTIME_VERSION, url: import.meta.url.replace(/[?#].*$/, "") });
