import type {
  ContentBlock,
  ProviderToolOptions,
  StandardSchemaV1,
  ToolAnnotations,
  ToolDeclaration,
  ToolExposure,
  ToolHandler,
  ToolHandlerCtx,
  ToolHandlerResult,
  Validator,
} from "@agentick/spec";
import type { AgentDeferred } from "@agentick/spec";
import { jsonSchema } from "@agentick/spec";

import { fromStandardSchema, permissiveValidator } from "./validator.js";
import { tool, type ToolNodeArgs } from "./tool-node.js";
import { omitUndefined } from "@agentick/utils";

// ============================================================================
// Spec
// ============================================================================

export type ToolDeps = Readonly<Record<string, unknown>>;
export type NoDeps = Readonly<Record<never, never>>;

export interface ToolSpec<TInput = unknown, TDeps extends ToolDeps = NoDeps> {
  /** Tool name. Used as the registry key and as the model-facing identifier. */
  readonly name: string;
  /** Human-readable description. Surfaced to the model in the tool list. */
  readonly description: string;
  /**
   * ONE sentence: what the tool does. The currency of a capabilities
   * section — the always-in-context listing that tells the model the lay of
   * the land without spending a schema on every tool. Static and
   * call-independent, unlike {@link displaySummary} (what a SPECIFIC call is
   * doing).
   */
  readonly summary?: string;
  /**
   * Where this tool sits in the capability tree, as a PATH: `["api", "jobs"]`.
   * Usually stamped by {@link createToolGroup} rather than written by hand.
   */
  readonly group?: readonly string[];
  /**
   * Input schema. Accepts any Standard-Schema-compliant validator
   * (Zod 4, Valibot, ArkType, Effect Schema, ...) OR a raw JSON Schema
   * wrapped via `jsonSchema({ ... })`. Used for BOTH:
   *   - Runtime validation of dispatched input (before the handler runs).
   *   - Wire-side JSON Schema sent to the model (derived via
   *     `toJsonSchema()` at projection time).
   *
   * Defaults to `jsonSchema({ type: "object" })` when omitted —
   * accepts any input, no validation.
   */
  readonly inputSchema?: StandardSchemaV1<unknown, TInput>;
  /**
   * Optional output schema. Declares the shape of the handler's
   * `structuredContent` (the typed machine result carried on the result
   * envelope). When set, the tool executor validates the handler's
   * `structuredContent` against this schema before the dispatch resolves
   * (a failure is a typed dispatch error, mirroring `inputSchema`), and
   * emits the schema as `outputSchema` on the model's tool definition
   * (provider-dependent; aligned with MCP 2025-11-25 `Tool.outputSchema`).
   *
   * A typed output shape is what unlocks tool COMPOSITION — chaining one
   * tool's typed output into another's typed input, or code that
   * orchestrates several tools — not just validation.
   *
   * Omit for tools returning unstructured content (text/image/etc); the
   * result currency stays `string | ContentBlock[]` and validation is
   * skipped.
   */
  readonly outputSchema?: StandardSchemaV1;
  /**
   * The async function invoked at dispatch time. Receives the
   * validated input + `{ ctx, use }`: `ctx` is the dispatch-resolved
   * handler context; `use` is what the mount's `use()` returned (`{}` for
   * an unmounted registration).
   *
   * OPTIONAL. Omit it to declare a CLIENT-HANDLED tool: `createTool`
   * synthesizes no `handlerRef` (the declaration's `handlerRef` stays
   * `undefined`) and registers no handler, so the tool executor relays
   * dispatch to the client rather than invoking a server handler. This
   * is the server-side way to declare a client tool.
   *
   * Returns the result currency — a `string` (sugar for one
   * text block), a `ContentBlock[]`, or a `{ content, structuredContent?,
   * isError?, metadata? }` envelope (plus the `Promise` / `Effect` /
   * `TaskHandle` wrappers). `structuredContent` is validated against
   * {@link outputSchema} when declared; `isError: true` is a SOFT/domain
   * error (the dispatch resolves) while a throw is a HARD failure (the
   * dispatch rejects). The three shapes stay type-discriminable, so a
   * wrong-shape return is a compile error.
   */
  readonly handler?: TypedToolHandler<TInput, TDeps>;
  /**
   * Where the tool is reachable from. Defaults to `["model"]`.
   *   - `"model"` — model-callable via function-calling
   *   - `"dispatch"` — host-callable via `session.tools.dispatch(name, input)`
   *   - `"runtime"` — internal-only
   */
  readonly exposure?: readonly ToolExposure[];
  /** Annotations: requiresConfirmation, timeout, intent, etc. */
  readonly annotations?: ToolAnnotations;
  /**
   * Humanized display name for this tool's calls ("Write file" vs
   * `write_file`). Presentation only — surfaced on the tool-start
   * lifecycle event / resolved `ToolPresentation`, never the model-facing
   * identifier. Threaded onto {@link ToolAnnotations.title} (top-level
   * wins over any set inside `annotations`). `[V1-RESTORED]`.
   */
  readonly title?: string;
  /**
   * Author's summary of what a SPECIFIC call is doing, for host/UI
   * display. A seam: a static `string` OR a per-call function on the
   * tool's VALIDATED input + dispatch ctx (sync or async). The author's
   * ACTIVITY axis — resolved to `ToolPresentation.summary` and surfaced
   * DISTINCTLY from the model's own `_summary` narration and from
   * `title`/name; the framework collapses none of them (the client
   * composes precedence). Typed to `TInput`; erased to `unknown` on
   * {@link ToolAnnotations.displaySummary} (same typed-on-createTool /
   * erased-on-declaration pattern as `handler`). `[V1-RESTORED]`.
   */
  readonly displaySummary?:
    | string
    | ((input: TInput, ctx: ToolHandlerCtx) => string | Promise<string>);
  /**
   * This tool's model narration (`_summary`), threaded onto
   * {@link ToolAnnotations.narrate}: `true` opts in while the app leaves
   * `narrate` unset, `false` opts out while the app sets `narrate: true`.
   */
  readonly narrate?: boolean;
  /**
   * Human-legible confirmation prompt for the confirmation gate. A seam:
   * a static `string` OR a per-call function on the tool's VALIDATED input
   * + dispatch ctx (sync or async), evaluated at the gate into the
   * elicitation request's `message` (falling back to a default prompt).
   * Typed here to `TInput`; erased to `unknown` on the declaration's
   * {@link ToolAnnotations.confirmationMessage} (the same typed-on-createTool
   * / erased-on-declaration pattern as `handler`). Threaded into
   * `annotations.confirmationMessage` (top-level wins over any set inside
   * `annotations`).
   */
  readonly confirmationMessage?:
    | string
    | ((input: TInput, ctx: ToolHandlerCtx) => string | Promise<string>);
  /**
   * Async preview metadata for the confirm UI (e.g. a diff for a
   * write/edit tool). Awaited at the gate against the VALIDATED input + ctx
   * and merged under the elicitation request's `metadata.preview`. Typed to
   * `TInput`; threaded into `annotations.confirmationPreview`.
   */
  readonly confirmationPreview?: (
    input: TInput,
    ctx: ToolHandlerCtx,
  ) => Promise<Record<string, unknown>>;
  /**
   * Result the executor resolves with for a CLIENT-HANDLED tool (handler
   * omitted) when no live result is produced — fire-and-forget always uses
   * it; `requiresResponse: true` uses it as the timeout fallback. A seam:
   * static `readonly ContentBlock[]` OR a per-call function on the VALIDATED
   * input + ctx (sync or async). Typed to `TInput`; threaded into
   * `annotations.defaultResult`.
   */
  readonly defaultResult?:
    | readonly ContentBlock[]
    | ((
        input: TInput,
        ctx: ToolHandlerCtx,
      ) => readonly ContentBlock[] | Promise<readonly ContentBlock[]>);
  /**
   * Alternate dispatch names. `session.tools.dispatch(alias, input)` resolves to
   * this tool (registry resolves by exact `name` first, then alias).
   * Threaded onto {@link ToolDeclaration.aliases}.
   */
  readonly aliases?: readonly string[];
  /**
   * Per-tool provider-specific options threaded onto
   * {@link ToolDeclaration.providerOptions}. Adapters merge into the
   * provider's tool shape (OpenAI `strict`, Anthropic per-tool
   * `cache_control`, …). Typed via the augmentable `ProviderToolOptions`.
   */
  readonly providerOptions?: ProviderToolOptions;
  /** Arbitrary metadata attached to the declaration. */
  readonly metadata?: Readonly<Record<string, unknown>>;
  /**
   * Override the auto-generated `handlerRef`. Useful when paired with
   * an external resolver that already knows the ref.
   */
  readonly handlerRef?: string;
}

