/**
 * `McpServerOptions` — flat adopter API for the MCP server harness.
 *
 * This is the type adopters write when configuring a server. The
 * harness consumes it directly. Aligns with v2's flat-options
 * convention (cf. `withSkills`, `withPrompts`, `withTasks`).
 *
 * Architectural choice: NO separate `config` nesting, NO duplicate
 * transports list. Transports are runtime-only — `ServerTransport`
 * carries its own `kind` discriminator, which the harness extracts
 * for transport-aware security defaults. Adopters write transport
 * names once.
 *
 * Tools projection lives ALONGSIDE the canonical registry under a
 * single `tools` field. Same for `prompts` when #171d lands. This
 * keeps related concerns together and removes the v1-style shadowing
 * where `tools` could mean "registry" or "projection" depending on
 * scope.
 *
 * @see docs/proposals/v2/blueprint/40-mcp-server-harness.md §1, §2
 */

import {
  isCompletionsInstance,
  isPromptsInstance,
  isResourcesInstance,
  isTaskHandle,
  McpServerConfigInvalid,
  normalizeToolResult,
  type Completions,
  type McpAuthenticatedUser,
  type McpRequestContext,
  type PromptDeclaration,
  type Prompts,
  type Resources,
  type ToolDeclaration,
  type ToolGroupInfo,
  type ToolResultInput,
} from "@agentick/spec";
import {
  isToolDefinition,
  isToolCatalog,
  staticToolCatalog,
  type NoDeps,
  type ToolCatalog,
  type ToolDefinition,
} from "@agentick/tool";
import type { ToolTransform } from "@agentick/tool/transforms";
import { isObject } from "@agentick/utils";
import type { ServerCapabilities } from "@modelcontextprotocol/sdk/types.js";

import type {
  Authenticator,
  Authorizer,
  ConnectionGuard,
  InputSanitizer,
  RateLimiter,
} from "./security/stages.js";
import type { ServerTransport } from "./transports/types.js";
import type { ToolHandlerResolver } from "./projection/tools.js";
import { readMcpResultExtensions } from "./wire-extensions.js";
import type { ResourcesFilter } from "./projection/resources.js";
import type { CompletionHandler } from "../protocol/completions.js";

/**
 * Per-connection visibility predicate for tools. Hidden tools are
 * invisible to BOTH `tools/list` AND `tools/call` — symmetric with
 * the prompts-projection filter.
 */
export type ToolsFilter = (tool: ToolDeclaration, ctx: McpRequestContext) => boolean;

/**
 * Config-object form of the tools slot. Authoring patterns (mutually
 * exclusive — exactly ONE must be present):
 *
 *   - `tools: ToolDefinition[]` — the standard ergonomic shape. Server
 *     builds an internal registry + handler resolver from each
 *     `ToolDefinition` bundle. Matches the top-level array shorthand
 *     with added projection rules.
 *
 *   - `registry: ToolDeclaration[]` + `resolveHandler:
 *     ToolHandlerResolver` — the low-level escape hatch for advanced
 *     adopters: custom handler resolution (lookup tables, late-bound
 *     dispatch), dynamic registries, projection-layer tests, etc.
 *     Both fields must appear together.
 *
 * Form B (an existing `Tools` instance via `use:`) is architecturally
 * blocked on `DispatchInput.ctxOverride` (spec evolution): the
 * `ToolExecutorProtocol` builds its OWN `ToolHandlerCtx` per dispatch
 * and would clobber the MCP-server `transport` / `mcp.*` fields.
 * Filed as a follow-up; see ADR 42 audit row.
 */
export interface McpServerToolsConfig {
  /** Inline tools — server builds an internal handler registry from each. */
  readonly tools?: readonly ToolDefinition<any, NoDeps>[];
  /**
   * Low-level: explicit canonical registry (paired with `resolveHandler`).
   *
   * Accepts either a static `readonly ToolDeclaration[]` OR a
   * {@link ToolCatalog} for reactive tool-set changes. Adopters who
   * want MCP clients to receive `notifications/tools/list_changed`
   * when the tool set mutates should pass a catalog (see
   * `createToolCatalog` from `@agentick/tool`). Arrays wrap
   * internally as static catalogs — no change in behavior.
   */
  readonly registry?: readonly ToolDeclaration[] | ToolCatalog;
  /** Low-level: explicit handler resolver (paired with `registry`). */
  readonly resolveHandler?: ToolHandlerResolver;
  /** Per-connection visibility predicate. */
  readonly filter?: ToolsFilter;
  /** Per-connection name / metadata / schema transforms. Applied left-to-right. */
  readonly transforms?: readonly ToolTransform<McpRequestContext>[];
}

/**
 * The tools slot accepts two shapes (per ADR 42 §"slot trichotomy" —
 * Form B / instance shorthand is deferred; see {@link McpServerToolsConfig}
 * for the rationale):
 *
 *   1. `readonly ToolDefinition[]` — array shorthand. Server builds the
 *      underlying registry + handler resolver internally and owns its
 *      lifecycle.
 *   2. {@link McpServerToolsConfig} — config object: either inline
 *      `tools: ToolDefinition[]` OR the low-level
 *      `registry + resolveHandler` pair, plus optional `filter` +
 *      `transforms`.
 *
 * Discrimination is structural — arrays go to form 1, plain objects go
 * to form 2.
 */
