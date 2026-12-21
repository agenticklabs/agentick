/**
 * `@agentick/app` — reference app harness.
 *
 * The outermost runtime boundary. Wraps the shared substrate, shared
 * sub-harnesses (compiler, loop, executor), and the session registry
 * behind the ergonomic `createApp(...)` surface.
 */

export { AppHarness, type AppHarnessOptions, type SessionNodeContext } from "./harness.js";
export { createApp, type CreateAppOptions } from "./create-app.js";
export {
  concurrencyLimit,
  type SessionAdmission,
  type SessionAdmissionRequest,
} from "./admission.js";
export {
  createTelemetry,
  buildTelemetryExport,
  type BuiltTelemetryExport,
} from "./telemetry-wiring.js";
export { normalizeTelemetry, type NormalizedTelemetry } from "./telemetry-defaults.js";
export { run, type RunOptions, type RunHandle } from "./run.js";
export { builtinWireExtensions } from "./builtin-wire.js";
