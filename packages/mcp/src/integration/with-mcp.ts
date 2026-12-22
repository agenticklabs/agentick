/**
 * `withMCP({ servers })` — `SessionExtension` that wires N MCP server
 * connections PER SESSION + auto-registers each server's discovered
 * tools into the session's ToolExecutor.
 *
 * Per-session architecture — the architectural floor for MCP
 * in v2. Each (session, server) gets its own `McpClientHarness`:
 *
 *   - **Multi-tenant correct**: MCP binds OAuth tokens, Mcp-Session-Id,
 *     and authorization to the connection. Different users on the
 *     same agentick host MUST have different connections (different
 *     tokens). Sharing connections across users is a wire violation.
 *   - **Concurrent elicits work by construction**: each harness has
 *     a fixed elicit-address (its session's). No slot, no race,
 *     no `mcp:warning:routing-ambiguous` heuristics.
 *   - **Per-session OAuth context**: even same-user-different-sessions
 *     gets isolated auth scopes (debug vs prod, sandbox vs real).
 *
 * ## Lifecycle
 *
 *   1. Each session install runs `withMCP`'s `install(installer)`
 *      against a fresh `SessionInstaller`, and resolves that session's
 *      servers: the fixed list, or the host's answer for this session
 *      and its owner (see {@link McpServerSource}).
 *   2. For each server config, the extension constructs a per-session
 *      `McpClientHarness` on the shared substrate, with the
 *      installer's elicit harness address fixed at construction.
 *   3. Connects + discovers tools. For each:
 *        a. Registers a handler closure via
 *           `installer.registerToolHandler(handlerRef, handler)`.
 *           handlerRef includes the sessionId to keep registrations
 *           unique across sessions on the shared resolver.
 *        b. Records the tool's declaration + handlerRef via
 *           `installer.registerExtensionTool(...)` with binding
 *           `{ scope: "extension", level: "session" }`.
 *   3b. Surfaces the server's RESOURCES: discovers
 *      `resources/list` + `resources/templates/list` and proxy-registers
 *      each into the session's `ResourcesHarness` (`installer.resources`)
 *      under the adopter alias (`mcp://<serverId>/<originalUri>`), so the
 *      model reads them via `resource_read` and our own MCP-server
 *      projection re-exposes them. Re-surfaced on
 *      `notifications/resources/list_changed`. See `resource-surface.ts`.
 *   4. Exposes the per-session clients on the `bridges.mcp` slot via
 *      `installer.registerNamespace("mcp", { client, clients, sync })`.
 *      `sync()` resolves the servers again and mounts / unmounts the
 *      difference by server id, so a session follows its host's store
 *      without being recreated.
 *   5. `installer.onClose` cascades — every mounted server is unmounted
 *      when the session closes (NOT when the app closes — each
 *      session owns its connections).
 *
 * ## Connection fan-out
 *
 * N sessions × M servers → N×M connections. Acceptable for
 * HTTP-remote transports (cheap streams). Wasteful for stateless
 * local stdio adapters and for high-tenant deployments.
 *
 * **FUTURE OPTIMIZATION (track in coming weeks)** — connection pool
 * keyed by authentication principal sits BENEATH McpClientHarness
 * via a `connection: McpConnectionRef` indirection. Sessions check
 * connections OUT for the duration of a tick / callTool, back IN
 * when done. Same auth principal → connection sharing; different
 * principals → connection isolation (wire-correct). `Mcp-Session-Id`
 * makes Streamable HTTP cleanly resumable across check-outs. Nothing
 * above this file changes when the pool is introduced. Documented
 * in the package README's "Connection lifecycle". Defer until production
 * load demands it.
 *
 * ## Failure modes
 *
 *   - A server failing to connect for a given session is recorded
 *     but doesn't abort the rest of that session's servers — the
 *     lifecycle FSM transitions to `degraded` (or `reconnecting` if
 *     a policy is set). Observe via `bridges.mcp.client(id).state`
 *     or the bus envelope `mcp:<scopeId>:state`.
 *   - Tool name collision across servers WITHIN the same default
 *     prefix shape is impossible by construction (the serverId
 *     prefix disambiguates).
 *
 * @see ./content-mapper.ts for the CallToolResult → ContentBlock[] mapping
 */

import type {
  CredentialsHarnessProtocol,
  Prompts,
  SessionExtension,
  SessionInstaller,
  Unsubscribe,
} from "@agentick/spec";
import type {
  ContentBlock,
  ToolAnnotations,
  ToolDeclaration,
  ToolHandler,
  ToolResultEnvelope,
  ToolGroupInfo,
} from "@agentick/spec";
import { jsonSchema, toRegistration } from "@agentick/spec";

import { surfaceRemotePrompts } from "./prompt-surface.js";
import { readContext, type RuntimeContext } from "@agentick/runtime";

// Side-effect import — pulls in the `SessionHarnessProtocol.elicitation`
// module augmentation. The installer exposes elicit directly today
// (no `getSession` walk needed), but the augmentation keeps the
// typed lookup story honest for adopters who reach through
// `session.elicitation` after the fact.
import "@agentick/elicitation";