export type McpServerToolsOptions = readonly ToolDefinition<any, NoDeps>[] | McpServerToolsConfig;

/**
 * Per-connection visibility predicate for prompts. Hidden prompts are
 * invisible to BOTH `prompts/list` AND `prompts/get` — symmetric with
 * the tools-projection filter.
 */
export type PromptsFilter = (decl: PromptDeclaration, ctx: McpRequestContext) => boolean;

/**
 * Config-object form of the prompts slot. Either supply
 * `declarations` (the server constructs an internal `Prompts` source
 * and owns its lifecycle), OR supply `use` (an adopter-owned `Prompts`
 * source — adopter retains lifecycle ownership). At most one.
 */
export interface McpServerPromptsConfig {
  /** Declarations the server should register into a freshly-constructed Prompts source. */
  readonly declarations?: readonly PromptDeclaration[];
  /** Adopter-supplied Prompts source. Server does NOT close this on its own close. */
  readonly use?: Prompts;
  /** Per-connection visibility predicate. */
  readonly filter?: PromptsFilter;
}

/**
 * The prompts slot accepts three shapes:
 *
 *   1. `readonly PromptDeclaration[]` — declarations shorthand. Server
 *      constructs the underlying Prompts source internally and owns
 *      its lifecycle.
 *   2. `Prompts` — instance shorthand. Adopter-supplied; server uses
 *      as-is and never closes it.
 *   3. {@link McpServerPromptsConfig} — config object for declarations
 *      OR an existing instance, plus optional per-connection `filter`.
 *
 * Discrimination is structural — arrays go to form 1, anything with a
 * `register` method goes to form 2, plain objects go to form 3.
 */
export type McpServerPromptsOptions =
  | readonly PromptDeclaration[]
  | Prompts
  | McpServerPromptsConfig;

/**
 * Config-object form of the resources slot. Supply `use` (an
 * adopter-owned `Resources` source — the server never closes it) plus an
 * optional per-connection `filter`. There is no `declarations` form:
 * unlike prompts, a resource binding needs a resolver function, so the
 * adopter constructs the source.
 */
export interface McpServerResourcesConfig {
  /** Adopter-supplied Resources source. Server does NOT close it. */
  readonly use?: Resources;
  /** Per-connection visibility predicate for fixed resources. */
  readonly filter?: ResourcesFilter;
}

/**
 * The resources slot accepts two shapes:
 *
 *   1. `Resources` — instance shorthand. Adopter-supplied; the server
 *      uses it as-is and never closes it.
 *   2. {@link McpServerResourcesConfig} — config object wrapping an
 *      existing instance plus an optional per-connection `filter`.
 *
 * Discrimination is structural — anything with the `Resources` method
 * surface goes to form 1, plain objects go to form 2.
 */
export type McpServerResourcesOptions = Resources | McpServerResourcesConfig;

/**
 * Capability-advertisement opt-OUTS. The harness drives defaults from
 * what's actually wired; this only lets adopters REMOVE a capability
 * that would otherwise be advertised. Setting an entry to `true` is a
 * no-op when the capability isn't wired (no lying on the wire).
 */
export interface McpServerCapabilitiesOptions {
  readonly tools?: boolean;
  readonly prompts?: boolean;
  readonly resources?: boolean;
  readonly elicitation?: boolean;
  /**
   * Pattern-B tasks capability. Advertised when at least one tool
   * declares `taskSupport: "required" | "supported"`. Opt out with
   * `false`.
   */
  readonly tasks?: boolean;
  /**
   * Argument-completion capability. Advertised when the `completions`
   * slot carries at least one handler. Opt out with `false`.
   */
  readonly completions?: boolean;
  /**
   * Structured-logging capability (`notifications/message` +
   * `logging/setLevel`). Advertised ON by default — every MCP request
   * context gets a `ctx.log` sink. Opt out with `false` (drops the
   * capability AND makes `ctx.log` undefined).
   */
  readonly logging?: boolean;
}

/**
 * Spec-extension advertisements — the MCP `capabilities.extensions`
 * field. Keys are extension identifiers (the spec's convention is a
 * vendor-prefixed name such as `io.modelcontextprotocol/ui`); values are
 * the extension's own negotiation object, shaped by that extension's
 * spec, not by MCP core.
 *
 * **Why this is a separate slot from {@link McpServerCapabilitiesOptions}.**
 * The closed capability set (tools / prompts / resources / tasks /
 * completions / logging) is HARNESS-DRIVEN: the harness knows whether a
 * projection module is attached, so it can refuse to advertise something
 * it cannot serve — `capabilities.X = true` is a deliberate no-op ("no
 * lying on the wire"). Extensions invert that. An extension's surface
 * lives outside the harness's knowledge — a `ui://` resource template, a
 * `_meta` convention, an out-of-band rendering contract — so the harness
 * has nothing to verify a claim against. **The adopter owns the truth of
 * an extension claim.** Advertising `io.modelcontextprotocol/ui` and then
 * serving no `ui://` resources is a bug this slot cannot catch. Widening
 * `capabilities` to carry extensions would have quietly dissolved the
 * verification invariant that makes the closed set trustworthy; keeping
 * them apart makes the asymmetry legible at the call site.
 *
 * The type is the SDK's own `ServerCapabilities["extensions"]` — values
 * must be objects, per the spec's `AssertObjectSchema`.
 *
 * @see https://modelcontextprotocol.io — `ServerCapabilities.extensions`
 */
