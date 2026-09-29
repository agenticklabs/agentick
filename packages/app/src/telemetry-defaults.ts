/**
 * Telemetry enrichment defaults (telemetry rung 1) — the cross-cutting POLICY
 * the `createApp({ telemetry })` switch registers when enrichment is ON.
 *
 * The division of labor: a harness OWNS its op's IDENTITY, the app
 * owns cross-cutting POLICY.
 *   - Cheap, INPUT/SCOPE-derived identity (model id, tool name, tick index) is
 *     stamped by each harness's own `spanAttributes` override — ALWAYS-ON,
 *     exactly like the base identity ids (op_id / surface / session_id / …).
 *     Those attrs are NOT built here.
 *   - What remains here is genuinely cross-cutting. App identity (app/function
 *     names + adopter attributes) is APP-scoped: it rides the app's
 *     `TelemetryProvider`, so every op of the app and its sessions stamps it,
 *     host doors included. RESULT-derived usage tokens + cost are SEND-scoped:
 *     they need the model result and the app's rate card, so they ride the
 *     session's tier-4 `withCallMiddleware` seam (the same seam rung 2 rides).
 *
 * The send-scoped half is PURE SUGAR over rungs 2–3: Effect-native
 * {@link Middleware} over {@link annotateOperationSpan} plus the pricing
 * module. When the switch is off neither half is built (zero overhead) — but
 * the harness identity overrides still run, because identity is free and
 * always on.
 *
 * Attribute-key naming (Ryan's rule): keys are DOT-separated, never colon
 * (colons live only in span/op NAMES). Two tiers:
 *   1. Where the OTel GenAI semantic conventions define a key, use it VERBATIM
 *      (`gen_ai.request.model`, `gen_ai.system`, `gen_ai.usage.input_tokens`,
 *      `gen_ai.usage.output_tokens`, `gen_ai.response.finish_reason`) — vendor
 *      LLM dashboards auto-recognize these. `service.name` is a Resource
 *      attribute, set on the exporters' Resource (`telemetry-wiring.ts`),
 *      never per span. These are NOT whitelabeled.
 *   2. Framework-specific keys under the whitelabelable `<ns>.*` namespace
 *      (`agentick.app.name`, `agentick.function.id`, `agentick.tool.name`,
 *      `agentick.tick.index`, `agentick.usage.cost_usd`).
 * Every bag is an open `Record<string, unknown>` — a new dimension is a new
 * key, never a framework change. Adopter `attributes` keys are stamped verbatim
 * (their namespace, we don't police it).
 */

import { Effect, Layer } from "effect";
import {
  annotateOperationSpan,
  deriveHookNames,
  getContext,
  type Middleware,
} from "@agentick/runtime";
import { estimateCost } from "@agentick/model";
import type { SpanProcessor } from "@opentelemetry/sdk-trace-base";
import type { MetricReader } from "@opentelemetry/sdk-metrics";
import type {
  ExecutionTarget,
  TelemetryLayer,
  TelemetryOptions,
  TelemetrySetting,
  UsageStats,
} from "@agentick/spec";

/** Coerce a single-or-array optional into a concrete array. */
function toArray<T>(v: T | readonly T[] | undefined): T[] {
  return v === undefined ? [] : Array.isArray(v) ? [...v] : [v as T];
}

/** Normalized form of the {@link TelemetrySetting} switch (rung 1). */
export interface NormalizedTelemetry {
  /** Enrichment on (any truthy setting). Off → no interceptors, zero overhead. */
  readonly enabled: boolean;
  /** Exporter Layer (raw-Layer form, or the config's `layer`). Undefined → no runtime. */
  readonly layer?: TelemetryLayer;
  readonly serviceName?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly resourceAttributes?: Readonly<Record<string, unknown>>;
  /** Standard-OTel span processors collected from the config (de-Effected span export). */
  readonly spanProcessors: readonly SpanProcessor[];
  /** Standard-OTel metric readers collected from the config (metrics export). */
  readonly metricReaders: readonly MetricReader[];
  /**
   * Env-driven OTLP autodiscovery opt-out (default ON). Only consulted when no
   * exporter is wired; see {@link TelemetryOptions.autoDiscover}.
   */
  readonly autoDiscover: boolean;
}