import type { Transport } from "@modelcontextprotocol/client";

import type { McpHookBridge } from "../bridge-types.js";
import { McpClientHarness, type McpListChangedEvent } from "../client/harness.js";
import type { McpAuth } from "../client/auth.js";
import { NoneAuth } from "../client/auth.js";
import type { McpToolDescriptor, ReconnectPolicy } from "../client/types.js";
import type { EraCodec } from "../client/era-codec.js";

import { mapCallToolResult } from "./content-mapper.js";
import { mcpTaskEffect } from "./task-bridge.js";
import { surfaceRemoteResources } from "./resource-surface.js";
import {
  isTransportFactory,
  type CredentialField,
  type TransportFactory,
  type TransportFactoryDeps,
} from "./transport-factory.js";
import { omitUndefined } from "@agentick/utils";

// ============================================================================
// Options
// ============================================================================

export interface McpServerConfig {
  /**
   * Unique server id. Used as the scope of the underlying harness,
   * the prefix for tool names registered into the session
   * ToolExecutor (`<serverId>__<toolName>`), and the lookup key on
   * `bridges.mcp.client(...)`.
   */
  readonly serverId: string;

  /**
   * What this server is, as of now, in the host's own terms: opaque, compared only for
   * equality. A sync that answers the same id with a different revision unmounts the
   * server and mounts it again, so a change of meaning under a stable id (signed in,
   * moved to another URL) is not mistaken for no change. Absent, the id alone decides.
   */
  readonly revision?: string;

  /**
   * Transport for this server. Two shapes:
   *
   *   - `Transport` — pre-built SDK transport instance (stdio,
   *     pre-authenticated HTTP, in-memory). Single-session use is
   *     safe; multi-session use shares the instance across sessions
   *     and breaks under concurrent connections.
   *
   *   - {@link TransportFactory} — `(deps) => Transport`. Constructed
   *     once per session at install time; `deps` carries the session-
   *     bound elicit binding (`installer.elicitation.elicit`) so
   *     OAuth-over-HTTP factories can wire
   *     `DefaultOAuthProvider({ elicit: deps.elicit, ... })` without
   *     adopter boilerplate per session. Each session gets its own
   *     transport, so multi-session deployments are safe.
   *
   * Adopters who don't need OAuth — stay with the pre-built form.
   * OAuth adopters use the factory.
   */
  readonly transport: Transport | TransportFactory;

  /** Auth strategy. Defaults to {@link NoneAuth} (stdio default). */
  readonly auth?: McpAuth;

  /** Era codec override; defaults to whatever `selectCodec` picks at handshake. */
  readonly codec?: EraCodec;

  /** Reconnect policy. Omitted = reconnect disabled. */
  readonly reconnect?: ReconnectPolicy;

  /**
   * Override the default `<serverId>__` prefix for registered tool
   * names. Adopters set this to `""` to keep tool names verbatim (at
   * the risk of cross-server collisions).
   */
  readonly toolPrefix?: string;

  /**
   * Override the default `<serverId>__` prefix on PROJECTED PROMPT names.
   *
   * Prefixed by default for the same reason tools are — two servers may both publish
   * `job_profitability`, and a collision is worse here than for tools because the loser
   * would simply be missing from a user's palette.
   *
   * Set `""` for bare names when there is one server and the prompts are user-facing:
   * `/jobs_over_budget` reads better in a command list than
   * `/acme__jobs_over_budget`.
   */
  readonly promptPrefix?: string;

  /**
   * Alias to namespace this server's RESOURCE uris under — `mcp://<alias>/<uri>`.
   * Defaults to `serverId`. **Set `""` to surface uris verbatim.**
   *
   * Namespacing exists because two servers may both publish `config://app`, and a
   * uri is the identity a resolver is registered under — a collision silently
   * shadows one server's resource with another's.
   *
   * But a uri is not a name: unlike a tool, a resource's uri is frequently
   * DOCUMENTED — by the server's own instructions, by its resource descriptions,
   * by prose the model reads. Rewriting it makes the model's most reliable source
   * of truth wrong. `acme://me` becomes `mcp://acme/acme://me`, the server
   * still tells the model to read `acme://me`, `resource_read` misses, and the
   * agent concludes the resource is broken.
   *
   * So: alias when hosting several third-party servers; pass `""` for a
   * first-party server you mount yourself and whose uri scheme you own.
   */
  readonly resourceAlias?: string;

  /**
   * Model narration for THIS server's tools, stamped as
   * `annotations.narrate`: `true` opts in while the app leaves `narrate`
   * unset, `false` opts out while the app sets `narrate: true`. Overrides the
   * `withMCP`-level {@link WithMCPOptions.narrate}; `undefined` inherits it.
   */
  readonly narrate?: boolean;

  /**
   * Client capability declaration sent in `initialize`. Defaults to
   * `{ elicitation: { form: {}, url: {} } }` — both substrate
   * elicit modes advertised. Roots / sampling capabilities land as
   * their bridges ship.
   */
  readonly capabilities?: Readonly<Record<string, unknown>>;