export type McpServerExtensionsOptions = Readonly<NonNullable<ServerCapabilities["extensions"]>>;

/**
 * Argument-completion slot — the server-config OVERRIDE, and the only completion
 * path a standalone server (one projecting no native prompts surface) has.
 *
 * Maps a prompt name to a per-argument map of {@link CompletionHandler}s — the
 * sugar builders in `@agentick/mcp` (`completeFromList`, `completeFromEnum`,
 * `completeDependent`, ...) produce these. When a client issues
 * `completion/complete` for `ref/prompt` + argument name, the matching handler
 * runs; unknown refs / arguments resolve to an empty value list (no protocol
 * error — clients probe freely).
 *
 * **A prompt declaring its own `complete` needs nothing here.** When the server
 * projects a `prompts` surface, `completion/complete` resolves through that
 * declaration's completion seam — the SAME resolver serving the agentick wire, so
 * one declaration answers both. This slot wins where both exist, because an
 * explicit per-connection handler is a deliberate override of the declaration.
 */
export interface McpServerCompletionsConfig {
  /**
   * Prompt-argument completion handlers, keyed by prompt name, then by
   * argument name. Overrides the projected prompt declaration's own `complete`.
   */
  readonly prompts?: Readonly<Record<string, Readonly<Record<string, CompletionHandler>>>>;
  /**
   * Resource-template argument completion handlers, keyed by the
   * template's `uriTemplate` (the `ref.uri` a `ref/resource` completion
   * request carries), then by template-variable name. Built from the
   * same `complete*` sugar as {@link prompts}. A `completion/complete`
   * with `ref.type === "ref/resource"` routes here; an unknown template
   * or variable resolves to an empty completion (clients probe freely).
   */
  readonly resources?: Readonly<Record<string, Readonly<Record<string, CompletionHandler>>>>;
  /**
   * The completions REGISTRY this server resolves named refs against — the
   * `use` form, mirroring how the `resources` slot receives its instance.
   *
   * A projected prompt argument may name a registry source
   * (`complete: "knowify.jobs"`) instead of inlining a resolver. The prompts
   * harness will not chase that name (it holds resolvers, it does not own the
   * registry), so it hands the name back and whoever asked resolves the second
   * hop. Wire the registry here and this server can. Omit it and a named ref
   * answers empty — the same silence every other unresolvable completion keeps.
   *
   * Always adopter-owned: a registry entry needs a resolver function, so the
   * server never constructs one and never closes it.
   */
  readonly use?: Completions;
}

/**
 * The completions slot — a config-object carrying prompt-argument and/or
 * resource-template-argument completion handlers, and/or the completions
 * registry that answers named refs.
 */
export type McpServerCompletionsOptions = McpServerCompletionsConfig;

/**
 * Elicit slot — opt-OUT for `ctx.elicit`. Elicitation is ON by
 * default: tool handlers receive `ctx.elicit` whenever the connected
 * client advertised the `elicitation` capability. The slot only
 * exists to let adopters with specific constraints (audit policies
 * that forbid server-initiated requests, security postures that
 * sandbox server→client communication, etc.) DISABLE it entirely:
 *
 *   elicit: false  →  ctx.elicit is always undefined, even for
 *                     clients that advertised the capability.
 *
 * Per ADR 42 §"What this ADR does NOT decide": elicit is sugar over
 * per-request `sdkServer.request("elicitation/create")` calls, not a
 * harness-backed source. The trichotomy convention does not apply
 * (no declarations / no instance / no shorthand) — boolean opt-out
 * is the right shape.
 *
 * Elicitation is NOT advertised in server capabilities (it's a
 * client-side capability in MCP); the server just issues
 * `elicitation/create` when it wants. The real gate is the client's
 * `initialize`-time capability advertisement — `ctx.elicit` is
 * `undefined` if the client didn't opt in, regardless of server
 * config.
 */
export interface McpServerElicitOptions {
  readonly enabled: boolean;
}

/**
 * Per-connection server instructions, projected into the MCP
 * `InitializeResult.instructions` field — free-form guidance a client
 * surfaces to its model on how to use this server.
 *
 * Two forms:
 *   - `string` — a fixed instruction block, identical for every client.
 *   - `(ctx) => string | Promise<string>` — computed per connection from
 *     the same {@link McpRequestContext} tool handlers see, so the text
 *     can vary by the authenticated identity (`ctx.mcp.user`), client
 *     info, transport, etc. Evaluated once per `initialize` (per
 *     connection); never cached across connections.
 */
export type McpServerInstructions = string | ((ctx: McpRequestContext) => string | Promise<string>);

/**
 * The adopter's redaction seam for the ingress identity STAMP — the
 * `IngressIdentity.user` record that rides `EventScope` on every crossing
 * operation and therefore lands in the durable journal for the persisted op
 * classes (`mcp:command:call-tool`, `mcp:command:initialize`).
 *
 * Receives the full authenticated record the `Authenticator` resolved; returns
 * the record to stamp, or `undefined` to stamp none. What it returns is used
 * VERBATIM — the adopter owns the policy, the framework owns the guarantee that
 * nothing ELSE reaches the stamp.
 *
 * Framework-derived fields are NOT this hook's job: `principal` (always
 * `user.id`) and `scopes` (always `user.scopes`) are stamped regardless.
 *
 * @see McpServerOptions.identityProjection
 */