/**
 * Normalize the STRICTLY-OPT-IN {@link TelemetrySetting} into its enrichment
 * flag + exporter Layer + standard-OTel processors/readers + config.
 * `undefined` / `false` → off. `true` → on, no exporter (autodiscovery may
 * still apply). A `Layer` (detected via `Layer.isLayer`) → on + that exporter.
 * A {@link TelemetryOptions} object → on + its fields (`spanProcessor` /
 * `metricReader` single-or-array are flattened here).
 *
 * @verifiedBy packages/app/src/__tests__/telemetry.spec.ts
 */
export function normalizeTelemetry(setting: TelemetrySetting | undefined): NormalizedTelemetry {
  const off: NormalizedTelemetry = {
    enabled: false,
    spanProcessors: [],
    metricReaders: [],
    autoDiscover: false,
  };
  if (setting === undefined || setting === false) return off;
  if (setting === true) {
    return { enabled: true, spanProcessors: [], metricReaders: [], autoDiscover: true };
  }
  if (Layer.isLayer(setting)) {
    return {
      enabled: true,
      layer: setting as TelemetryLayer,
      spanProcessors: [],
      metricReaders: [],
      autoDiscover: true,
    };
  }
  // Config-object form (`Layer.isLayer` variance markers block negative
  // union-narrowing, so name it explicitly).
  const opts = setting as TelemetryOptions;
  return {
    enabled: true,
    spanProcessors: toArray(opts.spanProcessor),
    metricReaders: toArray(opts.metricReader),
    autoDiscover: opts.autoDiscover ?? true,
    ...(opts.layer !== undefined ? { layer: opts.layer } : {}),
    ...(opts.serviceName !== undefined ? { serviceName: opts.serviceName } : {}),
    ...(opts.attributes !== undefined ? { attributes: opts.attributes } : {}),
    ...(opts.resourceAttributes !== undefined
      ? { resourceAttributes: opts.resourceAttributes }
      : {}),
  };
}

// The op-scoping key is `ctx.op` — the Pascal command suffix `runOperation`
// stamps on the RuntimeContext (`deriveHookNames("x:command:y")[0]` minus the
// "onBefore" prefix; the exact twin of `SessionModelFacade`'s GENERATE_OP).
const opKey = (opName: string): string => deriveHookNames(opName)[0].slice("onBefore".length);
const MODEL_GENERATE = opKey("model:command:generate");
const MODEL_GENERATE_STREAM = opKey("model:command:generate_stream");
const MODEL_RUN = opKey("model:command:run");
const MODEL_NORMALIZE = opKey("model:command:normalize");

/** Model-call ops whose result carries a normalized {@link UsageStats}. */
const MODEL_USAGE_OPS = new Set([
  MODEL_GENERATE,
  MODEL_GENERATE_STREAM,
  MODEL_RUN,
  MODEL_NORMALIZE,
]);

/**
 * Scope an Effect-native {@link Middleware} to a set of `ctx.op` values — the
 * in-fiber twin of the substrate's `scopeToCommand` (which is AsyncMiddleware
 * only). Off-scope ops pass straight through, so the enrichment is inert on
 * every op it does not target.
 */
function onOps<I, R>(
  ops: ReadonlySet<string>,
  mw: Middleware<I, R, unknown>,
): Middleware<I, R, unknown> {
  return (input, next) =>
    Effect.gen(function* () {
      const ctx = yield* getContext;
      if (ctx.op !== undefined && ops.has(ctx.op)) return yield* mw(input, next);
      return yield* next(input);
    });
}

/** Read a `.target` off a model-call op input (best-effort, defensive). */
function inputTarget(input: unknown): ExecutionTarget | undefined {
  const t = (input as { target?: unknown } | undefined)?.target;
  return t !== undefined ? (t as ExecutionTarget) : undefined;
}