// ============================================================================
// Output
// ============================================================================

export type TypedToolHandler<TInput, TDeps extends ToolDeps> = (
  input: TInput,
  deps: { readonly ctx: ToolHandlerCtx; readonly use: TDeps },
) => ToolHandlerResult;

/**
 * What `createTool` returns. `handler` and `validator` are ABSENT for a
 * CLIENT-HANDLED tool (no `handler` in the spec): `declaration.handlerRef`
 * is then `undefined` and the executor relays dispatch to the client.
 */
export interface ToolDefinition<TInput = unknown, TDeps extends ToolDeps = NoDeps> {
  readonly declaration: ToolDeclaration;
  /** Typed for direct calls; registration sites erase it to `ToolHandler`. */
  readonly handler?: TypedToolHandler<TInput, TDeps>;
  readonly validator?: Validator;
}

/** A definition that is also its mount: `Weather(options)` is `tool(Weather, options)`, so `<Weather />` works in agentick JSX. */
export type AgentToolComponent<TInput = unknown, TDeps extends ToolDeps = NoDeps> = ToolDefinition<
  TInput,
  TDeps
> &
  ((...args: ToolNodeArgs<TInput, TDeps>) => AgentDeferred);

/**
 * Discriminates a {@link ToolDefinition} from a raw `ToolDeclaration`: the
 * definition nests its declaration. Admits functions, since a compiler's
 * tool value may be a component that is also a definition.
 */