export type McpIdentityProjection = (
  user: McpAuthenticatedUser,
) => Readonly<Record<string, unknown>> | undefined;

/**
 * Pluggable security stages. Defaults are transport-aware (stdio +
 * in-memory = allowAll; HTTP/WS = localOnly + rejectAll until config
 * provides explicit auth). Adopters override stages individually.
 */
export interface McpServerAuthOptions {
  readonly connectionGuard?: ConnectionGuard;
  readonly authenticator?: Authenticator;
  readonly authorizer?: Authorizer;
  readonly rateLimiter?: RateLimiter;
  readonly inputSanitizer?: InputSanitizer;
}

/**
 * The canonical adopter-facing options shape. Passed to
 * `new McpServerHarness(...)` (or `spawnStandaloneMcpServer`) /
 * `createGateway({ mcpServers: [...] })`.
 */
export interface McpServerOptions {
  /** Unique server name within the gateway. Used in observability + URL routing. */
  readonly name: string;
  /** Listeners. Adopters call factories (`stdioTransport()`, ...) and pass the returned objects. */
  readonly transports: readonly ServerTransport[];
  /** Tool registry + per-connection projection. Absent = tools capability NOT advertised. */
  readonly tools?: McpServerToolsOptions;

  /**
   * Capability-tree group prose for the tools above — stamped on every
   * `tools/list` result's `_meta` as `agentick/toolGroups` (one declaration
   * per group; member tools carry the matching path in their own
   * `_meta["agentick/group"]`). Ignored by group-unaware clients.
   */
  readonly toolGroups?: readonly ToolGroupInfo[];
  /** Prompts registry + per-connection projection. Absent = prompts capability NOT advertised. Lands #171d. */
  readonly prompts?: McpServerPromptsOptions;
  /**
   * Elicit opt-OUT. Elicitation is ON by default — tool handlers
   * receive `ctx.elicit` whenever the connected client advertised
   * the capability. Set `elicit: false` (or `{ enabled: false }`)
   * to forbid `ctx.elicit` entirely, regardless of client support
   * (audit policies, security postures sandboxing server→client
   * communication). Absent or truthy → default behavior.
   */
  readonly elicit?: boolean | McpServerElicitOptions;
  /**
   * Resources slot — a `ResourcesHarness` (or `{ use, filter }` config)
   * whose registry the server projects over `resources/*` (ADR 62).
   * Absent = resources capability NOT advertised. Adopter-owned: unlike
   * `prompts`, there is no declarative-array shorthand — a resource
   * binding needs a resolver function, so the adopter builds the source
   * and hands it in.
   */
  readonly resources?: McpServerResourcesOptions;
  /**
   * Argument-completion handlers. Absent = completions capability NOT
   * advertised. Keyed by prompt name → argument name → handler; use
   * the `complete*` sugar builders from `@agentick/mcp`.
   */
  readonly completions?: McpServerCompletionsOptions;
  /** Capability opt-OUTS. Defaults derive from what's actually wired. */
  readonly capabilities?: McpServerCapabilitiesOptions;
  /**
   * Spec extensions advertised under `capabilities.extensions` in every
   * connection's `initialize` result. Merged verbatim — the harness has
   * no surface to verify an extension claim against, so the adopter owns
   * its truth (see {@link McpServerExtensionsOptions} for why this is not
   * folded into `capabilities`).
   *
   * Conformant hosts gate extension behavior on this advertisement. MCP
   * Apps, for instance, will not render a `ui://` resource unless the
   * server negotiated it:
   *
   * ```ts
   * extensions: {
   *   "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
   * }
   * ```
   *
   * Absent (or empty) → no `extensions` key on the wire.
   */
  readonly extensions?: McpServerExtensionsOptions;
  /** Security pipeline. Defaults are transport-aware; adopters override stages individually. */
  readonly auth?: McpServerAuthOptions;
  /**
   * **The PII / credential redaction seam for the audit trail.** Projects the
   * authenticated user record onto `IngressIdentity.user` — the value stamped on
   * every crossing operation's `EventScope`, hence written to the durable
   * journal for the persisted op classes (`call-tool`, `initialize`) and
   * published on the bus for every crossing.
   *
   * Absent ⇒ the SAFE DEFAULT: only the four fields `McpAuthenticatedUser`
   * declares (`id`, `displayName`, `roles`, `scopes`). Anything an
   * `Authenticator` added through the record's open index signature — bearer
   * tokens, OAuth refresh material, email, tenant rows — is dropped, because
   * that bag is precisely where credentials live and the framework cannot tell
   * an adopter's `token` key from its `tenantId` key.
   *
   * Supply this hook to stamp MORE (a tenant id your dashboards group by) or
   * LESS (return `undefined` to stamp no `user` record at all). What you return
   * is stamped verbatim — including anything sensitive you put in it.
   *
   * The full record always remains available IN-PROCESS to tool handlers via
   * `ctx.mcp.user`; this option governs only what is serialized.
   *
   * ```ts
   * identityProjection: (user) => ({ id: user.id, tenantId: user.tenantId }),
   * ```
   *
   * TODO(identity-projection-home): OPEN PLACEMENT QUESTION — should this hook
   * ride the AUTHENTICATION component instead of server config? The transport
   * edge already resolves the tension the other way: `AuthSource.authenticate()`
   * returns an `IngressIdentity` directly, so at that edge the authenticator's
   * return value IS the audit stamp and there is nothing to project. Unifying
   * would give one authentication contract across two edges, with the
   * authenticator owning both the working record and its safe projection —
   * which is arguably where the knowledge lives, since whoever mints the record
   * knows which of its fields are credentials.
   *
   * Config-side FOR NOW because: (a) `Authenticator` stays single-purpose —
   * verification, not serialization policy; (b) redaction policy sits beside its
   * policy siblings (`auth`, journaling, `capabilities`) rather than inside a
   * stage; (c) shipped stages (`bearerTokenAuth`, `roleBasedAuthz`) would
   * otherwise grow pass-through projection options every adopter has to thread.
   *
   * @see McpIdentityProjection
   */
  readonly identityProjection?: McpIdentityProjection;
  /** Adopter-defined metadata (logging context, deployment tier, etc.). */
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Server identification advertised in `initialize`. Default: `{ name, version: "0.0.0" }`. */
  readonly serverInfo?: { readonly name: string; readonly version: string };
  /**
   * Per-connection server instructions projected into the MCP
   * `InitializeResult.instructions` field. A fixed `string`, or a
   * `(ctx) => string | Promise<string>` computed per `initialize` from
   * the request/auth context (so instructions can carry identity-specific
   * guidance). Absent = no `instructions` on the wire. See
   * {@link McpServerInstructions}.
   */
  readonly instructions?: McpServerInstructions;
}

