# Spec: the tool value and per-mount tool binding

Status: draft for Ryan, 2026-09-28. Covers B-01, A-19, D-01, F-09, N-18; extensions S4–S6; authoring L1, L7, L21.

## 0. What the code does today

Findings from reading the code. Line numbers are at `db029c01c`.

1. **The deps cell is module-scoped.** `compiler-react/src/react/create-tool.tsx:127` creates one `{ current }` cell per `createTool` call. Every render in every session writes it (`:150`); every dispatch reads it (`:143`). This is B-01.
2. **The handler ref is shared too, and so is the resolver.** The component registers `base.handlerRef`, which is minted once per definition (`tool/src/create-tool.ts:338`) (`create-tool.tsx:160`). The bridge it registers on is app-wide: `app/src/harness.ts:1623-1635` wraps one `InMemoryHandlerResolver`, and `:3217` hands that same bridge to every session. `InMemoryHandlerResolver.unregister` deletes by ref (`tool-executor/src/handler-resolver.ts:38`). So when session A unmounts (session close runs React unmount, `compiler-react/src/harness/compiler-harness.ts:419`), it deletes the entry that session B is still dispatching through, and B's next call fails with `ToolHandlerMissing`. I found this by reading the code, not by running it; the two-session test below covers it. Fixing only the deps cell, as L1 suggests, leaves this bug in place. L1 also calls the bridge "already per session", and it isn't.
3. **This is a production bug, not just a test artifact.** `knobs/src/react/knobs.tsx:267-298`: `knob_set` captures the per-session knobs bridge through `use()`. With two live sessions, the model in session A sets knobs on whichever session rendered last.
4. **The executor already has two deps channels, and nothing fills either one.** `ToolRegistration.useDeps` (`spec/src/protocol/tool-executor.ts:447-450`) and `DispatchContext.use` (`:120-125`) are merged at `tool-executor/src/harness.ts:1456-1459`. Only tests populate them. Carrying deps on the registration isn't an option: `replaceCompilerTools` is a journaled operation, and live handles (sandbox harnesses, bridges) can't go into its input.
5. **Duplicate names crash the tick once refs are per mount.** Tree tools reach the session registry through `loop-executor/src/harness.ts:1106-1112` → `registry.replaceCompilerSlice` (`tool-executor/src/registry.ts:271`). Two same-name registrations in one binding slot with different shapes throw `ToolAlreadyRegistered` (`registry.ts:85`). Today two mounts are identical (same ref), so the second is silently idempotent.
6. **The registry notifies on every tick.** `replaceCompilerSlice` calls `notifyChange(undefined)` unconditionally (`registry.ts:289`), even when the slice didn't change.
7. **Render diagnostics have no sink.** `collect()` diagnostics land in `ReconcileResult.diagnostics` (`compiler-react/src/harness/compiler-harness.ts:724`), and nothing in `loop-executor`, `session` or `app` reads them. Today, "emit a diagnostic" means "nobody sees it" (see Q1).
8. **The React spec drops fields.** `ReactToolSpec` (`create-tool.tsx:47-101`) omits `title`, `displaySummary`, `narrate`, `confirmationMessage`, `confirmationPreview` and `defaultResult`, and it requires `handler`, so it can't declare a client-handled tool (L7).

---

## 1. Usage (the docs page as it will read)