  /**
   * Display name surfaced in the `initialize` handshake. Defaults to
   * `serverId`.
   */
  readonly clientName?: string;

  /**
   * Client version surfaced in the `initialize` handshake. Defaults
   * to `1.0.0`.
   */
  readonly clientVersion?: string;

  /**
   * Default TTL (ms) used when calling this server's `taskSupport:
   * "required"` tools via the task-augmented wire (`tools/call` with
   * `task: { ttl }`). The server may clamp or override. Omit to leave
   * the field off the wire — server's own default applies.
   *
   * Per-tool override is not exposed in Phase B; if a future tool
   * needs a different ttl, add the field on the tool annotation and
   * have `taskSupport` carry the override at registration time.
   */
  readonly defaultTaskTtl?: number;
}

/** Who a session's servers are resolved for: the session, and its owner when it has one. */
export interface McpServersFor {
  readonly sessionId: string;
  readonly principal?: string;
}

/**
 * The host's store of servers, read per session the way agentick reads any host-owned
 * state: a snapshot, and a subscription that says when it may have changed.
 *
 * `servers` is called when the session installs (so again on every rehydrate) and after
 * every `onChange`, never on a timer. `subscribe` is called once per session at install;
 * `withMCP` unsubscribes when the session closes. A store that never changes needs no
 * `subscribe`. The host answers only what applies to the session's owner, so a server
 * they may not use never exists for them. Server ids must be unique within one answer.
 */
export interface McpServerStore {
  servers(session: McpServersFor): readonly McpServerConfig[] | Promise<readonly McpServerConfig[]>;
  subscribe?(session: McpServersFor, onChange: () => void): () => void;
}

/** A session's MCP servers: a fixed list, a function (a store that never changes), or a store. */
export type McpServerSource =
  | readonly McpServerConfig[]
  | ((session: McpServersFor) => readonly McpServerConfig[] | Promise<readonly McpServerConfig[]>)
  | McpServerStore;

function storeOf(source: McpServerSource): McpServerStore {
  if (typeof source === "function") return { servers: source };
  if (isServerStore(source)) return source;
  return { servers: () => source };
}

function isServerStore(source: McpServerSource): source is McpServerStore {
  return !Array.isArray(source) && typeof (source as McpServerStore).servers === "function";
}

export interface WithMCPOptions {
  readonly servers: McpServerSource;

  /**
   * Model narration for ALL MCP tools these servers register (see
   * {@link McpServerConfig.narrate}, which overrides it per server).
   */
  readonly narrate?: boolean;

  /**
   * Derive the credentials-store key for one of an MCP server's four
   * OAuth fields (`tokens` / `client` / `verifier` / `discovery`).
   * Default: `mcp:<serverId>:<field>` — a flat single-tenant scheme.
   *
   * Override to namespace credentials by user / tenant / any value
   * readable from the active {@link RuntimeContext} (typed via
   * `RuntimeContextUser` augmentation):
   *
   *     // Adopter app augments first (the trunk + its user seed
   *     // live in @agentick/spec):
   *     declare module "@agentick/spec" {
   *       interface RuntimeContextUser {
   *         readonly tenantId: string;
   *       }
   *     }
   *
   *     // Then in withMCP:
   *     credentialKey: (ctx, { serverId, field }) =>
   *       `mcp:${String(ctx.user?.tenantId ?? "anon")}:${serverId}:${field}`,
   *
   * Strategy pattern — same shape as sliding-window's `keyFn`,
   * bearer's `extract`, etc. The store stays singleton +
   * tenant-ignorant; user-awareness lives at this one composition site.
   *
   * ## Multi-tenant — recommended pattern
   *
   * Under the runtime context model, the cleanest multi-tenant
   * approach is **structural identity** — encode the principal in the
   * harness's `serverId` itself rather than reading from ambient
   * context. Each principal gets its own `McpClientHarness` instance:
   *
   *     withMCP({
   *       servers: [{
   *         serverId: `linear:user-${principal.userId}`,
   *         transport: ...,
   *       }],
   *     });
   *
   * The default `credentialKey` (`mcp:<serverId>:<field>`) then
   * already namespaces per-principal because `serverId` itself does.
   * No `credentialKey` override needed.
   *
   * ## When `credentialKey` is genuinely useful
   *
   * The override matters when multiple principals SHARE a harness
   * instance and you want their credentials kept separate within the
   * shared store. That's the unusual case (most adopters fan out
   * per-principal harnesses). Document the propagation caveats
   * (`readContext()` returns `EMPTY_CONTEXT` inside Effect fibers
   * unless ctx was bound via `withContext` at the call boundary) and
   * prefer structural identity when feasible.
   */
  readonly credentialKey?: (
    ctx: RuntimeContext,
    deps: { readonly serverId: string; readonly field: CredentialField },
  ) => string;
}

/**
 * Default key composition when `WithMCPOptions.credentialKey` is unset.
 * Single-tenant flat scheme — `mcp:<serverId>:<field>`. Adopters
 * override the composition; the harness never reaches into the
 * default itself (the resolved string is what gets passed to the
 * provider).
 */