/**
 * Validate + normalize `McpServerOptions`. Throws
 * {@link McpServerConfigInvalid} (concrete subclass of `McpServerError`)
 * on bad input. Returns the input unchanged on success — kept as a
 * separate step so adopters can validate ahead of harness construction
 * (e.g., from a CLI config-load path).
 *
 * Eager: surface bad configs at harness construction time, not at
 * first connection.
 */
export function validateOptions(options: McpServerOptions): McpServerOptions {
  if (typeof options.name !== "string" || options.name.length === 0) {
    throw invalid("name must be a non-empty string", ["name"]);
  }
  if (!Array.isArray(options.transports) || options.transports.length === 0) {
    throw invalid("transports must be a non-empty array", ["transports"]);
  }
  for (const [i, transport] of options.transports.entries()) {
    if (transport == null || typeof transport !== "object") {
      throw invalid(`transports[${i}] must be a ServerTransport object`, ["transports", String(i)]);
    }
    if (typeof (transport as { kind?: unknown }).kind !== "string") {
      throw invalid(`transports[${i}].kind must be a string`, ["transports", String(i), "kind"]);
    }
    if (typeof (transport as { listen?: unknown }).listen !== "function") {
      throw invalid(
        `transports[${i}] is missing listen() — pass the return value of a transport factory (stdioTransport(), httpTransport(), ...)`,
        ["transports", String(i)],
      );
    }
  }
  if (options.tools !== undefined) {
    validateToolsOption(options.tools);
  }
  if (options.prompts !== undefined) {
    validatePromptsOption(options.prompts);
  }
  if (options.resources !== undefined) {
    validateResourcesOption(options.resources);
  }
  if (options.elicit !== undefined) {
    if (typeof options.elicit === "boolean") {
      // OK — shorthand.
    } else if (
      typeof options.elicit === "object" &&
      options.elicit !== null &&
      typeof (options.elicit as { enabled?: unknown }).enabled === "boolean"
    ) {
      // OK — explicit config.
    } else {
      throw invalid("elicit must be a boolean or { enabled: boolean }", ["elicit"]);
    }
  }
  if (options.completions !== undefined) {
    validateCompletionsOption(options.completions);
  }
  if (
    options.capabilities !== undefined &&
    options.capabilities !== null &&
    typeof options.capabilities !== "object"
  ) {
    throw invalid("capabilities must be an object", ["capabilities"]);
  }
  if (options.extensions !== undefined) {
    validateExtensionsOption(options.extensions);
  }
  if (options.auth !== undefined && options.auth !== null && typeof options.auth !== "object") {
    throw invalid("auth must be an object", ["auth"]);
  }
  if (
    options.identityProjection !== undefined &&
    typeof options.identityProjection !== "function"
  ) {
    throw invalid("identityProjection must be a (user) => record | undefined function", [
      "identityProjection",
    ]);
  }
  if (
    options.instructions !== undefined &&
    typeof options.instructions !== "string" &&
    typeof options.instructions !== "function"
  ) {
    throw invalid("instructions must be a string or a (ctx) => string function", ["instructions"]);
  }
  return options;
}

function invalid(reason: string, path?: readonly string[]): McpServerConfigInvalid {
  return new McpServerConfigInvalid(path ? { reason, path } : { reason });
}

/**
 * Validate the `extensions` slot: a key/value bag whose keys are
 * non-empty identifiers and whose values are objects.
 *
 * Deliberately does NOT enforce a key FORMAT. Vendor-prefixed
 * reverse-DNS-ish names (`io.modelcontextprotocol/ui`) are the spec's
 * CONVENTION, not a grammar it validates — a server that refuses a
 * legal-but-unfashionable identifier is broken against the spec, not
 * strict.
 *
 * Value shape IS enforced, one notch tighter than the wire schema (which
 * accepts functions). A function or array can never round-trip as an
 * extension negotiation object, so rejecting them at construction beats
 * shipping unserializable garbage on every `initialize`.
 */