> ### Tools
>
> `createTool` returns one value that is both a component and a tool. Mount it in the tree and the model can call it; unmount it and the model can't.
>
> ```tsx
> import { createTool } from "agentick/react";
> import { z } from "zod";
>
> export const Weather = createTool({
>   name: "get_weather",
>   description: "Current weather for a city.",
>   inputSchema: z.object({ city: z.string() }),
>   handler: async ({ city }, { ctx }) => `Sunny in ${city}`,
> });
>
> function Agent({ travelMode }: { travelMode: boolean }) {
>   return (
>     <>
>       <System>You plan trips.</System>
>       {travelMode && <Weather />} {/* conditional: present only while travelMode */}
>     </>
>   );
> }
> ```
>
> **Props override the definition's defaults** for this mount only:
>
> ```tsx
> <Weather description="Only for EU cities." />
> <Weather exposure={["dispatch"]} />               // hidden from the model; host-callable
> <Weather requiresConfirmation confirmationMessage={({ city }) => `Check ${city}?`} />
> <Weather narrate={false} />
> ```
>
> The overridable props are `description`, `exposure`, `requiresConfirmation`, `confirmationMessage` and `narrate`. `name` is not a prop: see "One name, one tool" below.
>
> Changing `description`, `exposure` or `narrate` changes the tools block the model receives, which invalidates the provider's prompt cache from that request on. That's fine when you mean it; avoid toggling these on every render. The confirmation props don't reach the model and don't affect the cache.
>
> **Tree-scoped dependencies.** Session- and app-scoped services are on the handler's `ctx` (`ctx.sandbox`, `ctx.elicit`, …). For values that only exist at a position in the tree, add `use`: it runs on every render of that mount, may call hooks, and its result reaches the handler as `use`. Each mount and each session gets its own.
>
> ```tsx
> export const Shell = createTool({
>   name: "shell",
>   description: "Run a command in the enclosing sandbox.",
>   inputSchema: z.object({ command: z.string() }),
>   use: () => ({ sandbox: useSandbox() }),
>   handler: async ({ command }, { use }) => (await use.sandbox!.exec({ command })).stdout,
> });
> ```
>
> **Call the handler directly**, for example in a test:
>
> ```ts
> import { fakeToolHandlerCtx } from "@agentick/tool/testing";
>
> const out = await Weather.handler({ city: "Lisbon" }, { ctx: fakeToolHandlerCtx(), use: {} });
> expect(out).toBe("Sunny in Lisbon");
> Weather.declaration.name; // "get_weather"
> ```
>
> **Inline tools.** For a one-off tool, `<Tool>` takes the same fields as `createTool`. The handler can close over render values directly, so inline tools don't need `use`. Re-rendering doesn't re-register the tool.
>
> ```tsx
> function Agent() {
>   const sandbox = useSandbox();
>   return (
>     <Tool
>       name="list_dir"
>       description="List a directory."
>       inputSchema={z.object({ path: z.string() })}
>       handler={async ({ path }) => (await sandbox!.exec({ command: `ls ${path}` })).stdout}
>     />
>   );
> }
> ```
>
> **One name, one tool.** A name is how the timeline, `session.tools.dispatch`, interceptors and MCP refer to a tool. Mounting two tools with the same name in one tree produces a `DUPLICATE_TOOL_NAME` error diagnostic; the first mount in tree order stays, and the rest are dropped. To offer the same behaviour twice, for example one shell per sandbox, give each its own name with a factory:
>
> ```tsx
> const shellFor = (name: string) => createTool({ ...shellSpec, name });
> const ShellEU = shellFor("shell_eu");
> const ShellUS = shellFor("shell_us");
> ```
>
> **Without JSX.** The core form is `createTool` from `@agentick/tool` (re-exported by `agentick`). It takes the same fields except `use`, returns `{ declaration, handler, validator }`, and goes straight into `createApp({ tools: [...] })` or an MCP server. The React form's value is also accepted there, provided it declares no `use`.
>
> **Another compiler.** The per-mount binding is a framework primitive (`mountTool` in `@agentick/tool`), so a compiler without React gets the same behaviour. The sketch below is a plain-function compiler (ADR 44 shape; it doesn't exist yet):
>
> ```ts
> const Weather = createTool({
>   name: "get_weather",
>   description: "…",
>   inputSchema,
>   handler: async ({ city }, { use }) => use.api.current(city),
> });
>
> export const agent = fnAgent((ctx) => [
>   system("You plan trips."),
>   ctx.travelMode &&
>     ctx.tool(Weather, { use: { api: euApi }, description: "Only for EU cities." }),
> ]);
>
> // Inside the fn compiler, its whole tool integration:
> function tool(position, def, { use, ...overrides }) {
>   const mount = position.keep(mountTool); // one ToolMount per tree position
>   position.onCommitOnce(() => mount.attach(bridges.tools)); // Unsubscribe runs when the position is released
>   return { type: "tool", props: mount.update({ tool: def, use, overrides }) };
> }
> ```

---

## 2. Framework primitive: `mountTool`, in `@agentick/tool`

It lives in `@agentick/tool` because that package depends only on `@agentick/spec` + `@agentick/utils`, and `ToolBridge` is a spec type. Any compiler can depend on it; none depends on compiler-react.

```ts
// packages/tool/src/mount-tool.ts
export type ToolDeps = Readonly<Record<string, unknown>>;
export type NoDeps = Readonly<Record<never, never>>;

export interface ToolOverrides<TInput = unknown> {
  readonly description?: string;
  readonly exposure?: readonly ToolExposure[];
  readonly requiresConfirmation?: ToolAnnotations["requiresConfirmation"];
  readonly confirmationMessage?:
    | string
    | ((input: TInput, ctx: ToolHandlerCtx) => string | Promise<string>);
  readonly narrate?: boolean;
}

export interface ToolMountSource<TInput, TDeps extends ToolDeps> {
  readonly tool: ToolDefinition<TInput, TDeps>;
  readonly use: TDeps;
  readonly overrides?: ToolOverrides<TInput>;
}

export interface ToolMount {
  /** Store the latest source; return the declaration this mount contributes (its own handlerRef, overrides applied). */
  update<TInput, TDeps extends ToolDeps>(source: ToolMountSource<TInput, TDeps>): ToolDeclaration;
  /** Register this mount's handler on a session bridge. Call once per bridge. */
  attach(bridge: ToolBridge): Unsubscribe;
}

export function mountTool(): ToolMount;
```

Semantics:

- **Identity.** `mountTool()` mints `mountKey = generateId()` (utils). `update` returns the declaration with `handlerRef: \`${name}@${mountKey}\``, which is unique app-wide, so the app-shared resolver can no longer mix up two mounts. A client-handled tool (no `handler`) keeps `handlerRef`absent, and`attach` is a no-op.
- **Latest-ref, registered once.** `attach` registers a delegating handler and validator: `(input, { ctx }) => current.tool.handler(input, { ctx, use: current.use })` and `{ validate: (v) => current.tool.validator.validate(v) }`. Later `update`s swap `current`; the bridge never sees another call. For inline `<Tool>`, where the handler and schema are new on every render, this is the whole "no re-registration" guarantee.
- **Overrides.** Applied by one pure function, `applyToolOverrides(declaration, overrides)`, which isn't exported. `description` and `exposure` replace the declaration fields. The rest merge into `annotations`, with top-level fields winning, the same as `buildAnnotations` today.
- **Teardown.** The `Unsubscribe` removes this mount's ref and nothing else. Unmount calls it, and so does session close (see app, §4): the session's bridge releases every registration it holds when the session closes, so teardown doesn't depend on a compiler running its unmount cleanups.
- **Structural comparison lives in the registry, not the mount.** Nothing is keyed on declaration identity once registration is per mount, so the comparison moves to where churn actually shows: `replaceCompilerSlice` becomes a no-op, with no notify, when the new slice is structurally equal to the old one. Schemas compare by identity first, then by `toJsonSchema` output (the bytes the provider sees). Everything else compares with `isEqual`. This fixes finding 6 for every compiler.

**Duplicate names** are detected in `@agentick/compiler`'s `collect()` (`collect.ts:483`, the `tool-declaration` case). Before pushing to `toolSources`, if a source with the same `name` is already present, it pushes a `DUPLICATE_TOOL_NAME` diagnostic (severity `error`, with both scope paths) and drops the later one. Every compiler shares `collect`, so every compiler gets the check.

**Core definition changes** (`packages/tool/src/create-tool.ts` → `define-tool.ts`):

```ts
export interface ToolSpec<TInput = unknown, TDeps extends ToolDeps = NoDeps> {
  /* every existing field, unchanged */
  readonly handler?: (
    input: TInput,
    deps: { readonly ctx: ToolHandlerCtx; readonly use: TDeps },
  ) => ToolHandlerResult;
}

export interface ToolDefinition<TInput = unknown, TDeps extends ToolDeps = NoDeps> {
  readonly declaration: ToolDeclaration;
  /** Typed for direct calls; also a `ToolHandler`, so it registers as-is. */
  readonly handler?: TypedToolHandler<TInput, TDeps> & ToolHandler;
  readonly validator?: Validator;
}

export function createTool<TInput, TDeps extends ToolDeps = NoDeps>(
  spec: ToolSpec<TInput, TDeps>,
): ToolDefinition<TInput, TDeps>;
export function isToolDefinition(value: unknown): value is ToolDefinition; // accepts functions (the React value)
```

- The separate `handlerRef` field is removed, because `declaration.handlerRef` is the single source.
- The handler is the authored function itself, typed as an intersection. There's no wrapper closure: the executor already passes validated input and `{ ctx, use }`.
- For an unmounted registration (`createApp({ tools })`, an MCP server), the executor passes `use: {}`. The `tools:` slots are typed `ToolDefinition<any, NoDeps>`, so a tool that needs deps can't be registered without a mount.

---

## 3. React wrapper (`@agentick/compiler-react`)

```ts
export type ReactToolSpec<TInput, TDeps extends ToolDeps> = ToolSpec<TInput, TDeps> & {
  readonly use?: () => TDeps;
};

export type ToolComponent<TInput, TDeps extends ToolDeps> = ((
  props: ToolOverrides<TInput>,
) => React.ReactElement) &
  ToolDefinition<TInput, TDeps>;

export function createTool<TInput = unknown, TDeps extends ToolDeps = NoDeps>(
  spec: ReactToolSpec<TInput, TDeps>,
): ToolComponent<TInput, TDeps>;

export function Tool<TInput = unknown>(props: ToolSpec<TInput, NoDeps>): React.ReactElement;
```

`TInput` is inferred from `inputSchema: StandardSchemaV1<unknown, TInput>`, which is the existing mechanism. `TDeps` is inferred from `use`'s return; `use` is a zero-parameter arrow, so it's inferred before the context-sensitive `handler`. `<Tool>` is a generic function component, so JSX infers `TInput` from its `inputSchema` prop and types `handler`'s input. A type test pins both (§5).

The implementation is roughly 60 lines and replaces all 191 lines of today's file:

```tsx
function useMountedTool(tool, use, overrides?) {
  const [mount] = React.useState(mountTool);
  const bridge = useToolBridge();
  const declaration = mount.update({ tool, use, overrides });
  React.useEffect(() => (bridge ? mount.attach(bridge) : undefined), [bridge, mount]);
  return React.createElement("tool", declaration);
}

export function createTool(spec) {
  const { use, ...core } = spec;
  const definition = createCoreTool(core);
  const Component = (props) => useMountedTool(definition, use?.() ?? NO_DEPS, props);
  Component.displayName = `Tool(${spec.name})`;
  return Object.assign(Component, definition);
}

export function Tool(props) {
  return useMountedTool(createCoreTool(props), NO_DEPS);
}
```

- React owns only three things: calling `use()` during render, `useState` for mount identity, and the attach effect. The per-mount binding, overrides, handler ref, teardown and duplicate detection are all in the framework.
- `mount.update` writes the mount's own cell during render, as the code does today. It's unknown whether agentick's reconciler ever discards a render. If it does, move the `use` write into `useInsertionEffect`, which is one line.
- Inline `<Tool>` calls `createTool` on every render. That's cheap (object spread plus `fromStandardSchema`), and the mount's delegating registration means nothing downstream sees the new identity.
- The `name` exclusion is enforced by the prop type: `ToolOverrides` has no `name`, so `<Weather name="x"/>` is a compile error.

---

## 4. Changes by package

LOC are estimates: + added, − removed, excluding tests unless noted.

| Package                | Change                                                                                                                                                                                                                                                                                                                                                                                                | Src LOC    | Test LOC                                                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec`                 | `ToolBridge`: delete `unregister` (`hook-bridges.ts:553-560`), since `register`'s `Unsubscribe` is the only teardown. Delete `ToolRegistration.useDeps` and `DispatchContext.use`. Rewrite the `HookBridges.tools` doc (3 lines).                                                                                                                                                                     | +4 / −20   | −15 (`tool-executor-protocol.spec.ts:124-135`)                                                                                                              |
| `tool`                 | `create-tool.ts` → `define-tool.ts`: `defineTool`, `ToolDefinition`, `TDeps` generic, intersection-typed handler, drop the separate `handlerRef` field, `isToolDefinition` accepts functions. New `mount-tool.ts` (`mountTool`, `ToolOverrides`, `applyToolOverrides`). `/testing` re-exports `fakeToolHandlerCtx` (Q3). `tool-group.ts` uses the new guard. `package.json` description and keywords. | +95 / −30  | +160 (`mount-tool.spec.ts`), rename in `create-tool.spec.ts` and `tool-group.spec.ts`                                                                       |
| `tool-executor`        | `harness.ts:1456-1474`: pass `use: {}` (drop the merge). `registry.ts`: `replaceCompilerSlice` compares the slice structurally (identity → `toJsonSchema` → `isEqual`) and skips both mutation and notify when equal. `client/create-tool.ts`: `createTool` → `createClientTool` (plus `index.ts` and doc mentions).                                                                                  | +30 / −10  | −30 (useDeps cases in `harness.spec.ts:120-146`, `layered-tools.spec.ts`, `registry.spec.ts`); +40 registry no-op; rename in 3 client specs (32 call sites) |
| `compiler`             | `collect.ts:483`: `DUPLICATE_TOOL_NAME` (keep first, drop the rest).                                                                                                                                                                                                                                                                                                                                  | +18        | +45                                                                                                                                                         |
| `compiler-react`       | Rewrite `react/create-tool.tsx` (§3); export `Tool`, `ToolComponent`, `ReactToolSpec`. Update the `index.ts` comment. Delete the `.Tool` shape. `use-model-registration.ts:3,23` comments refer to "createTool's Tool component"; reword.                                                                                                                                                             | +65 / −191 | rewrite `create-tool.spec.tsx` (~220) + `create-tool.types.spec.ts` (+30)                                                                                   |
| `app`                  | Per-session bridge: `scopedToolBridge(resolver)` records each `Unsubscribe`, and `session.onClose` releases them (replaces the shared `this.toolBridge` at `harness.ts:1629-1635`, `:3217`). `tools:` accepts `ToolDefinition<any, NoDeps>` alongside `ToolDeclaration` and registers handler + validator on the app resolver (F-09).                                                                 | +40 / −10  | +260 (`tool-binding.spec.tsx`, §5)                                                                                                                          |
| `knobs`                | `knobs.tsx:342,348,375`: `h(KnobSetTool.Tool, null)` → `h(KnobSetTool, null)`. No logic change; per-mount deps fix finding 3.                                                                                                                                                                                                                                                                         | ±3         | +40 (two-session `knob_set` test)                                                                                                                           |
| `sandbox`              | `react/tools.tsx` doc comments (`<Bash.Tool />` → `<Bash />`, 4).                                                                                                                                                                                                                                                                                                                                     | ±4         | 0                                                                                                                                                           |
| `mcp`                  | `server/config.ts:939-955`: `isToolDefinition`, `t.declaration.handlerRef`. `bin.ts`, `testing/conformance.ts`: `defineTool`.                                                                                                                                                                                                                                                                         | ±12        | rename in 4 server specs (14 call sites)                                                                                                                    |
| `session`              | `tools/delegation/{spawn,fork}.tool.ts`: `defineTool`. `delegation/index.ts:32`: read `t.declaration.handlerRef`.                                                                                                                                                                                                                                                                                     | ±5         | 0                                                                                                                                                           |
| `transport-in-process` | `client-tools-e2e.spec.ts`: `createClientTool`.                                                                                                                                                                                                                                                                                                                                                       | 0          | ±3                                                                                                                                                          |
| examples               | `v2-coding-agent/src/{tools,agent}.tsx`, `v2-otto/src/{agent,index}.ts(x)`, `v2-real/src/agent.tsx`.                                                                                                                                                                                                                                                                                                  | ±20        | 0                                                                                                                                                           |

Net source: about −70 LOC. The biggest removal is compiler-react; the biggest additions are `mount-tool.ts` and app.

---

## 5. Tests

Each test names the claim it proves. The adopter-entry tests live in `packages/app/src/__tests__/tool-binding.spec.tsx`, because app dev-depends on compiler-react, sandbox and knobs. They are driven by `createApp` + `scriptedAdapter` (`@agentick/model/testing`) + `fakeSandboxProvider` (`@agentick/sandbox/testing`).

**Adopter entry point (`app`)**

1. `two sessions rendering the same tool each dispatch with their own use() deps`. One app with a tool whose `use` returns `{ tag: session.metadata.tag }`, and sessions `a` and `b`. Interleave renders (a, b, a) and let the scripted model call it in each. Assert each result carries its own tag. This fails on today's code.
2. `closing one session leaves the other session's handler registered`. Close `a`, then send on `b`. Assert the call succeeds, not `ToolHandlerMissing` (finding 2).
3. `two sandboxes in two sessions: each shell reaches its own provider`. Each session mounts `<Sandbox provider={fakeSandboxProvider({ label })}><Shell/></Sandbox>` with a distinct provider. Assert each `exec` hit its own fake. This is S6 at the entry point.
4. `one tree with two sandboxes and two named shells routes by position`. `<Sandbox id="eu"><ShellEU/></Sandbox><Sandbox id="us"><ShellUS/></Sandbox>`, built with `shellFor`. Assert each call hits its own sandbox.
5. `a conditional tool is absent after its condition flips, in that session only`. Toggle state in `a` and assert `a`'s tools block lacks the tool while `b`'s still has it.
6. `session close releases every handler the session registered`. Assert the resolver size returns to its pre-session value, even when the compiler's unmount was skipped (call the scoped bridge's release directly).
7. `createApp({ tools: [Weather] }) registers a React-created tool without JSX`. Plus a type assertion that a tool with `use` is rejected by `tools:`.