function defaultCredentialKey(serverId: string, field: CredentialField): string {
  return `mcp:${serverId}:${field}`;
}

// ============================================================================
// Extension factory
// ============================================================================

const EXTENSION_NAME = "@agentick/mcp";

/**
 * Stable `handlerRef` for one MCP tool, scoped to its owning session.
 * Format: `mcp:<sessionId>:<serverId>:<toolName>`. Per-session
 * handlerRefs keep registrations unique on the shared HandlerResolver
 * so two sessions running the same server don't overwrite each
 * other's handlers.
 */
function mcpHandlerRef(sessionId: string, serverId: string, toolName: string): string {
  return `mcp:${sessionId}:${serverId}:${toolName}`;
}

/**
 * Build the `ToolDeclaration` for one MCP-discovered tool. MCP's raw
 * JSON Schema is wrapped via `jsonSchema()` so it round-trips through
 * `StandardSchemaV1`; the executor's `toJsonSchema()` unwraps it at
 * the wire edge.
 *
 * `exposure: ["model", "dispatch"]` — MCP tools are reachable from
 * both doors.
 */
export function mcpDeclaration(
  sessionId: string,
  serverId: string,
  tool: McpToolDescriptor,
  localName: string,
  narrate: boolean | undefined,
): ToolDeclaration {
  const inputSchema = jsonSchema(tool.inputSchema);
  const outputSchema = tool.outputSchema !== undefined ? jsonSchema(tool.outputSchema) : undefined;
  // Bridge MCP's `tool.execution.taskSupport` vocabulary to our
  // framework-local `annotations.taskSupport` convention so the
  // executor's Pattern A/B branching sees a uniform shape regardless
  // of tool origin. MCP enum: optional|required|forbidden. Local
  // enum: supported|required|unsupported (matches earlier framework
  // shape predating the SDK revision).
  const mappedTaskSupport = mapMcpTaskSupport(tool.execution?.taskSupport);
  // Execution provenance (declaration-level): every MCP-discovered tool is
  // dispatched THROUGH the MCP harness to `serverId`, so its server-handled
  // result must carry `executedBy: "mcp:<serverId>"` rather than the default
  // `"agentick"`. Stamped ONCE here on the declaration — the tool executor
  // reads `annotations.executedBy ?? "agentick"` at the stamp site. This is a
  // server-side, in-process stamp; `executedBy` is absent from
  // `ClientToolAnnotations`, so no wire client can spoof it (see
  // `ToolAnnotations.executedBy`).
  const annotations: ToolAnnotations = {
    ...advertisedAnnotations(tool.annotations),
    ...omitUndefined({
      taskSupport: mappedTaskSupport,
      narrate,
    }),
    executedBy: `mcp:${serverId}`,
  };
  return {
    id: localName,
    name: localName,
    description: tool.description ?? `MCP tool ${serverId}/${tool.name}`,
    ...omitUndefined({
      group: metaStrings(tool._meta?.["agentick/group"]) ?? [serverId],
      summary: metaString(tool._meta?.["agentick/summary"]),
    }),
    inputSchema,
    ...(outputSchema !== undefined ? { outputSchema } : {}),
    exposure: ["model", "dispatch"],
    handlerRef: mcpHandlerRef(sessionId, serverId, tool.name),
    annotations,
  };
}

/**
 * Parse `_meta["agentick/toolGroups"]` from a `tools/list` RESULT — the group
 * prose manifest (one declaration per group; the shape SEP-993/-1300 style
 * proposals converge on). Malformed entries are dropped, not fatal: prose is
 * decoration, and a bad manifest must not cost the tools.
 */
export function toolGroupManifest(
  meta: Readonly<Record<string, unknown>> | undefined,
): ToolGroupInfo[] {
  const raw = meta?.["agentick/toolGroups"];
  if (!Array.isArray(raw)) return [];
  const out: ToolGroupInfo[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") continue;
    const g = entry as Record<string, unknown>;
    const path = metaStrings(g.path);
    if (path === undefined || typeof g.title !== "string" || typeof g.summary !== "string")
      continue;
    out.push({
      path,
      title: g.title,
      summary: g.summary,
      ...(typeof g.order === "number" ? { order: g.order } : {}),
    });
  }
  return out;
}

function metaString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function metaStrings(v: unknown): readonly string[] | undefined {
  if (typeof v === "string") return [v];
  return Array.isArray(v) && v.every((x) => typeof x === "string")
    ? (v as readonly string[])
    : undefined;
}

/**
 * The four advisory hints, each falling back to the default the MCP spec
 * assigns an omitted one — a server that annotates nothing is describing a
 * destructive, open-world tool, and leaving the hint absent instead would
 * silently read as the safe end of every scale.
 *
 * Read by type, never by cast: a server answering `readOnlyHint: "yes"` must
 * not become a `boolean` a confirmation gate later trusts. `title` gets no
 * default; the SDK's `ToolAnnotationsSchema` strips the bag to it plus the
 * four, so nothing else can arrive.
 */