function validateExtensionsOption(option: McpServerExtensionsOptions): void {
  if (!isObject(option)) {
    throw invalid("extensions must be an object keyed by extension identifier", ["extensions"]);
  }
  for (const [key, value] of Object.entries(option)) {
    if (key.length === 0) {
      throw invalid("extensions keys must be non-empty strings", ["extensions"]);
    }
    if (!isObject(value)) {
      throw invalid(`extensions["${key}"] must be an object`, ["extensions", key]);
    }
  }
}

/**
 * Internal-shape view onto a resolved {@link McpServerPromptsOptions} —
 * the harness consumes this. Resolution happens via
 * {@link resolvePromptsOption}.
 */
export interface ResolvedPromptsOptions {
  readonly declarations: readonly PromptDeclaration[];
  readonly use: Prompts | null;
  readonly filter: PromptsFilter | null;
}

/**
 * Normalize the prompts option into its internal resolved shape. Throws
 * {@link McpServerConfigInvalid} on shape violations. Uses
 * `isPromptsInstance` from `@agentick/spec` (the canonical
 * structural guard) — no local duplicate.
 */
export function resolvePromptsOption(option: McpServerPromptsOptions): ResolvedPromptsOptions {
  if (Array.isArray(option)) {
    return { declarations: option, use: null, filter: null };
  }
  if (isPromptsInstance(option)) {
    return { declarations: [], use: option, filter: null };
  }
  const cfg = option as McpServerPromptsConfig;
  const hasDecls = cfg.declarations !== undefined;
  const hasUse = cfg.use !== undefined;
  if (hasDecls && hasUse) {
    throw invalid("prompts config must not set both `declarations` and `use`", ["prompts"]);
  }
  if (!hasDecls && !hasUse) {
    throw invalid("prompts config must set either `declarations` or `use`", ["prompts"]);
  }
  if (hasUse && !isPromptsInstance(cfg.use)) {
    throw invalid("prompts.use must be a Prompts instance", ["prompts", "use"]);
  }
  if (hasDecls && !Array.isArray(cfg.declarations)) {
    throw invalid("prompts.declarations must be an array", ["prompts", "declarations"]);
  }
  return {
    declarations: cfg.declarations ?? [],
    use: cfg.use ?? null,
    filter: cfg.filter ?? null,
  };
}

function validatePromptsOption(option: McpServerPromptsOptions): void {
  // Resolve to surface shape errors at validation time; discard result
  // (the harness re-resolves at construction time).
  resolvePromptsOption(option);
}

/**
 * Internal-shape view onto a resolved {@link McpServerResourcesOptions}.
 * The harness consumes this. Resolution happens via
 * {@link resolveResourcesOption}.
 */
export interface ResolvedResourcesOptions {
  readonly use: Resources | null;
  readonly filter: ResourcesFilter | null;
}

/**
 * Normalize the resources option into its internal resolved shape.
 * Throws {@link McpServerConfigInvalid} on shape violations. Uses
 * `isResourcesInstance` from `@agentick/spec` (the canonical
 * structural guard).
 */
export function resolveResourcesOption(
  option: McpServerResourcesOptions,
): ResolvedResourcesOptions {
  if (isResourcesInstance(option)) {
    return { use: option, filter: null };
  }
  const cfg = option as McpServerResourcesConfig;
  if (cfg === null || typeof cfg !== "object") {
    throw invalid("resources must be a Resources instance or a config object", ["resources"]);
  }
  if (cfg.use === undefined) {
    throw invalid("resources config must set `use`", ["resources", "use"]);
  }
  if (!isResourcesInstance(cfg.use)) {
    throw invalid("resources.use must be a Resources instance", ["resources", "use"]);
  }
  return { use: cfg.use, filter: cfg.filter ?? null };
}

function validateResourcesOption(option: McpServerResourcesOptions): void {
  resolveResourcesOption(option);
}

/**
 * Normalize the `elicit` slot to a boolean (true = ctx.elicit
 * available when client supports). ON by default; only an explicit
 * `false` or `{ enabled: false }` opts out.
 */
export function resolveElicitOption(option: boolean | McpServerElicitOptions | undefined): boolean {
  if (option === undefined) return true;
  if (typeof option === "boolean") return option;
  return option.enabled;
}

/**
 * Internal-shape view onto a resolved {@link McpServerCompletionsOptions}.
 * The projection layer consumes `prompts` directly; `hasHandlers`
 * drives whether the `completions` capability is advertised.
 */
export interface ResolvedCompletionsOptions {
  readonly prompts: Readonly<Record<string, Readonly<Record<string, CompletionHandler>>>>;
  readonly resources: Readonly<Record<string, Readonly<Record<string, CompletionHandler>>>>;
  readonly hasHandlers: boolean;
  /** The registry that answers a named ref, or `null` when none was wired. */
  readonly use: Completions | null;
}

/**
 * Normalize the completions option into its internal resolved shape.
 * Throws {@link McpServerConfigInvalid} on shape violations. `hasHandlers`
 * is `true` iff at least one prompt OR resource template carries at least
 * one argument handler — HALF the gate for advertising the `completions`
 * capability (a projected prompts surface is the other half; see
 * `McpServerHarness`).
 */
