/**
 * `@agentick/sandbox/testing` — test doubles + conformance for the
 * `SandboxProvider` contract.
 *
 * The double + the executable contract live WITH the contract they pin:
 * every provider (`@agentick/sandbox-local`, `@agentick/sandbox-docker`, …) deps
 * the base and imports both from here.
 *
 *   - `runSandboxProviderConformance` — the provider conformance suite; a
 *     provider runs it against a REAL instance to claim conformance.
 *   - `fakeSandboxProvider` — an in-memory fake (Meszaros working impl)
 *     for wiring harness/bridge integration without real processes.
 */

export {
  runSandboxProviderConformance,
  type SandboxProviderConformanceOptions,
} from "./conformance.js";

export { fakeSandboxProvider, type FakeSandboxOptions } from "./fake.js";