function advertisedAnnotations(
  raw: Readonly<Record<string, unknown>> | undefined,
): ToolAnnotations {
  const { title, readOnlyHint, destructiveHint, idempotentHint, openWorldHint } = raw ?? {};
  const readOnly = typeof readOnlyHint === "boolean" ? readOnlyHint : false;
  // MCP scopes `destructiveHint` to non-read-only tools, so the default must
  // not manufacture a read-only-yet-destructive bag; a server that ADVERTISES
  // the contradiction is relayed as its own claim.
  // TODO(mcp-trust): materialization erases advertised-vs-defaulted, so a
  // policy cannot say "trust server X's silence, still confirm its explicit
  // destructives". If a deployment needs that, the knob is per-server on the
  // withMCP config — never on the executor.
  const destructiveDefault = !readOnly;
  return {
    ...omitUndefined({ title: typeof title === "string" ? title : undefined }),
    readOnlyHint: readOnly,
    destructiveHint: typeof destructiveHint === "boolean" ? destructiveHint : destructiveDefault,
    idempotentHint: typeof idempotentHint === "boolean" ? idempotentHint : false,
    openWorldHint: typeof openWorldHint === "boolean" ? openWorldHint : true,
  };
}

/**
 * Translate MCP's `execution.taskSupport` enum to our local
 * `annotations.taskSupport` convention. Mapping:
 *
 *   MCP "required"  → local "required"   (server WILL create a task)
 *   MCP "optional"  → local "supported"  (caller chooses per-call)
 *   MCP "forbidden" → local "unsupported"
 *   undefined       → undefined          (tool stays inline)
 */
function mapMcpTaskSupport(
  v: "optional" | "required" | "forbidden" | undefined,
): "required" | "supported" | "unsupported" | undefined {
  switch (v) {
    case "required":
      return "required";
    case "optional":
      return "supported";
    case "forbidden":
      return "unsupported";
    default:
      return undefined;
  }
}

/** A server mounted in one session: its client, and how to take it out again. */
interface Mounted {
  readonly harness: McpClientHarness;
  readonly unmount: () => Promise<void>;
  /** Let go of it as the session ends. Its tools stay: their executor ends with the session. */
  readonly release: () => Promise<void>;
  /** The revision it was mounted at; a sync answering another remounts it. */
  readonly revision?: string | undefined;
}

/** The tools one server registered, by their session-local name. */
type RegisteredTools = ReadonlyMap<string, readonly Unsubscribe[]>;

interface Surface {
  unsubs: readonly Unsubscribe[];
  readonly discover: () => Promise<readonly Unsubscribe[]>;
}

/** A transport that never opens: `start` rejects with why it could not be built. */
function failedTransport(cause: unknown): Transport {
  return {
    start: () => Promise.reject(cause),
    send: () => Promise.reject(cause),
    close: () => Promise.resolve(),
  };
}

/**
 * Construct one per-session `McpClientHarness` for a server config.
 * The harness's elicit address is fixed at construction to the
 * session's elicit harness — no slot, no resolver callback, no race.
 *
 * `credentials` is the session's `credentials` namespace if an extension
 * registered one; `undefined` means OAuth providers fall back to in-memory. `keyOfField` is the
 * resolved key strategy for this server — defaulted from
 * `defaultCredentialKey` or composed from the adopter's
 * `WithMCPOptions.credentialKey`.
 */
async function mkClient(
  installer: SessionInstaller,
  config: McpServerConfig,
  credentials: CredentialsHarnessProtocol | undefined,
  keyOfField: (field: CredentialField) => string,
): Promise<McpClientHarness> {
  // Build the factory-deps shape once; both the initial build and
  // the `rebuildTransport` closure consume the same object with a
  // different `interactive` flag. `credentials` is conditionally
  // present in the spread — adopters whose factories don't need it
  // can ignore it; OAuth factories destructure it.
  const baseDeps = (interactive: boolean): TransportFactoryDeps => ({
    elicit: (request) => installer.elicitation.elicit(request),
    serverId: config.serverId,
    sessionId: installer.sessionId,
    ...(installer.principal !== undefined ? { principal: installer.principal } : {}),
    credentialKey: keyOfField,
    interactive,
    ...(credentials !== undefined ? { credentials } : {}),
  });

  // A factory that throws yields a transport whose start rejects with the same error, so
  // the failure lands on this server's status (credentials-missing for
  // `McpCredentialsRequiredError`, else `error`) instead of aborting the session's install.
  const build = async (interactive: boolean): Promise<Transport> => {
    if (!isTransportFactory(config.transport)) return config.transport;
    try {
      return await config.transport(baseDeps(interactive));
    } catch (err) {
      return failedTransport(err);
    }
  };
  const transport = await build(false);
  const rebuildTransport = isTransportFactory(config.transport)
    ? ({ interactive }: { interactive: boolean }) => build(interactive)
    : undefined;

  const harness = new McpClientHarness(
    `${installer.sessionId}:mcp:${config.serverId}`,
    installer.substrate.journal,
    installer.substrate.bus,
    installer.substrate.inbox,
    {
      serverId: config.serverId,
      // The owning session — the `scopeId` above is this harness's WORK identity
      // (`<sessionId>:mcp:<serverId>`) and cannot serve as the runtime coordinate.
      parentScope: { sessionId: installer.sessionId },
      transport,
      auth: config.auth ?? new NoneAuth(),
      elicitAddress: installer.elicitation.address,
      ...omitUndefined({
        codec: config.codec,
        reconnect: config.reconnect,
        capabilities: config.capabilities,
        rebuildTransport,
      }),
      clientInfo: {
        name: config.clientName ?? config.serverId,
        version: config.clientVersion ?? "1.0.0",
      },
    },
  );
  await harness.ready;
  return harness;
}