export function resolveCompletionsOption(
  option: McpServerCompletionsOptions,
): ResolvedCompletionsOptions {
  const prompts = option.prompts ?? {};
  const resources = option.resources ?? {};
  const hasHandlers = hasAnyHandler(prompts) || hasAnyHandler(resources);
  return { prompts, resources, hasHandlers, use: option.use ?? null };
}

/** True iff any inner arg-map in a two-level handler record is non-empty. */
function hasAnyHandler(
  byKey: Readonly<Record<string, Readonly<Record<string, CompletionHandler>>>>,
): boolean {
  for (const argMap of Object.values(byKey)) {
    if (Object.keys(argMap).length > 0) return true;
  }
  return false;
}

function validateCompletionsOption(option: McpServerCompletionsOptions): void {
  if (typeof option !== "object" || option === null) {
    throw invalid("completions must be an object", ["completions"]);
  }
  validateHandlerRecord(option.prompts, "prompts");
  validateHandlerRecord(option.resources, "resources");
  if (option.use !== undefined && !isCompletionsInstance(option.use)) {
    throw invalid("completions.use must be a Completions instance", ["completions", "use"]);
  }
}

/**
 * Validate a two-level `{ [key]: { [arg]: CompletionHandler } }` record.
 * `slot` is `prompts` (keyed by prompt name) or `resources` (keyed by
 * template uri) — used only for the error path.
 */
function validateHandlerRecord(
  record: Readonly<Record<string, Readonly<Record<string, CompletionHandler>>>> | undefined,
  slot: "prompts" | "resources",
): void {
  if (record === undefined) return;
  if (typeof record !== "object" || record === null) {
    throw invalid(
      `completions.${slot} must be an object keyed by ${
        slot === "prompts" ? "prompt name" : "resource template uri"
      }`,
      ["completions", slot],
    );
  }
  for (const [key, argMap] of Object.entries(record)) {
    if (typeof argMap !== "object" || argMap === null) {
      throw invalid(`completions.${slot}.${key} must be an object keyed by argument name`, [
        "completions",
        slot,
        key,
      ]);
    }
    for (const [argName, handler] of Object.entries(argMap)) {
      if (typeof handler !== "function") {
        throw invalid(
          `completions.${slot}.${key}.${argName} must be a CompletionHandler function`,
          ["completions", slot, key, argName],
        );
      }
    }
  }
}

/**
 * Internal-shape view onto a resolved {@link McpServerToolsOptions} —
 * the harness consumes this. Resolution happens via
 * {@link resolveToolsOption}.
 *
 * Both forms (array shorthand, config object) collapse to the same
 * pair: a canonical declarations registry and a `handlerRef → handler`
 * resolver. The projection layer (`installToolsHandlers`) consumes
 * exactly these two values, plus the projection rules.
 */
export interface ResolvedToolsOptions {
  /**
   * Canonical tool-declaration source. Always a {@link ToolCatalog} —
   * static arrays supplied by adopters wrap via `staticToolCatalog`;
   * dynamic sources feed reactivity to
   * `notifications/tools/list_changed` on the MCP wire.
   * Per-connection filter + transforms apply on top of `.list()`.
   */
  readonly registry: ToolCatalog;
  /**
   * Pattern-B-aware handler resolver. Returns the projection-internal
   * discriminated union — `kind: "inline"` for the common case
   * (returns `ContentBlock[]`), `kind: "task"` when the handler
   * returned a `TaskHandle` (Pattern B over MCP, #171d.3). Returns
   * `null` for unknown handlerRefs (the projection surfaces this as
   * a tool-not-found `CallToolResult`).
   */
  readonly resolveHandler: ToolHandlerResolver;
  /** Per-connection visibility predicate. */
  readonly filter: ToolsFilter | null;
  /** Per-connection name / metadata / schema transforms. */
  readonly transforms: readonly ToolTransform<McpRequestContext>[];
}

/**
 * Normalize the tools option into its internal resolved shape. Throws
 * {@link McpServerConfigInvalid} on shape violations.
 *
 * Both forms — array shorthand and config object — collapse to the
 * same pair `{ registry, resolveHandler }`. The handler is invoked
 * with the LIVE `McpRequestContext` (ADR 43: same shape as in-process
 * `ToolHandlerCtx`, just discriminated by `transport: "mcp"`).
 */
