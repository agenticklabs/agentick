# G1 renames

Implementation plan for rule G1 (one noun per capability on every surface) and G1a (role nouns: `elicit` asks, `elicitations` answers), approved 2026-09-29. Source: `api-grammar.md` §3 G1/G1a, change-list row 4 and the model half of row 5. Out of scope: `session.close` → `end` (landed), `app.closeApp`, telemetry attributes, the value/signal primitive (G3), collection contract (G2), `ctx.model` in `H` (G8).

Places: `R` render ctx, `Rh` React agent hooks, `H` tool handler ctx, `T` tree handler ctx, `S` server session, `A` app, `C` client session, `Cr`/`Ca` React/Angular client bindings. Counts are `rg` line hits on 2026-09-29, `feat/site-launch`. "docs/site" counts are design records (specs, research, DX-LEDGER); they are not rewritten, see §5.

## 0. Corrections (Ryan, 2026-09-29) — these override the plan below

- **R3 is reversed.** `session.elicitation` is NOT deleted: the session exposes each harness by its name. It gains the pending-asks API (`list`, `get`, `subscribe`, `respond(id, answer)`). The client renames `elicitations` → `elicitation` to match. `ctx.elicit` stays. The raw ask stays `session.elicitation.elicit(request)`; Q3 is moot. The wire verb question (Q4) becomes `elicitation/respond`.
- **Q6 and Q8 are open**, not decided. Q7 (`app.models.get`) waits on the models.dev catalogue note.
- **Batches wait for the scope design note.**

## 1. Renames

### R1. `ctx.history` → `ctx.timeline` (render view)

```ts
// before
messages(ctx.history.records);
const { records } = useHistory();
const { entries } = useTimeline();
session.timeline.read().entries;

// after
messages(ctx.timeline.list());
const entries = useTimeline(); // rows, re-renders on change
session.timeline.list();
session.timeline.get(messageId);
```

One read contract, declared once in `@agentick/timeline`, implemented by the render view and extended by the session handle:

```ts
export interface ReadonlyTimeline {
  list(): readonly TimelineEntry[];
  get(id: string): TimelineEntry | undefined; // by message.id, same as the client handle
}
declare module "@agentick/spec" {
  interface AgentContext {
    readonly timeline: ReadonlyTimeline;
  }
}
export interface TimelineHandle extends ReadonlyTimeline {
  /* append, endTurn, compact, history, subscribe, … */
}
```

| Place     | Current (verified)                                                                                                                                     | Change                                                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R, T      | `AgentContext.history: AgentHistory` — `timeline/src/augment.ts:39,48-51`; built in `TimelineHarness.agentContext()` `timeline/src/harness.ts:382-391` | `AgentContext.timeline: ReadonlyTimeline`; delete `AgentHistory`; `agentContext()` returns `{ timeline: { list, get } }`                                            |
| Rh        | `useHistory()` `timeline/src/react/use-history.ts:7`; `useTimeline(): TimelineSnapshot` `timeline/src/react/use-timeline.ts:21`                        | delete `useHistory`; `useTimeline(): readonly TimelineEntry[]`; `<Timeline>` (`timeline/src/react/timeline.tsx:40`) moves to a module-private `useTimelineSnapshot` |
| S         | `TimelineHandle.read(): TimelineSnapshot` `timeline/src/handle.ts:33`                                                                                  | delete `read()`; add `list()`/`get(id)` via `extends ReadonlyTimeline`                                                                                              |
| C         | `session.timeline.list()`/`get(id)` `timeline/src/client/timeline-handle.ts:118-122`                                                                   | none (already the target)                                                                                                                                           |
| exports   | `timeline/src/index.ts`, `timeline/src/react/index.ts:13`, `agentick/src/react.ts` (`useHistory`)                                                      | drop `useHistory`/`AgentHistory`, export `ReadonlyTimeline`                                                                                                         |
| unchanged | `bridges.timeline.read()` (`TimelineHarnessProtocol`, `timeline-node.ts:28`), `TimelineStore.read(logKey)`, `session.timeline.history(opts)`           | internal bridge / store port / cursored-read verb                                                                                                                   |