/** Read a normalized `.usage` off a model-call result (best-effort, defensive). */
function resultUsage(result: unknown): UsageStats | undefined {
  const u = (result as { usage?: unknown } | undefined)?.usage;
  return u !== undefined && typeof (u as UsageStats).inputTokens === "number"
    ? (u as UsageStats)
    : undefined;
}

/**
 * The app's identity attributes: `<ns>.app.name`, `<ns>.function.id` (defaulting
 * to the app name; a send's `SendInput.telemetry.functionId` overrides it inside
 * that send), and the adopter's `attributes` verbatim. Carried on the app's
 * `TelemetryProvider`, so every operation of the app and its sessions stamps
 * them, host doors included. `undefined` when there is nothing to stamp.
 *
 * @verifiedBy packages/app/src/__tests__/host-door-telemetry.spec.tsx
 */
export function telemetryIdentityAttributes(
  ns: string,
  appName: string | undefined,
  attributes: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const identity: Record<string, unknown> = { ...attributes };
  if (appName !== undefined) {
    identity[`${ns}.app.name`] = appName;
    identity[`${ns}.function.id`] = appName;
  }
  return Object.keys(identity).length > 0 ? identity : undefined;
}

/**
 * Build the rung-1 send-scoped enrichment: result-derived usage/cost on
 * model-call spans. Never empty, so the session reads
 * `telemetryMiddleware.length > 0` as "enrichment on".
 *
 * @verifiedBy packages/app/src/__tests__/telemetry.spec.ts
 */
export function buildTelemetryInterceptors(ns: string): Middleware<unknown, unknown, unknown>[] {
  const list: Middleware<unknown, unknown, unknown>[] = [];

  // Token usage + cost — read the model result, estimate cost, annotate the
  // model-call span. Result-derived (not input/scope-derived), so it stays on
  // the switch-gated enrichment list rather than a per-harness `spanAttributes`
  // override; cost additionally needs the app's rate card. Usage tokens use
  // GenAI semconv verbatim where one exists; total-tokens + cost have no GenAI
  // standard, so they stay framework-namespaced. `estimateCost` returns
  // undefined for un-priced models (never fabricates zeros); usage-only ops
  // still stamp token counts.
  // TODO(telemetry-result-seam): a symmetric `resultAttributes(op, result)`
  // seam (parallel to `spanAttributes`) would let the model harness OWN this
  // result-derived usage the way it now owns model identity, and let per-tick
  // usage roll up onto the `loop:command:tick` span. Deferred — this change
  // moves only the input/scope-derived identity attrs.
  const usageCost: Middleware<unknown, unknown, unknown> = (input, next) =>
    Effect.gen(function* () {
      const result = yield* next(input);
      const usage = resultUsage(result);
      if (usage === undefined) return result;
      const attrs: Record<string, unknown> = {
        "gen_ai.usage.input_tokens": usage.inputTokens,
        "gen_ai.usage.output_tokens": usage.outputTokens,
        [`${ns}.usage.total_tokens`]: usage.totalTokens,
      };
      if (typeof usage.cachedInputTokens === "number") {
        attrs["gen_ai.usage.cached_tokens"] = usage.cachedInputTokens;
      }
      if (typeof usage.reasoningTokens === "number") {
        attrs[`${ns}.usage.reasoning_tokens`] = usage.reasoningTokens;
      }
      const finish = (result as { stopReason?: unknown } | undefined)?.stopReason;
      if (typeof finish === "string") attrs["gen_ai.response.finish_reason"] = finish;
      const target = inputTarget(input);
      if (target !== undefined) {
        const cost = estimateCost(usage, target);
        if (cost !== undefined) {
          attrs[`${ns}.usage.cost_input_usd`] = cost.inputUSD;
          attrs[`${ns}.usage.cost_output_usd`] = cost.outputUSD;
          attrs[`${ns}.usage.cost_usd`] = cost.totalUSD;
        }
      }
      yield* annotateOperationSpan(attrs);
      return result;
    });
  list.push(onOps(MODEL_USAGE_OPS, usageCost));

  return list;
}
