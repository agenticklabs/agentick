# @agentick/tool-executor

**One boundary turns tool calls into tool results.** Whether a call comes from the model, from host code, from a browser client, or across the inbox from another process, it funnels through the same pipeline — resolve, validate, guard, confirm, invoke, stamp, emit.

That funnel is the bet. A tool call here is an **operation**, not a function call: it carries a stable id, a journaled `requested → before → terminal` envelope sequence, a provenance stamp naming the gate it entered through, and an interceptor fold that policy hangs off. Which is why dispatch is idempotent per tool-call id, cancellable from another process, and auditable after the fact — none of which `handlers[name](input)` can offer.

Most adopters never construct this. `createApp` builds one per session, and you reach it as [`session.tools`](#sessiontools--the-host-handle).

## Install

```bash
npm install @agentick/tool-executor
```

Subpaths: `/client` (browser-side handles), `/testing` (fixture + registration builder).

## Quick start

The `/testing` fixture is the shortest path to a live pipeline — it wires the substrate so you can dispatch immediately. In an app the wiring is `createApp`'s job and the same surfaces hang off `session`. Tools are authored with [@agentick/tool](../tool).

```ts
import { z } from "zod";
import { createTool } from "@agentick/tool";
import { createTestHarness, fakeRegistration } from "@agentick/tool-executor/testing";

const add = createTool({
  name: "add",
  description: "Add two numbers",
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  exposure: ["model", "dispatch"], // reachable from both doors
  handlerRef: "h.add",
  handler: ({ a, b }) => `${a + b}`, // a bare string is sugar for one text block
});

const { harness } = await createTestHarness({
  tools: [fakeRegistration({ declaration: add.declaration, handlerRef: "h.add" })],
  // `handler` is optional on `createTool` — a handler-less tool is client-handled.
  handlers: [{ handlerRef: "h.add", handler: add.handler!, validator: add.validator }],
});

// The curated host handle — sync reads, async dispatch.
harness.tools.list({ exposure: "model" }); // → ToolInfo[]
await harness.tools.dispatch("add", { a: 1, b: 2 }); // → [{ type: "text", text: "3" }]

// The raw protocol call the loop makes on the model's behalf.
const result = await harness.dispatch({
  toolCallId: "c_1",
  name: "add",
  input: { a: 1, b: 2 },
  context: { via: "model", sessionId: "s_1" },
});
result.content; // [{ type: "text", text: "3" }]
result.executedBy; // "agentick" — executor-stamped, never handler-declarable
```

## Two doors, one pipeline

`context.via` names the door. Both doors run the same validation, the same confirmation gate, the same interceptors — and the door is observable to middleware, so a policy branches on it without inspecting private fields.

| Door              | Caller                                               | Journaled `origin` |
| ----------------- | ---------------------------------------------------- | ------------------ |
| `via: "model"`    | the loop, on a `tool_use` block                      | `model`            |
| `via: "dispatch"` | host code — `session.tools.dispatch(name, input)`    | `host`             |
| inbox message     | another process sends `tool:dispatch` to the address | `inbox`            |

`origin` names the **gate the operation entered through**, not the `via` a payload claims — an inbox-delivered dispatch is stamped by its delivering gate no matter what its body says. That is what makes the journal usable as an authorization record: who, through which gate, ran what.

`ToolDeclaration.exposure` decides which door reaches a tool; the wrong door is a `ToolPermissionError`.

| `exposure`              | Reachable from             |
| ----------------------- | -------------------------- |
| `["model"]`             | model only                 |
| `["dispatch"]`          | host only                  |
| `["model", "dispatch"]` | both                       |
| `["runtime"]`           | internal use; neither door |

> [!NOTE]
> Dispatch is idempotent on `toolCallId`: the operation id is derived from it, so re-dispatching the same call replays the cached terminal instead of running a side-effecting tool twice.

## `session.tools` — the host handle

The curated projection over the registry, shaped like its sibling handles. Reads are **sync** (an in-memory registry with a sync read surface holds a View), dispatch is async and carries host-door provenance.

```ts
session.tools.list({ exposure: "model" }); // ToolInfo[], precedence-resolved
session.tools.get("read_file")?.info; // per-tool handle + wire-safe projection
await session.tools.get("read_file")?.dispatch({ path: "notes.md" });
await session.tools.dispatch("read_file", { path: "notes.md" }); // host door
session.tools.has("ls"); // name, then alias
const off = session.tools.subscribeAll(() => rerender()); // registry topology
```

`ToolInfo` is the wire-safe row — `name`, `description`, `summary?`, `group?`, `exposure`, `aliases?`, `annotations?`, `hasInputSchema`. The live `StandardSchemaV1` validator never crosses; power users who need it keep `session.toolExecutor`.

**`summary` and `group`.** A tool's one-sentence `summary` and its capability-tree `group` path (`["api", "jobs"]`) ride the row so a client can render a grouped catalog — the model's lay of the land — without a schema per tool. The tree IS the set of paths; `createToolGroup` in `@agentick/tool` is the authoring sugar that stamps them.

### Names and paths — the `__` convention

`__` is the namespace separator in tool names (SEP-993's convention; LLM APIs
reject `/` and `.`) — `serverId__tool` from the MCP client is the same idea. A
RENDERER may derive a filing path from a `__`-bearing name when the tool
declares no `group`; the registry itself does not rewrite either half. Full
canonical identity — deriving names from paths and vice versa at registration —
is deliberately NOT shipped: it renames the model-visible fleet, which is a migration, not a patch.

### Group prose — `toolExecutor.groups`

What a group IS lives on the tools (their `group` paths). What a group MEANS lives in one declaration per path — `ToolGroupInfo { path, title, summary, order? }` — registered through `toolExecutor.groups.register(...)` (upsert by path), seeded via `initialToolGroups`, or contributed by an extension through `installer.registerToolGroups(...)`. `groups.list(root?)` reads them back sorted `order`-then-path, optionally scoped to one subtree (the root's own declaration included). The loop injects the result as `RenderContext.toolGroups`, so a prompt section can render the paragraph above the names. Prose is per-GROUP, never per-tool — carrying it on members would mean N wire copies and a dedupe with no authority rule.

Subscriptions fire only from registration mutations (`register` / `unregister` / `removeBoundTools` / `replaceCompilerTools`), never from the hot dispatch read path — so subscribing costs nothing per call.

**Aliases.** `ToolDeclaration.aliases` gives a tool alternate dispatch names. Lookup is exact-name first, then an alias index built at register time, so `dispatch("ls", …)` reaches `list_directory` and an alias can never shadow a real tool.

**On handler ctx.** The same handle rides every dispatch as `ctx.tools`, so a handler composes sibling tools — code-mode executors, orchestrator tools — through the identical journaled door and `"dispatch"` exposure gate as host code. Nothing weaker rides on ctx by default: a `["model"]`-only tool rejects from a handler exactly as it does from the host, unless the caller claims the model door (below). Composition policy (recursion, budgets) belongs to guards at the dispatch seam. A sub-dispatch currently journals as a fresh host-door call; nesting under the calling tool's span is not yet implemented.

### `DispatchOptions` — claiming a door, keeping the envelope

Two per-call options change what a host-door dispatch means and returns:

- **`via: "model" | "dispatch"`** — the door this call claims, checked against the declaration's `exposure`. Default `"dispatch"`. Pass `"model"` when the call is model-originated in substance but reaches the executor through the host door — a relay tool executing a call the model asked for. `via` is provenance, not an authentication boundary: everything holding the handle is in-process and equally trusted; the check keeps doors honest.
- **`envelope: true`** — resolve with the full `DispatchResult` instead of content blocks alone: the typed `structuredContent` (validated against the tool's `outputSchema`) and the domain-error `isError` flag, both of which the blocks-only shape drops.

Together they are what an **orchestrating tool** needs — the worked example being a code-execution tool whose generated programs call sibling tools as typed functions:

```ts
const execute_code = createTool({
  name: "execute_code",
  description: "Run a program; every reachable tool is in scope as a typed function.",
  inputSchema: z.object({ source: z.string() }),
  handler: async ({ source }, { ctx }) => {
    // The live surface, resolved per call — dynamically registered tools included.
    const names = ctx.tools!.list({ exposure: "model" }).map((t) => t.name);

    const bindings = Object.fromEntries(
      names.map((name) => [
        name,
        async (input: unknown) => {
          // The program executes the model's intent → claim the model door.
          // The envelope keeps the tool's typed output and error flag.
          const r = await ctx.tools!.dispatch(name, input, { via: "model", envelope: true });
          if (r.isError) throw new Error(r.content.map(textOf).join("\n"));
          return r.structuredContent ?? r.content;
        },
      ]),
    );

    return runInSandbox(source, bindings); // your runtime
  },
});
```

A tool that declares an `outputSchema` hands programs a **validated, typed value** (`r.structuredContent`) instead of prose to re-parse — declare one on any tool you expect code to compose over. Errors become ordinary exceptions the program can `try/catch`. Confirmation, validation, journaling, and client relay all still apply per inner call: the bindings are the same pipeline, not a bypass.

## Handler results — one currency, two failure channels

A handler returns a `string` (sugar for one text block), a `ContentBlock[]`, or an envelope. The three shapes are type-discriminable, so a wrong-shape return is a compile error rather than a silent reinterpretation.

```ts
import { createTool } from "@agentick/tool";
import { z } from "zod";

const readFile = createTool({
  name: "read_file",
  description: "Read a file",
  inputSchema: z.object({ path: z.string() }),
  outputSchema: z.object({ bytes: z.number() }),
  handler: async ({ path }) => {
    const found = await stat(path);
    if (!found) {
      // SOFT error: the dispatch RESOLVES with isError, the model reasons about it.
      return { content: `no such file: ${path}`, isError: true };
    }
    return {
      content: await read(path), // display half
      structuredContent: { bytes: found.size }, // validated against outputSchema
      metadata: { path }, // free-form, rides DispatchResult
    };
  },
});
```

- **Soft error** — `isError: true`. The handler ran; the result is error-flavoured but usable. The dispatch resolves.
- **Hard failure** — the handler throws. The dispatch **rejects** with a typed `ToolExecutorError`; no `DispatchResult` is produced.
- **`structuredContent`** is validated against the tool's `outputSchema` when both are present. A failure is a hard `ToolValidationError`, mirroring the input path. No `outputSchema` or no `structuredContent` ⇒ skipped.

`executedBy` and `durationMs` are stamped by the executor after the handler returns. An envelope that smuggles either — top-level or inside `metadata` — has them ignored; provenance is not handler-declarable. A layer that routes a tool elsewhere declares provenance once on the declaration instead: an MCP-backed tool carries `annotations.executedBy: "mcp:<serverId>"` so its result is attributed to that server, and plain local tools default to `"agentick"`.

Handlers may be sync, `async`, Effect-returning, or return a `TaskHandle` (see [task modes](#long-running-tools--task-modes)).

## The handler `ctx`

Handlers run at **dispatch**, separate from render. Everything session- or app-scoped arrives on `ctx`, resolved fresh from the live bridge — no stale render capture. The shape is identical whether the call arrives in-process or through an MCP-server projection, so handler code is portable across transports.

```ts
import type { ToolHandler } from "@agentick/tool-executor";

const handler: ToolHandler = async (input, { ctx, use }) => {
  ctx.toolCallId; // stable id — also the dispatch's idempotency key
  ctx.signal; // fires on caller abort, timeout, or inbox abort
  ctx.transport; // "in-process" here; "mcp" under an MCP-server projection
  ctx.task; // "auto" | "ref" | "inline" — resolved task mode for this call
  ctx.sessionId; // work-path identity, derived from the dispatching crossing
  ctx.responseFormat; // the output shape THIS send is bound to, when it carried one
  await ctx.state?.set("last", input); // the session store useSessionState reads
  ctx.emit({ name: "session:channel:my_channel", payload: input });

  // Out-of-band diagnostics + liveness. Each emits ONE bus event, fire-and-forget.
  ctx.log("info", { step: "started" }, "my-tool");
  ctx.log.warning({ retrying: true }); // RFC-5424 severities as methods
  const bar = ctx.progress.begin({ total: 10 }); // token = this call; nothing to invent
  bar.advance(1, "reading");

  // A real, journaled, guard-reachable operation — without registering a command.
  const rows = await ctx.run("retrieval", () => search(input));

  // Substrate sugar — same spelling in-process and over MCP.
  await ctx.elicit?.text("Which branch?");
  await ctx.resource?.read("file:///notes.md");
  const handle = ctx.tasks?.submit(() => longJob());

  use.theme; // `use` is the render-captured escape hatch — tree-positional context only

  return { content: "ok", structuredContent: { rows: rows.length } };
};
```

`ctx.log` / `ctx.progress` are **always present**, never optional, and structurally bus-only — they are never journaled, so diagnostic volume cannot bloat the recovery spine. They are not sent to any wire directly either: projections subscribe and forward (an MCP server to `notifications/message` and `notifications/progress`, the agentick client to its log stream). Emit once, receive everywhere. A dying bus never blocks or fails the dispatch.

### Reporting progress

`ctx.progress` is a callable object, like `ctx.log`. Two doors:

```ts
// The everyday door. The token is the tool call id, the frames obey the four laws.
const bar = ctx.progress.begin({ total: files.length, message: "indexing" });
for (const f of files) bar.advance(1, f.name);
bar.done();

// The raw door. An explicit token and a hand-built frame.
ctx.progress(ctx.mcp!.progressToken!, { progress: 3, total: 10, message: "reading" });
```

Reach for `begin()` unless you have a specific reason not to: it mints the token from the dispatch, counts for you, clamps to the total, refuses to go backwards, and emits an opening frame so a UI shows the bar the instant the work starts. Reach for the raw door when the token came from somewhere else — echoing an MCP client's `_meta.progressToken` back under the id it correlates on — or when the handler already owns its own counting. Both doors emit the same single bus event per frame.

**If you know the denominator, say it. If you don't, never fake one.** `begin({ total })` renders a bar; `begin()` renders a spinner, and a spinner that tells the truth beats a bar that invents `total: 100` and jumps. When the denominator arrives mid-flight — a `content-length` that only comes with the response headers — `bar.total(n)` upgrades the spinner to a bar exactly once. It throws if called twice, because a total that moves makes every frame drawn before it a lie.

There is no `done` flag on the wire. `bar.done()` fills the bar; what actually closes it is the tool call resolving — the operation's lifecycle, which the client is already watching.

`ctx.run(name, fn)` sits deliberately between `ctx.trace` (a span, no journal) and a registered command (typed hooks, addressability): a journaled operation, parented under the dispatch, reachable by guards and string-keyed hooks, minted inline. It is **not** a memoized checkpoint — re-invoking re-runs `fn`. When `RunOptions` is too small, `ctx.runner.runOperation(op, body)` is the primitive undiluted, exposed as a run-only view.

### Optional slots — `installer.provideToolCtx`

Capabilities that not every deployment mounts — a sandbox, say — reach handlers as typed `ctx` slots. A package declares the slot's type by augmenting `ToolHandlerCtxExtensions`, and fills it from its session extension:

```ts
declare module "@agentick/spec" {
  interface ToolHandlerCtxExtensions {
    readonly sandbox?: SandboxBridge;
  }
}

export const withSandbox = (): SessionExtension => ({
  name: "@agentick/sandbox",
  target: "session",
  install(installer) {
    const bridge = createSandboxBridge({ substrate: installer.substrate });
    installer.provideToolCtx("sandbox", () => bridge);
  },
});
```

The resolver runs on every dispatch, so a value born after the executor still arrives; `undefined` omits the slot. A second provider for the same slot throws `ToolCtxSlotTakenError`. Guard optional slots with `?`:

```ts
const sandbox = ctx.sandbox?.get("primary");
const out = await sandbox?.exec({ command: "ls -la" });
```

The same slots reach tree handlers (`guardToolDispatch`, transforms, observers) on their `ctx`, resolved per event; the render `ctx` never has them. A slot named like a render member a bridge contributes replaces it there: a tree guard's `ctx.state` is the handler's `get`/`set`/`update`, not the render reader. App-level `hooks` / `guards` / `use` do not receive them.

The executor receives the resolvers as `ctxProviders` and imports no optional package. Universal fields always win: provided slots are spread first, so a colliding key can never shadow `toolCallId`, `signal`, `transport`, or the rest.

## Confirmation

`annotations.requiresConfirmation` routes a call through the elicitation gate before the handler runs. It is a seam, not a flag — `true` always confirms, a predicate decides per call on the **validated** input.

```ts
const transfer = createTool({
  name: "transfer",
  description: "Move money between accounts",
  inputSchema: z.object({ amount: z.number(), payee: z.string() }),
  annotations: { requiresConfirmation: (i) => (i as Args).amount > 100 },
  confirmationMessage: (i) => `Send $${i.amount} to ${i.payee}?`,
  confirmationPreview: async (i) => ({ fee: await quoteFee(i.amount) }),
  handler: async (i) => `sent $${i.amount}`,
});
```

- **`confirmationMessage`** — static string or a per-call function (sync or async) over the validated input + ctx. Becomes the elicitation `message`; unset falls back to `Approve tool "<name>"?`.
- **`confirmationPreview`** — awaited before the ask and sent under `metadata.preview`, leaving `toolUseId` / `toolName` / `arguments` intact, so a client renders a diff or a cost breakdown without a bespoke channel.

The wire envelope is an ordinary elicitation with `hints.kind === "tool_confirmation"`. Approval requires `accepted` **and** `reply.approved === true`; every other outcome — declined, cancelled, aborted, schema violation, accepted-with-`approved: false` — becomes a denial-shaped result (`isError: true`, `executedBy: "agentick"` because the tool never ran). `reply.modifiedArguments` is re-validated before the handler runs. A wait past the bound is `ToolConfirmationTimeoutError`.

### When a tool declares no verdict

A tool with no `requiresConfirmation` of its own gets one from its advisory hints: `destructiveHint: true` asks, `readOnlyHint: true` never does (MCP scopes the destructive hint to writes, so read-only wins when a server sends both), and a tool that says neither is not gated. An explicit `requiresConfirmation` outranks the hints. That projection is `askFromAnnotations`, exported; it fills `ask` on the command below, and a hook may rewrite it.

This is what makes `withMCP` safe by default. The MCP spec's default for an omitted `destructiveHint` is `true`, `withMCP` materializes that default rather than dropping it, and so **an MCP tool whose server annotated nothing is confirmed** — no hook required. A server that declares `readOnlyHint: true` opts its tool out.

### `tool:confirm` — the ask as a command

Whether to ask, and the asking, is its own command inside dispatch: `tool:confirm`, `exposure: "internal"`, reachable only from the dispatch body. Its input is everything the ask is made of:

```ts
interface ToolConfirmInput {
  declaration: ToolDeclaration;
  input: unknown; // validated
  toolCallId: string;
  sessionId?: string; // the dispatch's scope; executionId and tickId ride too
  ask: boolean; // projected from the annotations
  declared: boolean; // the tool itself asked, not the hints
  declineOnSteer: boolean; // a steer into the execution denies the pending ask (default true)
  message?: string; // ── what the user sees ──
  preview?: unknown; //   diff, cost, anything the UI renders beside the arguments
  timeoutMs?: number; //  how long the ask waits
}
```

The body is dumb. `ask: false` resolves as approved without asking. `ask: true` sends exactly this elicitation, built from the input it was handed and nothing else:

```ts
elicitation.elicit({
  message: confirm.message,
  schema: TOOL_CONFIRMATION_REPLY_SCHEMA, // { approved, always?, modifiedArguments?, reason? }
  hints: { kind: "tool_confirmation" },
  metadata: { toolUseId, toolName, arguments: confirm.input, preview: confirm.preview },
});
```

While the ask is pending, a message steered into the same execution answers it: `ToolExecutorProtocol.steer({ executionId })`, which the session calls on every steer, denies it with reason `"superseded by a new message"`, so the steer reaches the next tick instead of waiting behind a question nobody will answer. A hook that passes `declineOnSteer: false` to `next` keeps the ask parked.

That is the envelope a host UI renders and an MCP client receives as `elicitation/create`. `message`, `preview` and `timeoutMs` are resolved from `confirmationMessage` / `confirmationPreview` / `confirmationTimeoutMs` **before any hook runs**, so they are ordinary fields on the input by the time you see them. The command answers with a `ToolConfirmationResolution`; its `asked` says whether anyone was.

`createApp({ hooks })` carries `onToolConfirm`, which wraps the command: `(confirm, next, ctx) => resolution`. `ctx` is the interceptor ctx every hook gets — `principal`, `actor`, session and execution ids, `log`, `trace`, `run`. Whatever you pass to `next` is what the body sends. Return a resolution instead and nobody is asked.

Change what the user sees:

```ts
hooks: {
  onToolConfirm: async (confirm, next, ctx) => {
    if (!confirm.ask) return next(confirm);
    const tenant = await tenantName(ctx.principal);
    return next({
      ...confirm,
      message: `${confirm.message} This changes ${tenant}'s live records.`,
      preview: { ...(confirm.preview as object), tenant },
      timeoutMs: 60_000,
    });
  },
},
```

Ask for every write:

```ts
hooks: {
  onToolConfirm: (confirm, next) => {
    if (confirm.declaration.annotations?.readOnlyHint) return next(confirm);
    return next({ ...confirm, ask: true });
  },
},
```

Deny without asking:

```ts
hooks: {
  onToolConfirm: async (confirm, next) => {
    if (await tenantDenies(confirm)) return denied(confirm, "disabled for this account");
    return next(confirm);
  },
},
```

Or as a guard, which runs before any hook and answers with a verdict:

```ts
guards: {
  toolConfirm: async (confirm) => {
    if (await tenantDenies(confirm)) return { kind: "veto", reason: "disabled for this account" };
    return undefined;
  },
},
```

A veto is the same soft error.

There is one confirmation dialog per dispatch and the body sends it. A hook shapes it through the input; it does not send its own. A hook that needs to ask the user something _else_ first — a justification, a second factor — uses the elicitation harness on its own ctx, and that is a separate prompt before the confirmation, not instead of it.

A mode is which hook is registered; every registrar returns `off()`. A session-level hook wraps inside an app-level one by the command cascade. `onBeforeToolConfirm` and `onAfterToolConfirm` exist too, as for every verb.

### Standing grants — an application feature

The framework respects what a tool declares and publishes what a host decided. It does **not** remember the decision: `reply.always` is relayed on the record and nothing more, so the second call is asked about exactly like the first unless your hook says otherwise. Memory is yours, and it takes one hook: read the store before `next`, write it after.

Every dispatch somebody decided about carries a `ToolConfirmationResolution` on `result.confirmation`. The same record is what `next` returns inside `onToolConfirm`:

```ts
createApp(root, {
  hooks: {
    onToolConfirm: async (confirm, next) => {
      if (!confirm.ask || confirm.declared) return next(confirm);
      if (await grants.allowed(confirm.sessionId, confirm.declaration.name)) {
        return next({ ...confirm, ask: false });
      }
      const resolution = await next(confirm);
      if (resolution.outcome === "approved" && resolution.always) {
        await grants.record(resolution.sessionId, resolution.toolName);
      }
      return resolution;
    },
  },
});
```

- `outcome` is `"approved" | "denied" | "timeout" | "aborted"` — an expired ask and a torn-down one are nobody deciding, not denials, and an audit log that cannot tell them apart is lying. The record also carries `toolUseId`, `toolName`, `sessionId`, the `arguments` that were asked about, and `reason` / `modifiedArguments` when the host supplied them.
- `toolName` is the CANONICAL name — the declaration's own, never the alias the call was dispatched by. Key a grants store on it and a later call under any of the tool's names is covered.
- The `timeout` arm rejects rather than resolving, so it has no `DispatchResult` to ride: it arrives as `ToolConfirmationTimeoutError.confirmation` instead.
- Present only when there was a decision — an approval somebody gave, or a denial by the user or by a hook. A dispatch the projection or a hook waved through leaves `result.confirmation` undefined.
- Present only for an approval that will actually run: if the host's `modifiedArguments` fail re-validation, the dispatch rejects and nothing claims an approval.
- Scope is your call. The example keys grants by session; keying by user or workspace, expiring them, or persisting them across processes are the same hook with a different store behind it.

> [!WARNING]
> **Not a security boundary.** `requiresConfirmation`, `guardDispatch`, and `exposure` are policy seams — they shape what the model is offered and when a human approves. A call that clears the gate runs with the host process's full permissions, and inspecting command strings inside a predicate is advisory UX, not containment (pipes, base64, and heredocs defeat textual filtering). The confinement boundary is OS-level and lives in the sandbox provider.

## Abort, timeout

`abort({ toolCallId, reason? })` fires the matching `AbortController`; the dispatch rejects with `ToolAbortedError`. Aborting an unknown id is a safe no-op.

```ts
await tools.abort({ toolCallId: "c_1" }); // in-process
```

It is a **declared command** (`tool:abort`), not a plain method — on the reference implementation and on `defineToolExecutor` executors alike. So an external actor (a session on user-escape, another cluster node) cancels a call by sending `{ type: "tool:abort", payload: { toolCallId } }` to the executor's `tool:{scopeId}` address; the command registry routes it, no hand-rolled inbox switch. The handler fires the controller synchronously and journaling wraps it, so cancellation is never deferred by the phase contract.

Timeout precedence, highest first: `DispatchInput.timeoutMs` → `annotations.timeout` → the construction-time `defaultTimeoutMs`. A trip aborts the call with `ToolTimeoutError`. Confirmation waits have their own ladder: `annotations.confirmationTimeoutMs` → `DispatchInput.confirmationTimeoutMs` → `defaultConfirmationTimeoutMs`.

## Long-running tools — task modes

A handler that returns a `TaskHandle` (from `ctx.tasks!.submit(...)`) resolves one of two ways, from the tool's `annotations.taskSupport` combined with the caller's `DispatchInput.task` (default `"auto"`).

- **Pattern A — await transparently.** The executor awaits `handle.result` and returns its blocks. The model never sees a task id. Aborting the dispatch cancels the in-flight task rather than orphaning it.
- **Pattern B — return a ref.** The executor returns immediately with a `{ type: "task_ref", taskId, status, … }` block. The model then drives the task through the `task_*` tools.

| `task` \ `taskSupport` | `"unsupported"`             | `"supported"` | `"required"`                |
| ---------------------- | --------------------------- | ------------- | --------------------------- |
| `"ref"`                | `ToolTaskModeConflictError` | Pattern B     | Pattern B                   |
| `"inline"`             | Pattern A                   | Pattern A     | `ToolTaskModeConflictError` |
| `"auto"` (host door)   | Pattern A                   | Pattern A     | Pattern A                   |
| `"auto"` (model door)  | Pattern A                   | Pattern A     | Pattern B                   |

Conflicts are rejected **before the handler runs**, so a handler never observes a contradictory combination.

## Layered registration

The same tool name can be registered from several seams at once — one entry per binding slot. `compileForTick` resolves the per-tick model-visible set: filter first, then highest-precedence binding wins per name.

| Rank (low → high) | Binding                         |
| ----------------- | ------------------------------- |
| `runtime`         | ad-hoc / fixture registrations  |
| `gateway`         | process-wide config             |
| `app`             | `createApp({ tools })`          |
| `session`         | `createSession({ tools })`      |
| `execution`       | `SendInput.tools`               |
| `client`          | a browser client's declared set |
| `compiler`        | the rendered tree               |

An `extension` binding takes the rank of the level it was installed at. `PRECEDENCE_RANK`, `precedenceOf`, `bindingKey`, and `sameBindingKey` are exported as data, not buried in a switch.

Filtering happens **before** precedence, so a high-rank registration that fails the filter cannot shadow a lower-rank one that passes.

> [!IMPORTANT]
> `compileForTick` also carries a serialization guarantee: **execution-scoped winners are stably partitioned to the tail**, after every non-execution winner. Tools serialize at the head of the provider prompt, so a per-execution binding would otherwise perturb the prefix. Keeping the stable tree/session tools at the head means a cache breakpoint on that prefix keeps hitting — only the tail is new.

Registration is idempotent per binding slot on identical shape; a _different_ shape in the same slot is `ToolAlreadyRegistered`. Same name, different binding, just adds a sibling.

**Scoped bindings.** `withScope` composes register-each + cleanup around an async body — the cleanup runs on return, throw, or abort:

```ts
import { withScope } from "@agentick/tool-executor";

const out = await withScope(
  toolExecutor,
  { scope: "execution", executionId },
  input.tools ?? [],
  () => loop.runExecution(executionId),
);
```

## Guards, middleware, hooks

Three seams, three jobs:

```ts
import { Effect } from "effect";

// Admission — decide whether the dispatch runs at all. Effect-native: the
// verdict is decided in-fiber, before the body.
const off = tools.guardDispatch((input) =>
  Effect.succeed(
    input.name === "rm_rf"
      ? { kind: "veto" as const, reason: "blocked" }
      : { kind: "proceed" as const },
  ),
);

// Wrapping — see input and result, add timing/retry/logging.
tools.fx.use((input, next) => next(input));
```

`guardDispatch` returns a verdict: `proceed` (or void), `veto` (terminal `vetoed`), `replace` (short-circuit with a supplied result), `defer`. Multiple guards compose by compose-order — outermost decides first. It is the tool-typed name for the universal guard seam; it decides **op admission**, distinct from the loop-continuation `gate`.

Because `dispatch` is a declared command, it also mints typed lifecycle hooks registered at any scope that folds down to it (`createApp({ hooks })`, `createSession({ hooks })`):

| Hook                   | Fires         | Receives / returns                                                                       |
| ---------------------- | ------------- | ---------------------------------------------------------------------------------------- |
| `onBeforeToolDispatch` | pre-dispatch  | `DispatchInput` — transform the call, or throw to veto it                                |
| `onAfterToolDispatch`  | post-dispatch | the full `DispatchResult` — so an after-hook cannot silently strip `isError` or metadata |

### The Effect edge

`.fx` is the composable twin of the Promise surface — reach for it when you want a tool call inside one fiber tree rather than at a `runPromise` root.

```ts
import { Effect } from "effect";

const program = Effect.gen(function* () {
  yield* tools.fx.replaceCompilerTools({ mountId, registrations });
  const decls = yield* tools.fx.compileForTick({ exposure: "model" });
  const res = yield* tools.fx.dispatch(dispatchInput);
  return { decls, res };
});
```

The twin preserves the door → origin mapping, and typed failures (a bad compiler-slice binding, for instance) land catchable on the error channel rather than crashing the fiber. `dispatch()` / `compileForTick()` / `replaceCompilerTools()` are the derived facades.

## Client-handled tools

A declaration with **no `handlerRef`** is client-handled: there is no server handler, and the executor either relays the call to a client or resolves it with a computed default. Input is still validated and the confirmation gate still runs. (A `handlerRef` that is present but unresolvable stays a hard `ToolHandlerMissing` — that is a bug, not a client tool.)

```ts
// Server side: a handler-less createTool IS the client-tool declaration.
const openFile = createTool({
  name: "open_file",
  description: "Open a file in the user's editor",
  inputSchema: z.object({ path: z.string() }),
  annotations: { requiresResponse: true, responseTimeoutMs: 30_000 },
  defaultResult: (i) => [{ type: "text", text: `could not open ${i.path}` }],
});
```

| `annotations.requiresResponse` | Behaviour                                                                                                                                                |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `true`                         | The dispatch **suspends**, relays the call, and resumes with the client's result (`executedBy: "client"`). It waits for as long as it takes — see below. |
| falsy (default)                | Resolves **immediately** with `defaultResult` (or a canned success block) and emits a one-way notification so the client still runs/renders the tool.    |

`defaultResult` is a seam like the confirmation ones: static blocks or a per-call function on the validated input + ctx, evaluated at the resolve site — so a client tool can compute a call-specific fallback. Either way the result re-enters the loop through the unchanged `DispatchResult → tool_result` path.

**There is no default timeout on a relayed call.** An unanswered call holds the execution open indefinitely, and the session reports `input_required` for as long as it does — the same status an outstanding elicitation produces, on the same `session:channel:status` frame, because both are the same fact: the turn is suspended on a human. A thread list watching that channel can say which conversation is waiting without holding a handle to it.

That is the honest default. A model call that ends in "the browser never answered" is not a result worth inventing, and a timeout picked by the framework would be wrong for a dialog the user left open on another screen. When a tool _does_ have a sensible expiry, say so on the declaration — `responseTimeoutMs` arms the clock and `defaultResult` supplies the answer it resolves with; without `defaultResult` the trip fails the call with `ToolCallTimeoutError`.

`executedBy` on this path is a hardcoded `"client"` — it never reads `annotations.executedBy`, which is absent from the wire annotation subset and stripped at the fold. A client cannot spoof provider or MCP provenance even with a raw payload.

### The browser side — `@agentick/tool-executor/client`

Importing the subpath self-assembles two handles on the session. `clientToolCalls` is the inbound call feed; `tools` is the registry projection. Different slot, different concern.

#### First: does it need to be a client tool at all?

A **render** tool is not a client tool, even though the drawing happens in a browser. Nothing is relayed and no handler runs there — the model emits `render_table({ rows })`, a server handler acks it immediately, and the call lands in the **timeline**, where every client displaying that conversation draws a component from its arguments.

That is strictly better for anything whose output belongs to the conversation:

|                  | Render tool — content      | Client tool — a call            |
| ---------------- | -------------------------- | ------------------------------- |
| What crosses     | content, into the timeline | a call, over a channel          |
| Who acts         | every viewer, whenever     | one client, once                |
| Durability       | replays forever            | happens or does not             |
| Client attached? | not required               | required, or the call times out |

Make `render_table` a client tool and it is addressed to one tab, so only that tab draws it; every other viewer sees nothing, and so does anyone who opens the thread next week.

> **The rule:** if the effect should persist and be visible to whoever reads the thread later, it is **content**. If it acts on a live browser at a moment in time — reading a selection, navigating, measuring the DOM — it is a **client tool**.

Reaching for a client tool where content would do is a silent mistake: everything works in the one tab you tested, and the addressing, timeouts and reconnect behaviour below all become your problem for a case that never had them.

#### Who declares, who handles

A tool has two halves — the declaration the model reads, and the handler that runs. Either half can live on either side, and the three verbs on `clientToolCalls` are the three combinations worth having:

| You want                                        | Call                | Declared by | Handled by |
| ----------------------------------------------- | ------------------- | ----------- | ---------- |
| The browser owns the tool outright              | `use(tools)`        | client      | client     |
| The tool belongs with your server tools         | `route(handlers)`   | server      | client     |
| The model to emit structured data, nothing more | `set(declarations)` | client      | nobody     |

`use` is the one to reach for. It takes whole tool objects, so the declaration sent to the server is projected from the same object that carries the handler and the two cannot drift apart.

`route` is for a tool the server declares — the model sees it whether or not a browser is attached, and the client supplies only the missing half.

`set` declares without handling, and that is not a mistake to be corrected. A tool named `render_chart` whose entire purpose is to make the model emit `{ series, axis }` needs no handler at all: the call lands in the timeline and your components draw from its arguments. Pair it with `requiresResponse: false`, or the turn blocks waiting for an answer nobody is going to send.

#### Authoring one

A client tool is one object: what the model is told, and what runs when it calls it.

```ts
import { createTool } from "agentick/client";

const readSelection = createTool({
  name: "read_selection",
  description: "What the user currently has highlighted on the page",
  inputSchema: z.object({ includeHtml: z.boolean().optional() }),
  handler: async ({ includeHtml }) => {
    const sel = window.getSelection();
    return includeHtml ? (sel?.anchorNode?.parentElement?.outerHTML ?? "") : String(sel ?? "");
  },
});

const calls = client.session(sessionId).clientToolCalls;

await calls.use([readSelection, navigateTo]);
```

That is the whole setup. `use` sends the declarations — each projected from the tool object, with the handler stripped — and starts answering calls with them.

**What the handler returns is what the model reads.** `createTool` asks the server to wait for it (`requiresResponse` defaults on), because the handler is typed to return a result and cannot return nothing. Opt out with `requiresResponse: false` and the relay becomes one-way: the handler still runs, its value is discarded, and the model is told the call succeeded before the handler has finished. That is right for a toast and wrong for anything the model needs to read.

**You do not need to tear anything down.** Closing the session closes its tool feed, which stops routing and aborts every handler's `signal`. `use` does return a stop function, but it is for swapping one tool set for another mid-session:

```ts
const stop = await calls.use(editorTools);
stop();
await calls.use(reviewTools);
```

Tools the model is about to run can be gated on the user's approval — see [Confirmation](#confirmation):

```ts
calls.confirm((req) => !req.toolName?.startsWith("delete_"));
```

#### When the SERVER declares it

`use` is for a tool the client owns — it declares _and_ handles. A tool the **server** declares is not the client's to re-declare, so the client supplies only the handler:

```ts
// server — no handler is what makes it client-executed
import { createTool } from "agentick";

createTool({
  name: "read_dom",
  description: "…",
  inputSchema,
  annotations: { requiresResponse: true },
});

// client
session.clientToolCalls.route({ read_dom: (input, ctx) => readDom(input) });
```

Both sides call `createTool`; the import decides which side you are on. From `agentick` it declares a server tool; from `agentick/client` it builds a tool the browser runs.

The model sees the tool whether or not a client is attached, and the declaration lives with the rest of your server-side tools. `route` handlers get the same `ctx` a `createTool` handler does.

**Say `requiresResponse` here, and mean it.** The client-side factory can default it on — its tool has a handler, typed to return a result, so an answer exists by construction. A handler-less server declaration has nothing to infer from and two plausible readings: a tool a client executes (wants the answer) or a rendering instruction the timeline carries (wants an instant ack and no client at all). Asking for a response the second way blocks the turn on a reply nobody sends, until it times out.

Why one object and not two: the older `set` + `route` pair joins the declaration and the handler by a bare string, and gets no help if they disagree. A declaration with no handler suspends every call until it times out; a handler with no declaration is never invoked. Both are still there for a caller whose declarations come from somewhere else — `use` simply makes the mismatch unconstructable.

```ts
await calls.set([openFileDecl, getWeatherDecl]); // upsert by name
calls.route({ open_file: (input) => read(input.path) });
```

#### When the user has several tabs open

Every attached client receives every tool call — the channel is a broadcast and stays one. What differs is what each client does with it, and the framework decides that for you.

A call is **addressed to the client that asked for the turn**. That is not a guess: the request came in on a connection, that connection started the execution, and the tool call is part of it. Only that client runs the handler; the others stay silent and send nothing.

A call with no asking client — a cron trigger, a spawned child, an in-process `send` — is addressed to nobody in particular, and every attached client runs it.

There is no predicate to write and no rule to get wrong. `ctx.target` is there if a handler wants to know who it was for.

A few tools want the opposite — a toast, a cache invalidation, a grid refresh should reach every open tab. Those say so once, in the declaration, and the server stamps no target:

```ts
createTool({
  name: "show_toast",
  description: "Tell the user something happened",
  inputSchema: z.object({ text: z.string() }),
  annotations: { broadcast: true, requiresResponse: false },
  handler: async ({ text }) => (toast(text), "shown"),
});
```

Pair it with `requiresResponse: false`. With several clients answering there is no single authoritative reply — the first to arrive wins and the rest are dropped, which is fine for a toast and misleading for anything you actually read.

> [!NOTE]
> Addressing keys on the **client**, not the connection. A tab claims an id once and re-presents it on every reconnect; the server binds it and hands back a **new** `connectionId` each time. So a call outstanding across a dropped socket is still that tab's when it comes back — it appears in `list()` for it to answer. It is not re-dispatched: the handler may already have run before the socket dropped, and nothing on the client can tell.

A page reload is a genuinely new client and gets a new id, which is right — new DOM, new state, nothing outstanding to inherit.

**What this does not do:** there is no way to aim a tool at a _different_ client than the one that asked. If you have the same conversation open on a laptop and a phone, a call goes to whichever device asked. If that device disconnects mid-turn, the call stays outstanding and the session stays `input_required` — that tab can still answer it when it reconnects, and nothing else will unless the tool set an expiry.

#### What a handler receives

The second argument carries only what the framework alone knows:

| On `ctx`                   |                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `toolCallId`, `name`       | Which call this is.                                                                                                       |
| `sessionId`                | Which conversation asked. Handlers stay bound for every session the client has open, so this is rarely the one on screen. |
| `target`                   | The connection it was addressed to, if any.                                                                               |
| `signal`                   | Aborted when the tools are torn down — honour it in a long `fetch`.                                                       |
| `log`, `trace`, `metrics`  | The same three facets the server handler gets. Always safe to call; no-ops until you wire a telemetry adapter.            |
| `clientId`, `connectionId` | This client and its current connection. Read `connectionId` when you need it — a reconnect mints a new one.               |

Nothing app-shaped: no router, no store, no injector. A browser handler is written inside your app and already closes over all of it, and a ctx that carries app services stops being a framework contract.

What a closure cannot reach is what is true at the moment the call _arrives_ — the tools were bound when the thread opened, and the user has moved since. `use(tools, { ctx })` runs a contributor per dispatch and merges its result onto the handler's ctx; augment `ToolCtxExtensions` so the slots you add are typed at every handler signature:

```ts
declare module "@agentick/tool-executor/client" {
  interface ToolCtxExtensions {
    foreground: boolean;
  }
}

await session.clientToolCalls.use(tools, {
  ctx: (call) => ({ foreground: call.sessionId === store.threadInView() }),
});
```

Framework fields are applied over the contributor's result, so a returned `name` or `sessionId` cannot rewrite the call. A `navigate_to` for a background thread can then toast-with-consent instead of yanking the user out of what they are reading — an app policy, decided in the app, off a fact only the app has.

A UI that draws its **own** confirmation dialog reads the request off `session.elicitations` with `toolConfirmation(elic)` instead of handing the decision to `confirm(policy)`. It is the same reader `confirm` uses, so a dialog gets every field the gate stamped — including the `confirmationPreview` — and `undefined` narrows away everything that is not a confirmation:

```ts
import { toolConfirmation } from "@agentick/tool-executor/client";

for (const elic of session.elicitations.list()) {
  const req = toolConfirmation(elic);
  if (!req) continue; // an MCP ask, a sandbox permission — not ours
  const ok = await showDialog(req.toolName, req.arguments, req.message, req.preview);
  await (ok ? elic.accept({ approved: true }) : elic.decline());
}
```

Do not run this **and** `confirm(policy)` — both answer the same correlation id.

`route` answers a throwing handler with an error result — a suspended call is never left hanging. Fire-and-forget relays carry no correlation id, so they never enter `list()`, but `route` still dispatches their handler.

The pending set is snapshot-first: the executor publishes every outstanding `requiresResponse` call as the channel's opening frame, so a client that connects **mid-call** finds it in `list()` and can answer it, instead of the call hanging with nobody left holding it.

```ts
calls.list(); // pending calls, each with a bound .respond(result)
calls.get(correlationId);
await calls.respond(correlationId, "done"); // by-id; rejects unknown/answered ids
calls.subscribe(() => rerender()); // zero-arg store contract
```

`respondToToolCall(client, sessionId, correlationId, result)` is the free by-id escape hatch for code holding a bare correlation id outside the pending set.

The registry projection is RPC-backed — there is no tools delta channel, so `list()`/`get()` read a snapshot seeded by an eager poll:

```ts
const tools = client.session(sessionId).tools;
tools.subscribe(() => renderPalette(tools.list())); // fires when the seed lands
tools.list(); // ToolInfo[] — empty for one round-trip, then filled
await tools.refresh({ exposure: "model" }); // re-poll on demand
await tools.dispatch("read_file", { path: "notes.md" }); // host door, over the wire
```

The snapshot fills itself: the handle polls once on construction and fires `subscribe` when the answer lands, so the right shape is to bind both — render what `list()` has, re-render on change — and there is nothing to await and no boot-time `refresh()` to issue. `refresh()` is for invalidating a snapshot you already have. A first poll that fails leaves the snapshot empty rather than half-filled; the next mutation's re-fetch or an explicit `refresh()` recovers it. Only the FIRST page of the wire read seeds the snapshot; a catalog past one page is walked by calling `session/list_tools` with a cursor directly.

The wire methods behind all of this:

| Wire method                    | Params                                 | Effect                                                                                                               |
| ------------------------------ | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `session/list_tools`           | `{ sessionId, exposure?, cursor? }`    | One page of the registry projection: `{ tools, nextCursor? }`. `nextCursor` absent ⇒ last page.                      |
| `session/set_client_tools`     | `{ sessionId, declarations }`          | Upserts each declaration into the `{ scope: "client", sessionId }` slice by name — latest wins. Returns `{ count }`. |
| `session/respond_to_tool_call` | `{ sessionId, correlationId, result }` | Resumes the suspended dispatch. Idempotent — an unknown or answered id is a silent no-op.                            |

`session.tools.list(query)` in-process is unpaginated — a bounded snapshot. Pagination is a wire concern, so the cursor exists only on the wire read.

The client slice is its own binding, held distinct from `{ scope: "session" }`, so replacing it never clobbers app-declared tools, and session close reaps it.

Declaring is an **upsert by name**, not a whole-slice replace. Several clients share one session's slice, so a declaration that omits a tool is not a claim that the tool is gone — it is a claim about what _this_ client can do. Replacing the slice wholesale meant the second client to declare silently deleted the first one's tools: the model stopped seeing them, and the client that lost them had asked for nothing.

Two consequences worth knowing:

- **The empty set is a no-op.** A client with nothing to offer says nothing about what its peers offer.
- **A departed client's tools linger** until the session closes and the slice is reaped. A call to one answers with its `defaultResult` when it times out — the same thing a call to any absent client already does.

Re-declaring the same name replaces it within the client slice, so a reconnect that re-declares is free and never collides. An app tool of the same name sits in a different binding slot and is never touched.

## Presentation and model narration

"What is this call doing?" has two axes — **identity** and **activity** — from up to four sources. The executor surfaces them as four distinct fields on `DispatchResult.presentation` and collapses none of them; a client composes identity from `title ?? name` and activity from `narration ?? summary`, or shows them separately.

| Field       | Source                                          | Axis                        |
| ----------- | ----------------------------------------------- | --------------------------- |
| `name`      | the raw tool id — always set                    | identity (fallback)         |
| `title`     | `annotations.title` (`"Write file"`)            | identity                    |
| `summary`   | `annotations.displaySummary`, resolved per call | activity, the author's take |
| `narration` | the model's own `_summary`                      | activity, the model's take  |

`displaySummary` is a seam like the confirmation ones — a static string or a per-call function on the validated input + ctx.

`_summary` is a **reserved** field the model projector injects — as **required** — into every model-facing tool schema, letting the model say in one sentence what a call is doing: the sentence that lights a spinner. Required in the wire schema is what makes the model actually fill it in; it cannot fail a dispatch, because the executor strips the field before validating against the tool's own schema, which never mentions it. The executor **strips it from the raw input before validation** (shallow copy; the caller's object is never mutated), so it never reaches the author's schema, the handler, or the persisted `tool_result`. Stripping is model-door only. A tool whose own schema declares `_summary` opts out implicitly; `narrate: false` opts out explicitly.

Injecting `_summary` and having the model emit a sentence per call costs input **and** output tokens on every tool-using tick, so it is off by default. Opt in:

```ts
const app = await createApp(root, { model, narrate: true }); // app-wide
await app.createSession({ narrate: true }); // per session
createTool({ name, description, narrate: true }); // one tool, while the app is silent
```

`narrate: false` on a tool opts it out of an app that narrates; `narrate: false` on the app wins over every tool.

## Custom executors

`defineToolExecutor` satisfies the protocol from a callback bundle, for a remote tool service or alternate registry storage.

```ts
import { defineToolExecutor } from "@agentick/tool-executor";

const toolExecutor = defineToolExecutor({
  async dispatch(input) {
    const out = await remoteToolService.run(input.name, input.input);
    return {
      toolCallId: input.toolCallId,
      name: input.name,
      content: [{ type: "text", text: out.text }],
      // isError: true for a soft/domain error; throw for a hard failure.
    };
  },
});

const app = await createApp(Agent, { model, compiler, toolExecutor });
```

> [!NOTE]
> The factory goes in the `toolExecutor` slot — that slot configures the **executor**. `createApp({ tools })` is the layered tool **declaration** list, a different thing.

`dispatch` is required. `list` / `register` / `unregister` / `abort` / `compileForTick` / `replaceCompilerTools` / `removeBoundTools` are optional and fall through to a bundled `InMemoryToolRegistry`. The substrate phase contract, the `tool:dispatch` / `tool:abort` command declarations, and door → origin provenance apply identically. The validation pipeline and confirmation gate are **not** replicated — subclass `ToolExecutorHarness` if you need those.

## Testing

```ts
import { createTestHarness, fakeRegistration } from "@agentick/tool-executor/testing";

const { harness, bus, journal, elicitation, tasks } = await createTestHarness({
  tools: [fakeRegistration({ declaration, handlerRef: "h.echo" })],
  handlers: [{ handlerRef: "h.echo", handler: (i) => JSON.stringify(i) }],
  ctxProviders: { sandbox: () => stubSandbox }, // exercise an optional ctx slot
});
```

`createTestHarness` wires an in-memory substrate plus a real elicitation and tasks harness instance on the **same** substrate — so a bus subscription sees envelopes from all three and a test can answer its own confirmation prompts. Everything is `ready` when it resolves. `fakeRegistration` fills the registration defaults (`binding` defaults to `{ scope: "runtime" }`).

The reference implementation is additionally driven through the shared `runToolExecutorConformance` suite.

## API

### `@agentick/tool-executor`

| Export                                                               | Purpose                                                                   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `ToolExecutorHarness`                                                | The reference implementation, for direct construction                     |
| `defineToolExecutor`                                                 | Callback-style factory — bring a `dispatch` callback                      |
| `InMemoryToolRegistry`                                               | Multi-binding registry with per-tick precedence resolution                |
| `InMemoryHandlerResolver`                                            | `handlerRef → { handler, validator }` lookup table                        |
| `createToolsHandle` / `toToolInfo`                                   | The `session.tools` factory and its wire-safe projection                  |
| `withScope`                                                          | Bind declarations for the duration of an async body; cleanup in `finally` |
| `permissiveValidator` / `fromStandardSchema`                         | Accept-anything, and a Standard Schema v1 adapter (Zod, Valibot, …)       |
| `viaToOrigin`                                                        | The door → operation-origin mapping, as data                              |
| `TOOL_CALL_CHANNEL` / `..._FQN` / `..._REQUEST_SCHEMA`               | The client-tool wire contract                                             |
| `PRECEDENCE_RANK` / `precedenceOf` / `bindingKey` / `sameBindingKey` | The precedence ladder, as data (from `./registry.js`)                     |

Types: `ToolExecutorHarnessOptions`, `HandlerResolver`, `HandlerEntry`, `HandlerChannelSeed`, `ToolHandler`, `ToolHandlerCtx`, `Validator`, `ValidatorResult`, `PendingToolCall`, `ToolCallRequestPayload`, `ToolCallResponse`, `ToolCallSnapshotFrame`. The handler and validator types live in [@agentick/spec](../spec) so the authoring layer consumes them without depending on this runtime package; they are re-exported here.

### Construction options

| Option                                              | Purpose                                                    |
| --------------------------------------------------- | ---------------------------------------------------------- |
| `handlerResolver` (required)                        | Resolves `handlerRef` to a handler + validator             |
| `elicitation` (required)                            | Backs the confirmation gate and `ctx.elicit`               |
| `tasks` / `resources`                               | Surface `ctx.tasks` / `ctx.resource`                       |
| `initialTools`                                      | Registered synchronously, before the inbox accepts traffic |
| `defaultTimeoutMs` / `defaultConfirmationTimeoutMs` | Fallback wait bounds                                       |
| `ctxProviders`                                      | `ctx.<slot>` resolvers, called per dispatch                |
| `channelPublisher`                                  | Routes `ctx.emit(seed)` to the session channel bus         |
| `telemetryProvider` / `defaultMetricLabels`         | Light `ctx.trace` / `ctx.metrics`                          |
| `inheritedInterceptors` / `interceptorParent`       | Fold ancestor guards, middleware, and hooks onto dispatch  |

### Typed errors

`ToolNotFoundError` · `ToolPermissionError` · `ToolHandlerMissing` · `ToolValidationError` · `ToolHandlerError` · `ToolAbortedError` · `ToolTimeoutError` · `ToolConfirmationTimeoutError` · `ToolCallTimeoutError` · `ToolTaskModeConflictError` · `ToolAlreadyRegistered`. All from [@agentick/spec](../spec); all hard failures reject the dispatch.

### `@agentick/tool-executor/client`

| Export                     | Purpose                                                                     |
| -------------------------- | --------------------------------------------------------------------------- |
| `session.clientToolCalls`  | Registered on import: pending-call feed + `set`/`route`/`confirm`/`respond` |
| `session.tools`            | Registered on import: registry projection + `dispatch`/`refresh`            |
| `clientToolCallsHandle`    | The headless factory behind the feed                                        |
| `toolsHandle`              | The headless factory behind the registry projection                         |
| `toolConfirmation`         | Reads an elicitation as a `ConfirmRequest`; `undefined` if it isn't one     |
| `respondToToolCall`        | By-id reply escape hatch                                                    |
| `TOOL_CALL_CHANNEL`/`_FQN` | The channel names, for a consumer subscribing itself                        |

Types: `ClientToolCall`, `ClientToolCallHandle`, `ClientToolCallsHandle`, `ClientToolHandler`, `RouteClientToolsOptions`, `ToolsClientHandle`, `ConfirmPolicy`, `ConfirmRequest`, `PendingToolCall`, `ToolCallRequestPayload`, `ToolCallResponse`, `ToolCallSnapshotFrame`. The channel names and wire shapes are re-exported here so a browser bundle never has to reach for the root barrel — which would drag the executor runtime in with them.

### `@agentick/tool-executor/testing`

`createTestHarness` (the bundle above) and `fakeRegistration` — see [Testing](#testing).

## Patterns

**Authoring.** [@agentick/tool](../tool) owns the core `createTool`, `mountTool` and the tool catalog; [@agentick/compiler-react](../compiler-react) wraps them as its React `createTool` / `<Tool>`, whose per-mount `use()` reaches the handler as `use`. The executor itself passes `use: {}`.

**Shapes.** [@agentick/spec](../spec) owns `ToolDeclaration`, `ToolAnnotations`, `DispatchInput`/`DispatchResult`, the result currency and its `normalizeToolResult`, `ToolsHandle`, and the client-tool wire types including `toClientToolRegistration`.

**Long-running work.** [@agentick/tasks](../tasks) owns `TaskHandle` and the `task_*` model tools that drive Pattern B refs.

**Confirmation transport.** [@agentick/elicitation](../elicitation) owns the gate's request/response channel and the `ctx.elicit` sugar.

**Wire.** [@agentick/gateway](../gateway) serves `session/set_client_tools`, `session/respond_to_tool_call`, `session/list_tools`, and `session/dispatch`.

## Roadmap & known gaps

- **Callback-executor inbox surface.** `tool:abort` and `tool:dispatch` auto-route on a `defineToolExecutor` executor via the command registry. Any _other_ inbox message type still lands on `HandlerError` — declare it as a command to wire it.
- **`taskSupport: "supported"` negotiation.** The `"supported"` branch resolves conservatively (Pattern A outside the model-required path). Per-call capability negotiation isn't built.
- **Custom-registry parity.** `defineToolExecutor` replicates storage callbacks but not the validation pipeline or confirmation gate; those need a subclass.
- **No way to withdraw one client tool.** Declaring is an upsert, so a tool stays until the session closes. Nothing needed it yet; a removal verb is a small addition when something does.
- **No way to target a client other than the one that asked.** A tool call goes to the client whose request started the turn. If two devices share a session and the asking one disconnects mid-turn, the call stays outstanding (the session reads `input_required`) until that client comes back and answers it, or the tool's own `responseTimeoutMs` expires.
- **Snapshot fold granularity.** The opening `tool_call` snapshot frame carries no top-level `toolCallId`/`name`, so a hand-rolled per-call fold that keys on those skips it; the bundled client handle consumes it correctly.

## Verified by

- `src/__tests__/conformance.spec.ts` — drives the shared `runToolExecutorConformance` suite.
- `src/__tests__/harness.spec.ts` — dispatch happy path with validated input and empty `use`, idempotency (a repeat `toolCallId` replays the terminal, the tool runs once), the error paths (`ToolNotFoundError`, wrong door, missing handler, validation, handler throw), abort by call, by caller signal, by timeout, by inbox `tool:abort`, unknown-id no-op, registry surface + exposure filter, `setState`/`getState`, door → origin stamping on the journaled envelope, inbox dispatch-by-name, `replaceCompilerTools` atomicity, and `compileForTick` precedence.
- `src/__tests__/tool-result-currency.spec.ts` — string / array / envelope currency, `isError` (soft, resolves) vs throw (hard, rejects), `structuredContent` × `outputSchema` validation, and that a smuggled `executedBy`/`durationMs` is ignored top-level and inside `metadata`.
- `src/__tests__/registry.spec.ts` + `layered-tools.spec.ts` — multi-binding storage, idempotency and shape-conflict, every precedence rung, filter-before-precedence, `replaceCompilerSlice`, `removeWhere`, and the execution-tail serialization guarantee.
- `src/__tests__/tools-handle.spec.ts` — `session.tools`: `ToolInfo` projection, exposure filter, name-then-alias `get`/`has`, canonical-name dispatch binding, and the two subscription shapes.
- `src/__tests__/confirm.spec.ts` (the command: resolves unasked, asks, journals under the dispatch op; a hook forces, retires, remembers, denies; a guard vetoes first; the projection) + `src/__tests__/confirmation-resolution.spec.ts` + `@agentick/app`'s `confirmation-grant-policy.spec.tsx` — the record stamped on `result.confirmation` for an approval (canonically named, carrying the pre-edit `arguments` beside the host's `modifiedArguments`), a denial with its reason, and a caller-abort told apart from a denial by `outcome`; the timeout arm rejecting and carrying the same record on the error; a dispatch nobody was asked about leaving `result.confirmation` undefined; an alias dispatch asked about and reported under the declaration's own name; `always: true` relayed but NOT remembered, so the next call is asked about again; an approval whose `modifiedArguments` fail validation rejecting with nothing claiming approval and the handler never running; the hint-derived default verdict in all five of its arms (destructive asks, read-only never does, read-only beating destructive, an unhinted tool ungated, an explicit `requiresConfirmation: false` beating a destructive hint, and a hook forcing an ask on a read-only tool); and — through `createApp` — the whole standing-grant pattern as an adopter writes it: one `onToolConfirm` hook reading a store before `next` and recording `result.confirmation` after, asked once and never again, with the same app minus the hook re-asking until it times out.
- `src/__tests__/confirmation.spec.ts` + `confirmation-seams.spec.ts` — approve / deny / declined / `always` / `modifiedArguments` / abort / timeout, the wire envelope's `hints.kind` and metadata, `confirmationMessage` (string, sync and async function, default-prompt regression), `confirmationPreview` merging under `metadata.preview`, callable `defaultResult`, and dispatch by alias.
- `src/__tests__/client-tools.spec.ts` + `pending-snapshot.spec.ts` — async `requiresConfirmation` predicates, `requiresResponse` suspend/relay/resume, fire-and-forget notify, timeout fallback and `ToolCallTimeoutError`, bare-string relay normalization, the unspoofable `executedBy: "client"`, unknown-correlation no-op, the present-but-unresolvable `handlerRef` regression guard, gating before relay, and the mid-call snapshot frame.
- `src/__tests__/readme-client-tools.spec.ts` — the `readSelection` / `navigateTo` examples on this page, compiled and run against the public `/client` entry with a real zod schema: the handler's input inferred off the schema with no cast, the schema projected to the JSON Schema the wire carries, and neither example carrying a routing rule of its own.
- `@agentick/transport-in-process`'s `client-tools-e2e.spec.ts` — declaring over a real gateway: an upsert leaving an earlier client's tools standing ([A,B] then [B,C] ⇒ {A,B,C}), a re-declared name replacing in place with no collision, the empty set changing nothing, and an app tool of the same name surviving in its own binding slot. Plus two clients declaring in turn with neither erased. And the several-threads-open shape: one handle per session id (so the fold is a singleton, and `close()` releases it), a call raised by the thread that is NOT in view dispatched with its own `sessionId`, and the session reporting `input_required` for exactly as long as that call is outstanding — `idle → running → input_required → running → idle` on the status channel.
- `@agentick/client-core`'s `handshake-retry.spec.ts` — the identity round trip: a reconnect re-presenting the SAME claimed client id and being handed a NEW connection id, and the client reporting the id the server BOUND rather than the one it claimed.
- `src/__tests__/client-tools.spec.ts` — a `createTool` declared with NO handler surviving `toRegistration` with its `handlerRef` still absent, relaying to the tool-call channel rather than failing `ToolHandlerMissing`, doing so as a correlated request (not the one-way notify that answers before any client has run), and the client's reply reaching the model as `executedBy: "client"`.
- `src/__tests__/create-tool.spec.ts` — the declaration projected off a `createTool` (the handler never reaching the wire), alias resolution, the ctx a handler receives, a handler throw answered rather than hung, and the addressing rule: a call for this client runs, one for another client is SILENT, an unaddressed one runs everywhere, four clients with one addressed produce exactly one answer and three silences, and `self` read at dispatch so a server-rebound id is never stale. Plus the two answers kept apart — an addressed-elsewhere call sends nothing and does not reach `notFound`, while an undeclared tool is answered because nobody has it.
- `src/__tests__/client-tool-router.spec.ts` + `client-tool-confirm.spec.ts` + `client-tool-calls.conformance.spec.ts` + `src/client/__tests__/tools-handle.spec.ts` + `session-tools.spec.ts` — the router (correlated relay → respond, unknown → error, throw → error, custom `onUnknown`, fire-and-forget → no respond), confirm policies, `toolConfirmation` narrowing (non-confirmation → `undefined`, `preview` surviving the mapping, absent fields omitted), a broadcast-annotated tool relayed with NO target while a sibling call from the same execution keeps one, `route` ignoring a call addressed elsewhere and running one addressed to it, `list()` omitting another client's calls so its `.respond` cannot steal them, a call outstanding across a reconnect listed rather than re-dispatched and answerable by hand, `use` publishing the projected declarations then answering with the same object's handler (with a declined call proven unanswered by ordering it before an accepted one), closing the handle stopping routing and aborting the handlers' signal so the returned stop is genuinely optional, `stop()` freeing the handle for a second `use`, the client handle contract, and the registry projection (eager poll, the seed notifying subscribers so no boot-time `refresh()` is needed and settling empty on a failed poll, `refresh({ exposure })`, `dispatch` wire shape, zero-arg `subscribe`, no slot collision).
- `src/__tests__/dispatch-task-mode-matrix.spec.ts` + `task-handle.spec.ts` — every cell of the task-mode matrix, `ctx.tasks` wiring, Pattern B continuing after the ref returns, and abort propagation into the in-flight task.
- `src/__tests__/ctx-extensions.spec.ts` + `ctx-run.spec.ts` + `ctx-trunk-derivation.spec.ts` + `signals.spec.ts` + `signal-fire-and-forget.spec.ts` — opaque extension slots (freshness, absence, universal-field collision safety); `ctx.run` minting a journaled op parented under the dispatch, hook-observable and guard-vetoable, plus `ctx.runner` as a run-only view; the dispatch ctx carrying the crossing's real work-path ids; and `ctx.log` / `ctx.progress` emit shape, scope, and survival of a dying bus — including `ctx.progress.begin()` reporting on the dispatch's own tool call id, every determinate frame carrying `total`, and an indeterminate one never carrying it.
- `src/__tests__/middleware-and-hooks.spec.ts` + `command-hooks-augmentation.spec.ts` + `fx-dispatch.spec.ts` — middleware wrapping and compose order, `guardDispatch` verdicts, unsubscribe, the typed hook names agreeing with the runtime derivation, and the `.fx` twins (composable Effects, Promise facades, door → origin preservation, single-fiber nesting, catchable binding mismatch).
- `src/__tests__/define-tool-executor.spec.ts` + `with-scope.spec.ts` + `validator.spec.ts` + `handler-resolver.spec.ts` — the callback factory (marker, default and custom registry callbacks, inbox `tool:abort`, dispatch-as-command parity, bus envelopes), scoped binding cleanup on return and throw, the validators, and the resolver.