**Framework (`tool`, `compiler`, `tool-executor`)**

8. `mountTool: two mounts of one definition get distinct handlerRefs and independent use`.
9. `mountTool: update() after attach swaps handler, validator and use without re-registering`. Assert a spy bridge's `register` call count stays 1.
10. `mountTool: a client-handled tool yields no handlerRef and attach registers nothing`.
11. `applyToolOverrides: description/exposure replace; confirmation and narrate merge into annotations; name is untouched`.
12. `collect: two tool sources with one name yield DUPLICATE_TOOL_NAME and keep the first in walk order`.
13. `replaceCompilerSlice: a structurally equal slice (fresh zod schema, same shape) mutates nothing and notifies no listener`.
14. `createTool: handler is callable with typed input and assignable to ToolHandler` (type test).

**React (`compiler-react`)**

15. `createTool returns a component that is also a ToolDefinition`. `typeof Weather === "function"`, `Weather.declaration.name`, and `Weather.handler(...)` runs.
16. `props override description for that mount only`. Two sibling components under distinct names from one spec; assert the IR.
17. `inline <Tool> re-rendered ten times registers once and yields byte-identical tools-block JSON`. Assert on the projected JSON, not on the IR.
18. `inline <Tool> handler sees the latest render's closure`.
19. `duplicate mount: the surviving mount dispatches with its own use(), and unmounting the dropped one leaves it registered`.
20. Type test (`create-tool.types.spec.ts`): `inputSchema` infers the handler's input for `createTool` and inline `<Tool>`; `use` infers `TDeps`; `<Weather name="x"/>` is a compile error.