/**
 * The handler as a registry holds it, its input type erased. The caller owes it what erasing drops:
 * input the definition's own validator accepted.
 */
export function erasedHandler(tool: ToolDefinition<never, never>): ToolHandler | undefined {
  return tool.handler as ToolHandler | undefined;
}

/** Any definition — `ToolDefinition<never, never>` is the type every definition fits. */
export function isToolDefinition(value: unknown): value is ToolDefinition<never, never> {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.declaration !== "object" || obj.declaration === null) return false;
  return obj.handler === undefined || typeof obj.handler === "function";
}

// ============================================================================
// createTool
// ============================================================================

let autoCounter = 0;

/**
 * Merge the typed seams (`confirmationMessage`, `displaySummary`, …) into the
 * erased {@link ToolAnnotations}; top-level spec fields win over
 * `spec.annotations`. `undefined` when nothing contributes.
 */
function buildAnnotations<TInput, TDeps extends ToolDeps>(
  spec: ToolSpec<TInput, TDeps>,
): ToolAnnotations | undefined {
  const seams = omitUndefined({
    confirmationMessage: spec.confirmationMessage as ToolAnnotations["confirmationMessage"],
    confirmationPreview: spec.confirmationPreview as ToolAnnotations["confirmationPreview"],
    defaultResult: spec.defaultResult as ToolAnnotations["defaultResult"],
    title: spec.title,
    displaySummary: spec.displaySummary as ToolAnnotations["displaySummary"],
    narrate: spec.narrate,
  });
  if (spec.annotations === undefined && Object.keys(seams).length === 0) return undefined;
  return { ...spec.annotations, ...seams };
}

function toolDefinition<TInput, TDeps extends ToolDeps>(
  spec: ToolSpec<TInput, TDeps>,
): ToolDefinition<TInput, TDeps> {
  const schema: StandardSchemaV1<unknown, TInput> =
    spec.inputSchema ?? (jsonSchema({ type: "object" }) as StandardSchemaV1<unknown, TInput>);
  // A handler-less declaration is ambiguous (a client-executed tool, or a
  // rendering instruction wanting an instant ack), so unlike the client-side
  // factory, `requiresResponse` is not defaulted: the author says which.
  const handlerRef =
    spec.handler === undefined
      ? spec.handlerRef
      : (spec.handlerRef ?? `tool:${spec.name}:${++autoCounter}`);

  const declaration: ToolDeclaration = {
    id: spec.name,
    name: spec.name,
    description: spec.description,
    inputSchema: schema,
    ...omitUndefined({
      summary: spec.summary,
      group: spec.group,
      outputSchema: spec.outputSchema,
    }),
    exposure: spec.exposure ?? ["model"],
    ...omitUndefined({
      handlerRef,
      aliases: spec.aliases,
      annotations: buildAnnotations(spec),
      metadata: spec.metadata,
      providerOptions: spec.providerOptions,
    }),
  };
  if (spec.handler === undefined) return { declaration };

  return {
    declaration,
    handler: spec.handler,
    validator: spec.inputSchema ? fromStandardSchema(schema) : permissiveValidator,
  };
}

export function createTool<TInput = unknown, TDeps extends ToolDeps = NoDeps>(
  spec: ToolSpec<TInput, TDeps>,
): AgentToolComponent<TInput, TDeps> {
  const definition = toolDefinition(spec);
  const mount = (...args: ToolNodeArgs<TInput, TDeps>) => tool(definition, ...args);
  return Object.assign(mount, definition);
}
