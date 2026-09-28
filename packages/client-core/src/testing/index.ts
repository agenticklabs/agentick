/**
 * `@agentick/client-core/testing` — the executable contract for client
 * handles plus the spy transport its closures use.
 *
 *   - `runClientHandleConformance` — the handle conformance suite. A handle
 *     claims conformance by passing it.
 *   - `spyClientTransport` — a Meszaros spy over `request` + `subscribe`, homed
 *     here so the conformance closures and the handle unit tests share one
 *     double instead of re-rolling `pushStream` per suite.
 *
 * The executable contract + its doubles live WITH the contract they
 * pin (here, alongside `handle-contract.ts` in client-core).
 */

export {
  runClientHandleConformance,
  type ClientHandleConformanceContext,
  type ClientHandleConformanceOptions,
  type EnumerableProbe,
  type RespondableProbe,
  type WriteVerbProbe,
} from "./handle-conformance.js";

export {
  spyClientTransport,
  type SpyClientTransport,
  type SpyClientTransportOptions,
  type RecordedRequest,
  type RecordedSubscribe,
} from "./spy-client-transport.js";