**Knobs**

21. `knob_set in session A changes only session A's knobs`. Two sessions with `<Knobs/>` (finding 3).

---

## 6. Migration

`.Tool` in code, 22 sites:

- `example/v2-coding-agent/src/agent.tsx:47-51`
- `example/v2-otto/src/agent.tsx:172-174` and `src/index.ts:7` (comment)
- `example/v2-real/src/agent.tsx:66`
- `packages/knobs/src/react/knobs.tsx:342,348,375`
- `packages/sandbox/src/react/tools.tsx:31,60,79,99` (comments)
- `packages/compiler-react/src/__tests__/create-tool.spec.tsx` (6, rewritten)

`@agentick/tool` `createTool` → `defineTool`, 12 files (superseded 2026-09-28: the core name is `createTool` again; see DECISIONS.md):

- Source: `session/src/tools/delegation/spawn.tool.ts`, `fork.tool.ts`; `mcp/src/server/bin.ts`; `mcp/src/testing/conformance.ts`; `example/v2-otto/src/index.ts`; `compiler-react/src/react/create-tool.tsx`.
- Tests: `tool/src/__tests__/create-tool.spec.ts` (→ `define-tool.spec.ts`), `tool-group.spec.ts`; `mcp/src/server/__tests__/{spawn,tasks-projection,tool-extensions-e2e,tools-slot}.spec.ts`; `tool-executor/src/__tests__/client-tools.spec.ts`.
- Comments that say `createTool({ title })` etc.: `mcp/src/server/projection/tools.ts:376,396,409`, `projection/tasks.ts:18`, `wire-extensions.ts:118-122`, `__tests__/wire-extensions.spec.ts:17,149`, `tool/src/transforms/transform.ts:26`, `prompts/src/define-prompt.ts:103`, `compiler-react/src/template.ts:35`.