Call sites:

|                            | framework src                                          | tests                                                                                                                                          | READMEs | docs/site | public repo                                                                                        | Knowify                                                                                                                           |
| -------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------- | --------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.history`              | 1                                                      | 5                                                                                                                                              | 7       | 20        | 5 (3 examples `render-the-conversation.*`, `rendering-the-conversation.mdx:38`, `status.json:192`) | 0                                                                                                                                 |
| `useHistory`               | 4                                                      | 5                                                                                                                                              | 7       | 10        | 2 (`AGENTS.md:12`, `rendering-the-conversation.mdx:38`)                                            | 0                                                                                                                                 |
| `useTimeline` return shape | 3                                                      | 0                                                                                                                                              | 14      | 17        | 0                                                                                                  | 1 (`libs/ernesto-v2/.../rag-context.tsx:126` `const { entries } = useTimeline()`)                                                 |
| `session.timeline.read()`  | 1 (`session/src/testing/kill-resume-acceptance.ts:71`) | ~100 on session handles (57 literal `session.timeline.read(`, rest on `child`/`parent`/`reopened` receivers; 102 of 110 are `.read().entries`) | 3       | 2         | 17 (`examples/drive-a-session/src/*/{branching,from-code,append-to-timeline,apps-and-sessions}.*`) | 10, all specs (`knowledge-resources.spec.ts` ×3, `services.spec.tsx` ×3, `curator.spec.ts` ×2, `grammar.spec.tsx`, `app.spec.ts`) |

Knowify `apps/assistant-api/.../knowify-*-store*.spec.ts` `timeline.read(logKey, ctx)` is the store port: not renamed.

### R2. `ctx.resource` → `ctx.resources`

```ts
await ctx.resources.read(uri); // H — same `Resources` instance as session.resources
```

| Place       | Current (verified)                                                                                                                                                                                   | Change                                 |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| H           | `ToolHandlerCtx.resource?: Resources` `spec/src/data/tool-handler.ts:196`; populated `tool-executor/src/harness.ts:1089` (`omitUndefined({ resource: this.resources })`)                             | rename the field and the populate site |
| S           | `session.resources: Resources` `resources/src/augment.ts:50`                                                                                                                                         | none (same type as `H`: pure rename)   |
| docs in src | JSDoc `ctx.resource` in `tool-executor/src/types.ts:139-146`, `resources/src/{tools,extension,augment}.ts`, `session/src/{harness,session-bridges}.ts`, `spec/src/protocol/app-extension.ts:423,428` | rename text                            |
| unchanged   | `resource` content block (`spec/src/guards/index.ts:86`, `blocks/index.ts:195`), MCP `resource` fields                                                                                               | different noun                         |

|                | framework src           | tests | READMEs | docs/site | website/docs                       | public repo                                   | Knowify                                                                           |
| -------------- | ----------------------- | ----- | ------- | --------- | ---------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------- |
| `ctx.resource` | 20 (2 code, rest JSDoc) | 7     | 9       | 16        | 5 (`v2/resources.md`, `v2/mcp.md`) | 2 (`(build)/tools.mdx:98`, `status.json:568`) | 2, both comments (`apps/ernesto/index.ts:200`, `knowledge-resources.spec.ts:498`) |

### R3. Elicitation (G1a): delete `ctx.elicitation` / `session.elicitation`; add `session.elicitations`

```ts
// ask — H and S, unchanged
const ok = await ctx.elicit.confirm("Delete it?");
const r = await session.elicit.request({ message, schema, hints: { kind: "tool_confirmation" } }); // new raw verb, see Q3

// answer — S and C, one shape
session.elicitations.list(); // pending asks (records)
session.elicitations.get(correlationId);
session.elicitations.subscribe(() => rerender());
await session.elicitations.respond(correlationId, { outcome: "accepted", value });
```

| Place            | Current (verified)                                                                                                                                                                 | Change                                                                                                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| H                | `ctx.elicit?: Elicit` `tool-handler.ts:165`; `ctx.elicitation?: ElicitationHarnessProtocol` `tool-handler.ts:176`, populated `tool-executor/src/harness.ts:1070`                   | delete `elicitation` field + populate; `Elicit` gains `request` (Q3)                                                                                                           |
| S                | `session.elicitation` + `session.elicit` `elicitation/src/augment.ts:48,59`; getter `session/src/harness.ts:1419`; `DefineSession.elicitation` `session/src/define-session.ts:257` | delete `elicitation`; add `readonly elicitations: ElicitationsHandle` (new `elicitation/src/handle.ts`, server twin of the client handle); `defineSession` gets `elicitations` |
| C                | `session.elicitations` `elicitation/src/client/elicitations.ts:90`, `register.ts:32`                                                                                               | keep; delete the `respondToElicitation` free function (`elicitations.ts:216`, exported `client/index.ts:20`) — second door                                                     |
| wire             | `session/respond_to_elicitation` `spec/src/wire/params.ts`, routed `gateway/src/wire/session-extension.ts:372` via a structural cast to `session.elicitation`                      | rename to `elicitations/respond`; route through `session.elicitations.respond`; see Q4                                                                                         |
| internal callers | `connector/src/harness.ts:101` (`SessionWithElicitation` cast), `mcp/src/integration/with-mcp.ts:102` (comment)                                                                    | cast to `elicitations`                                                                                                                                                         |
| fakes            | `tool/src/testing/fake-tool-handler-ctx.ts:24,100` (`elicitation` override)                                                                                                        | drop; tests that need a scripted ask override `elicit`                                                                                                                         |
| unchanged        | `HookBridges.elicitation` (bridge plumbing), `createApp({ elicitation })` config slot (Q5), sandbox/connector/tool-executor constructor deps                                       | not adopter handles                                                                                                                                                            |

Server handle implementation: `list()` maps `BaseHarness.pendingRequests(ELICITATION_CHANNEL)` (already used for the snapshot frame, `elicitation/src/harness.ts:481-490`); `subscribe` listens to the `elicitation:command:elicit` requested/terminal pair (`channel.ts:26`, balanced on every exit); `respond` delegates to `harness.respond`.

|                                        | framework src                | tests                                                                                                                                                                | READMEs                                 | docs/site | public repo                                                                           | Knowify                                                                                                                                               |
| -------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | --------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.elicitation`                      | 5 (1 code, 4 JSDoc)          | 5 (`tool-executor/.../task-handle.spec.ts`, `session/.../dispatch-scope-inheritance.spec.tsx`)                                                                       | 1                                       | 10        | 0                                                                                     | 0                                                                                                                                                     |
| `session.elicitation.respond`          | 2 casts (gateway, connector) | 18 + 12 on other receivers                                                                                                                                           | 4                                       | 13        | 4 (`examples/drive-a-session/src/*/session-layers.*:143-151`, `session-layers.mdx:7`) | 0                                                                                                                                                     |
| `session.elicitation.elicit` (raw ask) | 0                            | 13 (`transport-in-process/.../elicitation-e2e.spec.ts`, `subscription-first-frame.spec.ts`, `session/.../channel-snapshot.spec.ts`, `mcp/.../elicit-bridge.spec.ts`) | 1 (`transport-in-process/README.md:72`) | —         | 0                                                                                     | 0                                                                                                                                                     |
| `session.elicitation.pending`          | 0                            | 1                                                                                                                                                                    | —                                       | —         | 0                                                                                     | 0                                                                                                                                                     |
| `respondToElicitation` / wire verb     | 6                            | 10                                                                                                                                                                   | 2                                       | —         | 0                                                                                     | 1 comment (`pending-dock/pending-request.ts:309`); client calls `session.elicitations.list/subscribe` (`conversation.service.ts:1503-1504`) unchanged |

### R4. Model naming (`activeModel` / `modelInfo` / `current` / `setModel` → `model`)

Two halves. M1 has no open shape question and lands now; M2 depends on the value primitive (`.value` vs signal, `api-grammar.md` G3 vs `api-grammar-signals.md`) and lands with it.

**M1 — render.**

```ts
ctx.model; // R, T — unchanged name
useModel(); // Rh — was useActiveModel()
renderContext.model; // was renderContext.activeModel
```

| Place  | Current (verified)                                                                                                                                                                    | Change                                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| spec   | `RenderContext.activeModel` `spec/src/protocol/render-context.ts:80`; `AgentContext.model: RenderContext["activeModel"]` `agent-context.ts:18`                                        | field → `model`; type `ResolvedModel` (spec-resident, `Pick<ExecutionTarget, "provider" \| "modelId" \| "capabilities">`) |
| writer | `session/src/harness.ts:1848` (`activeModel: {…}` in `modelFacts`), `compiler/src/agent-context.ts:38`                                                                                | `model:`                                                                                                                  |
| Rh     | `useActiveModel` + `ActiveModel` `compiler-react/src/react/hooks/use-active-model.ts:5,25`; exported `hooks/index.ts:7`, `compiler-react/src/index.ts:47`, `agentick/src/react.ts:43` | `useModel(): ResolvedModel \| undefined`; file → `use-model.ts`; delete `ActiveModel`                                     |

|                     | framework src | tests                                                                                         | READMEs | docs/site | public repo           | Knowify |
| ------------------- | ------------- | --------------------------------------------------------------------------------------------- | ------- | --------- | --------------------- | ------- |
| `useActiveModel`    | 7             | 12                                                                                            | 11      | 16        | 1 (`status.json:128`) | 0       |
| `activeModel` field | 4             | 17 (`render-context.spec.tsx` 9, `model-component.spec.tsx` 7, `function-compiler.spec.ts` 1) | 2       | —         | 0                     | 0       |

**M2 — session, app, client.** Target (row 5 of `api-grammar.md`, spelled per whichever primitive wins):

```ts
session.model.value; // or session.model() — ResolvedModel & { facts: ModelFacts | null } | undefined
await session.model.set(adapter); // was setModel
session.model.use(mw);
session.model.guard(fn); // unchanged
client.session(id).model.value; // was await session.modelInfo()
app.models.get(provider, modelId); // was app.modelInfo(provider, modelId) — see Q7
```

| Place     | Current (verified)                                                                                                                                                                                                                        | Change                                                                           |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| S         | `ModelSelectionHandle { current, setModel, use, guard }` `session/src/model-facade.ts:38-61`, augmented `:172`; `session.modelInfo()` `spec/.../session-harness.ts:1221`, impl `session/src/harness.ts:2745`, `define-session.ts:144,417` | delete `current`, `modelInfo()`; `setModel` → `set`; add the read (Q6)           |
| A         | `app.modelInfo(provider, modelId)` `spec/.../app-harness.ts:936`, `app/src/harness.ts:2387`                                                                                                                                               | `app.models.get(provider, modelId)` (Q7)                                         |
| C         | `session.modelInfo()` `spec/src/client/handles.ts:348`, `client-core/src/handles.ts:347`; `app.modelInfo` `handles.ts:146`, `client-core/src/handles.ts:154`                                                                              | `session.model` read, channel-backed; `app.models.get`                           |
| wire      | `session/model_info`, `app/model_info` `spec/src/wire/params.ts:941,956`; `gateway/src/wire/session-extension.ts:334`, `app-extension.ts:118`; `ModelInfoResult`/`SessionModelInfoResult`/`AppModelInfoResult` `params.ts:211-233`        | session read becomes a channel snapshot (row 5); `app/model_info` → `models/get` |
| unchanged | `@agentick/model` `ModelInfo`/`effectiveModelInfo`/`resolveModelInfo`                                                                                                                                                                     | registry internals, not a handle                                                 |

|                 | framework src | tests | READMEs | docs/site | public repo                                          | Knowify                                                                                                                          |
| --------------- | ------------- | ----- | ------- | --------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `.modelInfo(`   | 3             | 8     | 2       | 9         | 0                                                    | `conversation.service.ts:1014` + test double `conversation.reconnect.spec.ts:114,147` (the refetch effect at `:924-930` deletes) |
| `.setModel(`    | 1             | 17    | 1       | 8         | 4 (3 `session-layers.*` examples, `status.json:336`) | 0                                                                                                                                |
| `model.current` | 1             | 15    | 2       | 1         | 0                                                    | 0                                                                                                                                |

## 2. Conflicts and open questions

**Q1. `ctx.timeline` shadows the `timeline()` import when destructured.** `createApp(({ timeline }) => [timeline()])` calls the read view. Recommend: accept; `ReadonlyTimeline` is not callable, so tsc reports it (TS2349), and every doc example uses `ctx.` access. Confidence: high.

**Q2. `T` and a future `H.timeline`.** `TreeHandlerCtx = Omit<AgentContext, keyof ToolHandlerCtxExtensions> & ToolHandlerCtxExtensions` (`spec/.../agent-context.ts:32`). If G8 later gives `H` a `timeline`, it replaces the render view in `T`. Recommend `TimelineHandle extends ReadonlyTimeline` now, so that replacement is a supertype and `T` code keeps compiling. Confidence: high.

**Q3. The raw ask.** 13 test sites and `transport-in-process/README.md:72` call `session.elicitation.elicit(request)` with `hints`/`metadata` that `Elicit`'s sugar (`spec/src/protocol/elicit-api.ts:139-303`) cannot express. Recommend `elicit.request(request): Promise<ElicitationResult>` on the `Elicit` interface (both `H` and `S`): the raw ask becomes a verb of the asking noun, non-throwing like `try*`. Alternative: add `hints`/`metadata` to every sugar method's opts — wider change, same power. Confidence: moderate.

**Q4. Wire verb home.** `session/respond_to_elicitation` lives in core `params.ts` and the gateway casts to the augmented session shape (an ADR 27 smell; so does `connector`). Every other harness verb is `<namespace>/<verb>` contributed by its package (`knobs/set`, `gates/clear`, `timeline/history`). Recommend `elicitations/respond`, named by the client property, declared in a new `elicitation/src/wire-augment.ts`; keep the gateway route in this batch (rename only) with `// TODO(g1-wire): move to the dynamic-command lane`. The lane derives its namespace from the harness name (`elicitation`), which disagrees with the property noun (`elicitations`); decide that mapping when migrating. Confidence: moderate.

**Q5. `createApp({ elicitation })`.** The config key names the harness, like `timeline`/`knobs`. Recommend keep: G1 governs runtime handles; the config configures the whole capability, which has no single role. Confidence: moderate.

**Q6. Default vs effective model.** `session.model.current` is the session default; `session.modelInfo()` and `ctx.model` are the effective model (tree > send > session > app). One noun must mean one thing. Recommend the read is the effective model (what the next step calls, same as `ctx.model`); the default is write-only through `set`. Tests that assert `current` after `setModel` assert the effective read with no tree `<Model>`. Confidence: moderate.

**Q7. `app.modelInfo(provider, modelId)` is a catalog lookup, not "the model".** Folding it into `model` would repeat the default-vs-effective confusion. Recommend `app.models.get(provider, modelId)`, matching `createApp({ models })`. Confidence: moderate.

**Q8. `respond` on an unknown id.** Client rejects (`elicitations.ts:101`); harness `respond` is a silent first-write-wins no-op (`elicitation-harness.ts:407-416`). Same verb, two semantics. Recommend the server handle rejects when the id is not in `list()` (matching the client); the harness method stays idempotent for the inbox race. Confidence: moderate.

**Q9. Item handles vs records.** Client `elicitations.list()` returns item handles with `accept`/`decline`/`cancel`; G2 (not yet approved) says collections return records. Recommend the new server handle returns records (`PendingElicitation`: today's `ClientElicitation` fields, one spec type for both sides) so nothing is built that G2 deletes; the client keeps item handles until G2, with `// TODO(g2)`. Confidence: moderate.

**Q10. Two `TimelineHandle` types.** Server `timeline/src/handle.ts` and client `timeline/src/client/timeline-handle.ts` share a name, as the elicitation pair will. Not a G1 change; noted so nobody "fixes" it mid-batch.

## 3. Order

1. **Batch 1 and Batch 2 in parallel.** Disjoint by package except six shared files, split by hunk (below). The lead commits both together once both gates are green.
2. **Batch 3 after the value/signal decision.** M2 shares `session/src/harness.ts`, `gateway/src/wire/session-extension.ts`, `spec/src/wire/params.ts` and `app/src/harness.ts` with Batch 2, so it starts after Batch 2 is committed.

Shared files, 1 ∩ 2: `session/src/harness.ts` (B1: `modelFacts` `:1848`; B2: `get elicitation` `:1414-1420`, JSDoc `:530`, `:1452`), `session/README.md`, `spec/README.md`, `compiler-react/README.md`, `app/src/__tests__/render-rule-placement.spec.tsx`, `app/src/__tests__/prompts-invoke-elicit.spec.tsx`. Each agent edits only its own rename's lines there.

## 4. Batches

### Batch 1 — timeline view + render model (R1, M1)

Owns: `timeline`, `compiler`, `compiler-react`, `agentick`, `spec/src/protocol/{agent-context,render-context}.ts`; call-site sweep of `session.timeline.read()` / `activeModel` / `useHistory` in every package's tests and READMEs, `website/docs`. ~+60/−70 src, ~130 test lines mechanical.

Proof:

```sh
rg -n 'ctx\.history\b|useHistory\b|AgentHistory\b|\.history\.records\b|useActiveModel\b|\bActiveModel\b|\bactiveModel\b' packages example website/docs --glob '!**/dist/**' --glob '!website/api/**'   # empty
rg -n 'session\.timeline\.read\(' packages example website/docs --glob '!**/dist/**' --glob '!website/api/**'   # empty
```

Other receivers (`child.timeline.read()`) are proved by tsc: `TimelineHandle` has no `read`. `pnpm typecheck` workspace-wide (exports deleted).

Tests:

- `timeline/src/__tests__/g1-surface.type.spec.ts`: `AgentContext` has no `history`; `AgentContext["timeline"]` is `ReadonlyTimeline`; `TimelineHandle` has no `read` and extends `ReadonlyTimeline`; `RenderContext` has no `activeModel`.
- function root `messages(ctx.timeline.list())` renders the same rows as `session.timeline.list()`; `ctx.timeline.get(id)` finds a message by `message.id` (reuse `timeline/src/__tests__/placement.spec.ts`).
- a tree observer reads `ctx.timeline.list()` (`T` inherits it).
- React: `useTimeline()` returns rows and re-renders on `session.timeline.append` (rewrite the `useHistory` test); `useModel()` equals `ctx.model` (rename in `render-context.spec.tsx`).

### Batch 2 — resources + elicitations (R2, R3)

Owns: `resources`, `elicitation` (new `handle.ts`, `wire-augment.ts`; client free-function deletion), `tool-executor`, `tool` (testing fake), `spec/src/data/tool-handler.ts`, `spec/src/protocol/{elicit-api,app-extension}.ts`, `spec/src/wire/params.ts` (elicitation row), `spec/src/client/elicitation.ts`, `gateway` (elicitation route), `connector`, `mcp` (comment), `session` (getter, `define-session`), `transport-in-process` tests. ~+120/−60 src (the server handle is new code), ~90 test lines.

Proof:

```sh
rg -n 'ctx\.resource\b|readonly resource\?:|ctx\.elicitation\b|session\.elicitation\b|\belicitation\.pending\b|respond_to_elicitation|respondToElicitation' packages example website/docs --glob '!**/dist/**' --glob '!website/api/**'   # empty
```

`bridges.elicitation`, `HookBridges.elicitation` and `createApp({ elicitation })` stay; the grep pattern excludes them.

Tests:

- `spec/src/__tests__/g1-handler-ctx.type.spec.ts`: `ToolHandlerCtx` has `resources`, not `resource` or `elicitation`; `SessionHarnessProtocol` has `elicitations`, not `elicitation`; `WireMethods` has `elicitations/respond`, not `session/respond_to_elicitation` (pattern: `mcp/src/__tests__/wire-rows.type.spec.ts`).
- one elicitations conformance suite (`elicitation/src/conformance.ts`, extended from `client/__tests__/elicitations-handle.conformance.spec.ts`) run against the server handle and the client handle: an ask raised by `session.elicit.form` appears in `list()`; `get(id)` returns it; `subscribe` fires on add and on answer; `respond(id, body)` resolves the asker and removes the row; unknown id rejects (Q8).
- a handler reads `ctx.resources.read(uri)` and gets the same instance as `session.resources` (update `resources/src/__tests__/tools.spec.ts`).
- `elicit.request(...)` carries `hints.kind` through to the client record (port the 13 raw-ask sites in `elicitation-e2e.spec.ts` et al.).
- public example `session-layers.*` pattern as a session test: answer a pending ask via `session.elicitations.list()[0]` + `respond`, with no channel fishing (closes B-33).

### Batch 3 — model on session, app, client (M2; blocked)

Owns: `session/src/{model-facade,harness,define-session}.ts`, `spec/src/protocol/{session-harness,app-harness}.ts`, `spec/src/wire/params.ts` (model rows), `spec/src/client/handles.ts`, `client-core`, `app`, `gateway` (model routes), `client/README.md`. Size depends on the primitive; `api-grammar-signals.md` row 5 estimates +100/−110.

Proof:

```sh
rg -n '\.modelInfo\(|\bmodel_info\b|\bsetModel\b|model\.current\b|ModelSelectionHandle|ModelInfoResult' packages example website/docs --glob '!**/dist/**' --glob '!website/api/**'   # empty
```

Tests: type test that `session.model` has no `current`/`setModel` and `SessionHarnessProtocol` has no `modelInfo`; `session.model` read equals `ctx.model` in the same step with a tree `<Model>` declared (Q6); after `set(b)` with no tree model the read reports `b`; client `session.model` updates without a request after a server-side `set` (replaces `transport-in-process/.../model-info-e2e.spec.ts`); `app.models.get` returns the registry facts `app.modelInfo` returned.

## 5. External and docs follow-ups

Not done by the batches; the lead schedules them after publish.

- **Public repo** (`~/Documents/agentick-public`): B1 — 3 `render-the-conversation.*` examples, 17 `timeline.read().entries` → `timeline.list()`, `AGENTS.md:12`, `rendering-the-conversation.mdx:38`, `status.json:128,192`. B2 — 3 `session-layers.*` examples switch to `session.elicitations.respond`, `session-layers.mdx:7`, `tools.mdx:98`, `status.json:568`. B3 — 3 `setModel` examples, `status.json:336`.
- **Knowify** (`nx-knowify`): B1 — `rag-context.tsx:126`, 10 spec `session.timeline.read()`. B2 — 2 comments, 1 comment naming the wire verb. B3 — `conversation.service.ts` (`modelInfo()` → model read, delete the refetch effect at `:924-1014`) and its reconnect spec double.
- **docs/site**: update the living docs (`INVENTORY.md`, `GLOSSARY.md`, `KNOWIFY-MIGRATION.md`). Leave `specs/`, `research/` and `DX-LEDGER.md` as records; mark B-6 and B-33 resolved in the ledger.