/**
 * Discover one server's tools and register them with the installer.
 * Each tool gets:
 *   1. A dispatch handler in the shared HandlerResolver, keyed by
 *      a per-session `handlerRef` so cross-session registrations
 *      don't collide.
 *   2. A `ToolRegistration` bound to `{ scope: "extension",
 *      level: "session" }`. Lands in the session's ToolExecutor
 *      initialTools by way of `installer.registerExtensionTool`.
 */
/** Resolve the session's prompts namespace and project this server's prompts into it. */
async function discoverAndRegisterPrompts(
  installer: SessionInstaller,
  config: McpServerConfig,
  harness: McpClientHarness,
): Promise<readonly Unsubscribe[]> {
  // `getNamespace` is dynamic — any extension installed before this one is visible — so a
  // missing namespace means prompts were never declared, and there is nothing to project
  // into. Declare prompts before this extension.
  const prompts = installer.getNamespace<Prompts>("prompts");
  if (prompts === undefined) return [];
  return surfaceRemotePrompts(
    prompts,
    config.serverId,
    config.promptPrefix ?? `${config.serverId}__`,
    harness,
  );
}

async function discoverAndRegisterTools(
  installer: SessionInstaller,
  config: McpServerConfig,
  harness: McpClientHarness,
  defaultNarrate: boolean | undefined,
): Promise<RegisteredTools> {
  const prefix = config.toolPrefix ?? `${config.serverId}__`;
  // Per-server `narrate` overrides the `withMCP`-level default; `undefined`
  // at both levels = narration ON (the framework default).
  const narrate = config.narrate ?? defaultNarrate;
  const registered = new Map<string, readonly Unsubscribe[]>();

  // Paginated, like the prompt and resource surfaces: a server with more tools
  // than one page advertises them across pages, and stopping at the first would
  // register a silently truncated tool set — the model would simply never see
  // the rest, with no error to explain it.
  let cursor: string | undefined;
  // The capability-tree contract for proxied tools (mirrors `agentick/group`
  // on each tool): a group-less tool files under `[serverId]`, and a synthesized
  // server-level group gives that bucket prose from the server's own identity.
  // A server that ships a real manifest (`_meta["agentick/toolGroups"]` on the
  // list RESULT) upserts over the synthesized default — registration order
  // below makes the manifest win.
  //
  // Every page is listed before anything is registered, so a listing that fails
  // part-way changes nothing and the server's previous tools stay.
  const manifests: ToolGroupInfo[] = [];
  const listed: McpToolDescriptor[] = [];
  do {
    const page = await harness.listTools(cursor);
    manifests.push(...toolGroupManifest(page._meta));
    listed.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor !== undefined);

  let sawGroupless = false;
  for (const tool of listed) {
    if (tool._meta?.["agentick/group"] === undefined) sawGroupless = true;
    const localName = `${prefix}${tool.name}`;
    const handlerRef = mcpHandlerRef(installer.sessionId, config.serverId, tool.name);
    // Detect REMOTE task support from MCP's canonical
    // `execution.taskSupport` (per SDK 1.29.0 ToolSchema), translated
    // via {@link mapMcpTaskSupport} to our framework vocabulary.
    // The three branches mirror the three MCP enum values:
    //
    //   "required" (= local "required")  — every call goes through the
    //     task wire. Handler always submits via `ctx.tasks.submit`;
    //     the executor's Pattern A/B branching governs whether the
    //     model sees a `task_ref` or the eventual blocks.
    //   "optional" (= local "supported") — server CAN run as a
    //     task; client picks per call. Handler reads the resolved
    //     dispatch task mode from `ctx.task`:
    //       - `"ref"`              → use task wire + return TaskHandle.
    //       - `"auto"` / `"inline"` → call inline + return blocks.
    //     Default behavior is inline — matches the framework-wide
    //     decision that `supported` tools behave like every other
    //     tool unless the adopter explicitly opts in.
    //   "forbidden" / undefined (= local "unsupported" / undefined) —
    //     handler always calls inline; the task wire is never
    //     exercised. Pre-flight rejects `task: "ref"` for these.
    const localTaskSupport = mapMcpTaskSupport(tool.execution?.taskSupport);
    const handler: ToolHandler =
      localTaskSupport === "required"
        ? (input, { ctx }) =>
            ctx.tasks!.submit<readonly ContentBlock[]>((workCtx) =>
              mcpTaskEffect(
                harness,
                {
                  name: tool.name,
                  args: input as Readonly<Record<string, unknown>>,
                  taskOptions:
                    config.defaultTaskTtl !== undefined ? { ttl: config.defaultTaskTtl } : {},
                },
                workCtx,
              ),
            )
        : localTaskSupport === "supported"
          ? makeSupportedHandler(harness, tool, config)
          : async (input): Promise<ToolResultEnvelope> => {
              const result = await harness.callTool(
                tool.name,
                input as Readonly<Record<string, unknown>>,
              );
              // The FULL result, not just its blocks: `_meta` (the MCP-Apps
              // `ui` descriptor's carriage), `structuredContent`, and the
              // domain-error flag all belong on the DispatchResult. The
              // mapped shape IS a `ToolResultEnvelope`.
              return mapCallToolResult(result);
            };
    registered.set(localName, [
      installer.registerToolHandler(handlerRef, handler),
      installer.registerExtensionTool(
        toRegistration(
          mcpDeclaration(installer.sessionId, config.serverId, tool, localName, narrate),
          {
            scope: "extension",
            extensionName: EXTENSION_NAME,
            level: "session",
          },
        ),
      ),
    ]);
  }

  if (sawGroupless) {
    installer.registerToolGroups([
      {
        path: [config.serverId],
        title: `Tools from ${config.serverId}`,
        summary: `Tools provided by the connected "${config.serverId}" MCP server.`,
      },
    ]);
  }
  if (manifests.length > 0) installer.registerToolGroups(manifests);
  return registered;
}