Client `createTool` → `createClientTool`: `tool-executor/src/client/{create-tool,index,client-tool-calls}.ts`; `tool-executor/src/__tests__/{create-tool,client-tool-router,readme-client-tools}.spec.ts`; `transport-in-process/src/__tests__/client-tools-e2e.spec.ts`.

`CreatedTool` / `isCreatedTool` → `ToolDefinition` / `isToolDefinition`: `tool/src/{index,tool-group}.ts`, `mcp/src/server/config.ts`.

Docs to fix:

- `README.md:168-171` (`<Bash.Tool />`), `:413` (`@agentick/tool` row → `defineTool`, `mountTool`).
- `packages/sandbox/README.md:34-37,46` (delete the `[!IMPORTANT]` box), `:354`.
- `packages/compiler-react/README.md`: createTool section, `<Tool>`, the `use()` row.
- `packages/tool/README.md`: 16 mentions; add a `mountTool` section and API rows.
- `packages/tool-executor/README.md`: `:23-37,160-163,540,647,686,817` → `defineTool`; `:606-662` → `createClientTool`. Rewrite `:660` ("Both sides call the factory `createTool`"). `:920` loses "captures `use:` deps".
- `packages/mcp/src/server/README.md` (7), `packages/app/README.md`, `packages/elicitation/README.md`, `packages/eval/README.md:43`.
- `example/v2-otto/README.md:9,67,134`; `example/v2-real/README.md:64`.
- `website/docs/v2/mcp-server.md:40-64` → `defineTool`, and delete the "server tools use a different factory" note.
- `CLAUDE.md`: the "`use()` on tools" row. The DI section says `use()` results are "passed to the handler as `deps` (merged with `{ ctx }`)", which is wrong both today and after this change; it's `{ ctx, use }`. The Stateful Tool Pattern is fine as written.
- `website/docs/*` (`tools.md`, `adding-tools.md`, `first-agent.md`, `getting-started.md`, `stateful-tools.md`, …) describe the v1 API (`render` on tools, `import from "agentick"`). They're superseded by the docs/site IA and aren't migrated here. `website/api/**` is generated.
- `docs/proposals/**` is historical, so it isn't migrated.

