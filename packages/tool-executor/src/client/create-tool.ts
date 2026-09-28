/**
 * `createClientTool` — one object carrying both halves of a client-executed tool, so
 * they cannot be authored apart.
 *
 * The declaration sent to the server is a PROJECTION of this object, never
 * authored: `use` drops the `handler` and runs `inputSchema` through
 * `toJsonSchema`. A declaration with no handler and a handler with no
 * declaration both become unconstructable.
 *
 * @see packages/tool-executor/README.md §"Who declares, who handles"
 */

import {
  toJsonSchema,
  type ClientToolDeclaration,
  type ClientRuntimeContext,
  type ProgressUpdate,
  type StandardSchemaV1,
  type ToolResultInput,
} from "@agentick/spec";

/**
 * Per-harness additions to {@link ToolCtx}, following ADR 27 — built-ins are not
 * privileged. A client-side harness package augments this the way a server
 * harness augments `ToolHandlerCtxExtensions`:
 *
 * ```ts
 * declare module "@agentick/tool-executor/client" {
 *   interface ToolCtxExtensions { elicit: ClientElicitor }
 * }
 * ```
 *
 * An adopter augments the same interface and fills the slot per call with
 * `use(tools, { ctx })` — see `UseClientToolsOptions.ctx`.
 */
export interface ToolCtxExtensions {}

/**
 * What a tool's handler receives.
 *
 * Deliberately narrow. Server-side `use()` exists because a handler runs at
 * dispatch and cannot reach render-time context; in a browser the handler is
 * authored inside the app and already closes over the router, the injector and
 * the stores. So this carries only what the framework alone knows — anything an
 * adopter's closure can reach stays out, or ctx becomes a service locator.
 */
export interface ToolCtx extends ClientRuntimeContext, ToolCtxExtensions {
  readonly toolCallId: string;
  readonly name: string;
  /**
   * The session that asked. Handlers stay bound for every session the client
   * has open, so "which session is this?" is the question a handler answers
   * before deciding whether to act on the view the user is looking at.
   */
  readonly sessionId: string;
  /**
   * The client this call was addressed to — whoever asked for the turn.
   * `undefined` when the execution had no asking client (a cron run, a spawn).
   */
  readonly target?: string;
  /** Aborted when the execution dies. A tool mid-`fetch` must honour it. */
  readonly signal: AbortSignal;
  readonly progress?: (update: ProgressUpdate) => void;
}

/**
 * A tool the client executes: the declaration and the handler, joined.
 *
 * The declaration half is DERIVED from the wire type {@link ClientToolDeclaration}
 * (via `Omit`), never re-declared — so every serializable field (`summary`,
 * `group`, `aliases`, `annotations`, …) is inherited, and a field added to the
 * wire contract reaches the author here for free. Only `inputSchema` differs:
 * authored as a live `StandardSchemaV1`, projected to JSON Schema by
 * {@link toDeclaration}.
 */
export interface Tool<TInput = unknown> extends Omit<ClientToolDeclaration, "inputSchema"> {
  readonly inputSchema: StandardSchemaV1<unknown, TInput>;
  /**
   * Runs the call. Takes ctx FLAT as the second argument, unlike the server's
   * `(input, { ctx })` — that envelope exists to merge `use()` deps, and the
   * client has no `use()` to merge.
   *
   * Declared as a METHOD rather than a property so its parameter is checked
   * bivariantly: a `Tool<{ to: string }>` has to fit in the `readonly Tool[]`
   * that `use` takes, and a property signature makes that array unassignable
   * under `strictFunctionTypes` — pushing a cast onto every adopter for a
   * collection that is heterogeneous by design.
   */
  handler(input: TInput, ctx: ToolCtx): ToolResultInput | Promise<ToolResultInput>;
}

export function createClientTool<TInput = unknown>(tool: Tool<TInput>): Tool<TInput> {
  return tool;
}

/** The wire declaration for a tool — what the server is told, and nothing more. */
export function toDeclaration(tool: Tool): ClientToolDeclaration {
  // Structural, not an allowlist: destructure out the handler (not serializable)
  // and the two fields that need transforming, and spread the REST verbatim — so
  // `summary`, `group`, and any field the wire contract gains later cross without
  // a touch here. `ignoreRestSiblings` covers the intentionally-unused `handler`.
  const { handler: _handler, inputSchema, annotations, ...rest } = tool;
  return {
    ...rest,
    inputSchema: toJsonSchema(inputSchema),
    // `requiresResponse` DEFAULTS ON here, unlike the raw wire declaration.
    //
    // A `Tool`'s handler is typed to return a `ToolResultInput` and cannot
    // return `void` — so by construction it produces an answer. Leaving the
    // relay one-way discarded that answer and told the model "executed
    // successfully" before the handler had even finished: an API demanding a
    // value and then dropping it.
    //
    // `requiresResponse: false` is the opt-out, and is what a broadcast tool
    // wants — with several clients answering there is no single authoritative
    // reply anyway.
    annotations: { requiresResponse: true, ...annotations },
  };
}
