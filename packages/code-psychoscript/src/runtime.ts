/**
 * `psychoscriptRuntime()` — the {@link Runtime} on psychoscript's bytecode VM.
 *
 * Session-blind, like `secureExec()`: `capabilities()` describes the engine without building
 * anything, and `resolve()` ignores the installer and returns a fresh runtime per session. The
 * VM contains by construction — a program reaches no file system, network, process or timer,
 * only the bindings it is handed — so there is no jail to adopt.
 */

import type {
  CodeCapabilities,
  CodeRuntimeContext,
  CodeRuntimeContextOptions,
  Runtime,
  RuntimeProvider,
} from "@agentick/code";

import { psychoscriptCapabilities, type PsychoscriptConfig } from "./capabilities.js";
import { PsychoscriptContext } from "./context.js";

/** A {@link RuntimeProvider} that needs no installer and resolves synchronously. */
export interface PsychoscriptProvider extends RuntimeProvider {
  capabilities(): CodeCapabilities;
  resolve(): Runtime;
}

/** @throws {RangeError} `maxStateBytes` is not a positive integer. */
export function psychoscriptRuntime(config: PsychoscriptConfig = {}): PsychoscriptProvider {
  const ceiling = config.maxStateBytes;
  if (ceiling !== undefined && !(Number.isInteger(ceiling) && ceiling > 0)) {
    throw new RangeError(`psychoscript: maxStateBytes must be a positive integer, not ${ceiling}`);
  }
  return {
    capabilities: () => psychoscriptCapabilities(config),
    resolve: () => buildRuntime(config),
  };
}

function buildRuntime(config: PsychoscriptConfig): Runtime {
  const capabilities = psychoscriptCapabilities(config);
  let disposed = false;
  return {
    capabilities,
    createContext: async (options: CodeRuntimeContextOptions): Promise<CodeRuntimeContext> => {
      if (disposed) throw new Error(`${capabilities.name}: the runtime is disposed`);
      return new PsychoscriptContext(capabilities.name, config, options);
    },
    dispose: async (): Promise<void> => {
      disposed = true;
    },
  };
}