---

## 7. Open questions for Ryan

**Q1. Where do render diagnostics go?** (finding 7) `DUPLICATE_TOOL_NAME` is only a diagnostic if someone sees it, and today no one sees any render diagnostic. **Recommend:** the loop forwards `ReconcileResult.diagnostics` to the session log (warn for `error`, debug otherwise), deduplicated per code and path per session. That's a separate ledger item, but it has to land with this change or the duplicate check is decorative. The alternative is to throw a typed `DuplicateToolName` from `collect`, which is louder but fails the whole tick over what may be a composition accident. My confidence that logging beats throwing is moderate.

**Q2. `name`: forbid it, or allow a rename prop?** **Recommend forbid** (as specified). A rename prop makes one definition answer to several identities in history, guards and MCP. The factory (`shellFor(name)`) makes each identity a module-level, greppable value, at zero framework cost. The ledger's "explicit alias" option would collide with the existing `aliases` field, which means extra dispatch names for one identity, not a new identity.

**Q3. Where does `fakeToolHandlerCtx` live?** It's in `@agentick/spec-conformance`, a conformance package, and the docs example needs it. **Recommend** moving it to `@agentick/tool/testing` (spec-conformance re-imports it), so testing a tool doesn't pull in the conformance kit.

**Q4. `defineTool` vs `defineToolDeclaration`.** _Superseded 2026-09-28: one name, `createTool`; the import decides the form (DECISIONS.md)._ **Recommend `defineTool`.** The value holds the handler and validator, not just a declaration, and D-16's convention is `defineX()`. `createToolGroup` and `createToolCatalog` keep their names; they build collections, not tools.

**Q5. Per-session `HandlerResolver` (#151).** Unique per-mount refs plus the scoped bridge release are enough for correctness. A per-session resolver layered over the app's would make cross-session collisions impossible by construction rather than by ref uniqueness. **Recommend deferring:** it touches executor construction in app, and this spec doesn't need it. Leave a `TODO(#151)` at `app/src/harness.ts:1623`.