/**
 * Per-call-opt-in handler for an MCP `taskSupport: "optional"` /
 * local `"supported"` tool. The dispatch's resolved task mode
 * (`ctx.task`) decides whether to route through the MCP task wire or
 * just call the tool inline. Default `"auto"` keeps inline behavior.
 *
 * Returns `ToolHandler` typed via assignment so the function's
 * two-branch return (TaskHandle vs Promise<blocks>) lands inside the
 * `ToolHandlerResult` union without contextual-typing fights.
 */
function makeSupportedHandler(
  harness: McpClientHarness,
  tool: { readonly name: string },
  config: McpServerConfig,
): ToolHandler {
  const handler: ToolHandler = (input, { ctx }) => {
    if (ctx.task === "ref") {
      return ctx.tasks!.submit<readonly ContentBlock[]>((workCtx) =>
        mcpTaskEffect(
          harness,
          {
            name: tool.name,
            args: input as Readonly<Record<string, unknown>>,
            taskOptions: config.defaultTaskTtl !== undefined ? { ttl: config.defaultTaskTtl } : {},
          },
          workCtx,
        ),
      );
    }
    // Same full-result mapping as the always-inline branch above. The
    // annotation is load-bearing for the same reason the old one was: without
    // it the contextual `ToolHandlerResult` lets the Promise's type parameter
    // absorb the whole union (TaskHandle included), and
    // `Promise<blocks | TaskHandle>` matches no member.
    const inline: Promise<ToolResultEnvelope> = harness
      .callTool(tool.name, input as Readonly<Record<string, unknown>>)
      .then((result): ToolResultEnvelope => mapCallToolResult(result));
    return inline;
  };
  return handler;
}

/**
 * `withMCP({ servers })` — per-session SessionExtension. See file
 * header for the lifecycle + multi-tenant rationale.
 */