export function resolveToolsOption(option: McpServerToolsOptions): ResolvedToolsOptions {
  if (Array.isArray(option)) {
    return resolveFromToolDefinitions(option, null, []);
  }
  const cfg = option as McpServerToolsConfig;
  const hasTools = cfg.tools !== undefined;
  const hasRegistry = cfg.registry !== undefined;
  const hasResolver = cfg.resolveHandler !== undefined;
  if (hasTools && (hasRegistry || hasResolver)) {
    throw invalid(
      "tools config must not mix `tools` with `registry`/`resolveHandler` — pick one authoring pattern",
      ["tools"],
    );
  }
  if (hasRegistry !== hasResolver) {
    throw invalid("tools config must supply BOTH `registry` and `resolveHandler` together", [
      "tools",
    ]);
  }
  if (!hasTools && !hasRegistry) {
    throw invalid(
      "tools config must supply either `tools: ToolDefinition[]` OR `registry`+`resolveHandler`",
      ["tools"],
    );
  }
  if (hasTools) {
    if (!Array.isArray(cfg.tools)) {
      throw invalid("tools.tools must be an array of ToolDefinition", ["tools", "tools"]);
    }
    return resolveFromToolDefinitions(cfg.tools, cfg.filter ?? null, cfg.transforms ?? []);
  }
  // hasRegistry === true
  if (typeof cfg.resolveHandler !== "function") {
    throw invalid("tools.resolveHandler must be a function", ["tools", "resolveHandler"]);
  }
  // Accept either a static array (wrapped via staticToolCatalog) or a
  // live ToolCatalog (used directly). Live catalogs propagate their
  // change notifications to `sendToolListChanged` at connection scope.
  let registry: ToolCatalog;
  if (Array.isArray(cfg.registry)) {
    registry = staticToolCatalog(cfg.registry);
  } else if (isToolCatalog(cfg.registry)) {
    registry = cfg.registry;
  } else {
    throw invalid(
      "tools.registry must be a ToolDeclaration[] or a ToolCatalog (from @agentick/tool)",
      ["tools", "registry"],
    );
  }
  return {
    registry,
    resolveHandler: cfg.resolveHandler,
    filter: cfg.filter ?? null,
    transforms: cfg.transforms ?? [],
  };
}

function resolveFromToolDefinitions(
  created: readonly ToolDefinition<any, NoDeps>[],
  filter: ToolsFilter | null,
  transforms: readonly ToolTransform<McpRequestContext>[],
): ResolvedToolsOptions {
  const registry: ToolDeclaration[] = [];
  const handlersByRef = new Map<string, NonNullable<ToolDefinition["handler"]>>();
  for (const [i, t] of created.entries()) {
    if (!isToolDefinition(t)) {
      throw invalid(`tools[${i}] is not a ToolDefinition (missing declaration)`, [
        "tools",
        String(i),
      ]);
    }
    // A CLIENT-HANDLED tool (handler-less `defineTool`) has no server
    // handler to project onto the MCP server — an MCP server the host
    // OWNS must resolve its own handlers. Reject explicitly.
    const handlerRef = t.declaration.handlerRef;
    if (t.handler === undefined || handlerRef === undefined) {
      throw invalid(
        `tools[${i}] is client-handled (no handler); MCP server tools require a handler`,
        ["tools", String(i)],
      );
    }
    registry.push(t.declaration);
    handlersByRef.set(handlerRef, t.handler);
  }
  const resolveHandler: ResolvedToolsOptions["resolveHandler"] = (handlerRef) => {
    const h = handlersByRef.get(handlerRef);
    if (!h) return null;
    return async (input, ctx) => {
      // ADR 43: McpRequestContext IS a ToolHandlerCtx (with
      // `transport: "mcp"` discriminator). Pass directly; no stub /
      // adapter needed.
      const result = await h(input, { ctx, use: {} });
      // Pattern B (#171d.3) — the handler returned a TaskHandle (via
      // `ctx.tasks!.submit(...)`). The projection layer registers the
      // handle in the per-connection server-task registry, returns
      // CreateTaskResult on the wire, and emits
      // `notifications/tasks/status` as the task progresses. Checked
      // BEFORE the currency normalization: a TaskHandle is an object
      // and would otherwise be mistaken for a result envelope.
      if (isTaskHandle(result)) {
        return { kind: "task", handle: result };
      }
      // ADR 70 — the result currency: `string` (text sugar),
      // `ContentBlock[]`, or a `{ content, structuredContent?, isError? }`
      // envelope. Normalize to one inline result and thread
      // structuredContent + isError onto the wire `CallToolResult`.
      if (
        typeof result === "string" ||
        Array.isArray(result) ||
        (typeof result === "object" && result !== null && "content" in result)
      ) {
        const normalized = normalizeToolResult(result as ToolResultInput);
        // 3b-0b-B — result-side MCP `_meta` rides through the envelope's
        // open `metadata` bag under `metadata.mcp.meta` (the
        // `mcpResultExtensions` convention). Project it onto the wire
        // `CallToolResult._meta`; absent ⇒ the wire result omits `_meta`
        // (byte-identical to before). Canonical producer:
        // `wwwAuthenticateMeta` for mid-session step-up auth.
        const resultMeta = readMcpResultExtensions(normalized.metadata)?.meta;
        return {
          kind: "inline",
          content: normalized.content,
          ...(normalized.structuredContent !== undefined
            ? { structuredContent: normalized.structuredContent }
            : {}),
          ...(normalized.isError !== undefined ? { isError: normalized.isError } : {}),
          ...(resultMeta !== undefined ? { _meta: resultMeta } : {}),
        };
      }
      // ToolHandlerResult can also be Effect<...>. The MCP server
      // projection doesn't speak Effect yet — Effect handlers land with
      // downstream integration. (Promise is already awaited above.)
      throw new Error(
        "MCP-server tool handlers must return a string, ContentBlock[], or " +
          "{ content, structuredContent?, isError? } envelope (inline), or a " +
          "TaskHandle (Pattern B via ctx.tasks!.submit). Effect handlers are deferred.",
      );
    };
  };
  return { registry: staticToolCatalog(registry), resolveHandler, filter, transforms };
}

function validateToolsOption(option: McpServerToolsOptions): void {
  // Resolve to surface shape errors at validation time; discard
  // result (the harness re-resolves at construction time).
  resolveToolsOption(option);
}