export function withMCP(options: WithMCPOptions): SessionExtension {
  return {
    name: EXTENSION_NAME,
    target: "session",
    async install(installer: SessionInstaller): Promise<void> {
      // Absent unless an extension registered a `credentials` namespace;
      // OAuth providers then fall back to in-memory persistence.
      const credentials = installer.getNamespace<CredentialsHarnessProtocol>("credentials");
      const mounted = new Map<string, Mounted>();
      let closed = false;

      const mount = async (config: McpServerConfig): Promise<Mounted> => {
        // Per-server key resolver. Reads `RuntimeContext` at every
        // call (not once per session) so request-scoped principals
        // (e.g. `ctx.user?.tenantId` after adopter augments
        // `RuntimeContextUser`) compose correctly. Caveat: readContext()
        // returns EMPTY_CONTEXT inside Effect fibers.
        // Prefer structural identity (per-principal serverId) when
        // feasible; this hook is for cases where harnesses are shared.
        const serverKeyOf = (field: CredentialField): string =>
          options.credentialKey
            ? options.credentialKey(readContext(), { serverId: config.serverId, field })
            : defaultCredentialKey(config.serverId, field);
        const harness = await mkClient(installer, config, credentials, serverKeyOf);

        // What this server surfaces into the session. Tools are refreshed in place:
        // the new set registers over the old (a tool that persists is replaced, never
        // absent in between), then only the tools that disappeared are removed.
        // Resources and prompts are torn down and discovered again.
        let tools: RegisteredTools = new Map();
        const surfaces: Record<"resources" | "prompts", Surface> = {
          resources: {
            unsubs: [],
            discover: () =>
              surfaceRemoteResources(
                installer.resources,
                config.resourceAlias ?? config.serverId,
                harness,
              ),
          },
          prompts: {
            unsubs: [],
            discover: () => discoverAndRegisterPrompts(installer, config, harness),
          },
        };
        const refreshTools = async (): Promise<void> => {
          const previous = tools;
          try {
            tools = await discoverAndRegisterTools(installer, config, harness, options.narrate);
          } catch {
            // The listing failed; the previous tools stay until one succeeds.
            return;
          }
          for (const [name, unsubs] of previous) if (!tools.has(name)) for (const u of unsubs) u();
        };
        const refreshSurface = async (surface: Surface): Promise<void> => {
          for (const u of surface.unsubs) u();
          try {
            surface.unsubs = await surface.discover();
          } catch {
            // Non-fatal: a server that can't list a kind surfaces none of it.
            surface.unsubs = [];
          }
        };
        // Serialized, so overlapping refreshes never interleave; each ends when its
        // tool changes have reached the session's executor.
        let refreshing: Promise<void> = Promise.resolve();
        const refresh = (kinds: readonly McpListChangedEvent["kind"][]): Promise<void> => {
          refreshing = refreshing.then(async () => {
            for (const kind of kinds)
              await (kind === "tools" ? refreshTools() : refreshSurface(surfaces[kind]));
            await installer.toolsSettled().catch(() => undefined);
          });
          return refreshing;
        };

        // Discovery follows the harness into `connected` — at install, and after any later
        // `reconnect()` or `reauthenticate()`. A server whose first connect failed (no
        // credentials yet) gains its tools the moment it connects. Leaving `connected` keeps
        // the registrations: a transient drop should not churn the tool list.
        const unsubStatus = harness.onStatusChange((status) => {
          if (status.kind === "connected") void refresh(["tools", "resources", "prompts"]);
        });
        const unsubListChanged = harness.onListChanged((event) => void refresh([event.kind]));

        // Eager optimistic connect. A failure surfaces on `harness.status`, not out of the
        // install loop; a success has queued discovery, which completes before install
        // returns so the tools are dispatchable when the session starts.
        try {
          await harness.connect();
        } catch {
          // status carries it
        }
        await refreshing;

        const stopRefreshing = async (): Promise<void> => {
          unsubStatus();
          unsubListChanged();
          await refreshing;
        };
        const removeSurfaces = (): void => {
          for (const surface of Object.values(surfaces)) for (const u of surface.unsubs) u();
        };

        return {
          harness,
          unmount: async () => {
            await stopRefreshing();
            for (const unsubs of tools.values()) for (const u of unsubs) u();
            removeSurfaces();
            await installer.toolsSettled().catch(() => undefined);
            await harness.close();
          },
          release: async () => {
            await stopRefreshing();
            removeSurfaces();
            await harness.close();
          },
        };
      };

      const store = storeOf(options.servers);
      const session: McpServersFor = {
        sessionId: installer.sessionId,
        ...(installer.principal !== undefined ? { principal: installer.principal } : {}),
      };
      const resolve = async (): Promise<readonly McpServerConfig[]> => {
        const configs = await store.servers(session);
        const ids = new Set<string>();
        for (const config of configs) {
          if (ids.has(config.serverId))
            throw new Error(`withMCP: two servers share the id "${config.serverId}"`);
          ids.add(config.serverId);
        }
        return configs;
      };

      // Mounts and unmounts are serialized, so a sync never interleaves with the
      // install or another sync. A server whose id stays in the answer is left alone.
      let syncing: Promise<void> = Promise.resolve();
      const sync = (): Promise<void> => {
        const next = syncing.then(async () => {
          if (closed) return;
          const wanted = await resolve();
          const revisionOf = new Map(wanted.map((config) => [config.serverId, config.revision]));
          for (const [serverId, server] of [...mounted]) {
            if (revisionOf.has(serverId) && revisionOf.get(serverId) === server.revision) continue;
            mounted.delete(serverId);
            await server.unmount();
          }
          for (const config of wanted) {
            if (mounted.has(config.serverId) || closed) continue;
            mounted.set(config.serverId, { ...(await mount(config)), revision: config.revision });
          }
        });
        syncing = next.catch(() => undefined);
        return next;
      };

      await sync();
      // A change the store reports is applied like any sync; a failed one leaves the
      // mounts as they were, and the next change or sync tries again.
      const unsubscribe = store.subscribe?.(session, () => void sync().catch(() => undefined));
      installer.onClose(async () => {
        closed = true;
        unsubscribe?.();
        await syncing;
        for (const server of mounted.values()) await server.release();
        mounted.clear();
      });

      const bridge: McpHookBridge = {
        client: (serverId) => mounted.get(serverId)?.harness,
        get clients() {
          return [...mounted.values()].map((server) => server.harness);
        },
        sync,
        placement: {
          key: "mcpServers",
          unplaced: () =>
            mounted.size === 0
              ? undefined
              : {
                  message: `${mounted.size} connected MCP servers are not in the model's context.`,
                  count: mounted.size,
                },
        },
      };
      installer.registerNamespace("mcp", bridge);
    },
  };
}
