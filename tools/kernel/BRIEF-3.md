# Week 3 brief — the vocabulary, the errors, the oracle, the verdict

**Status:** DRAFT 2026-10-05. Binds the week-3 agent together with `CHARTER.md` (rules, kill
points, all gate decisions) and `docs/proposals/v2/kernel-inventory.md` (what v2 does and what the
kernel carries). Weeks 1, 2a and 2b are on disk; 2b is uncommitted and stays so.

## Purpose

Week 3 does not add capability. It makes the kernel _say what it is_ in the vocabulary the
framework already has, closes the oracle, and writes the verdict. Four pieces, in order; each is a
complete end state.

## 1. Scope replaces the parent bag; one `child`, six verbs

The kernel's relationships are these and only these. Rename to the canonical verb; delete the
duplicates.

| piece                 | relationship             | verb                              | change                                                                                                                                    |
| --------------------- | ------------------------ | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `Scope` (new)         | tree node → sub-node     | `scope.child(label, patch?)`      | replaces `HarnessParent` everywhere                                                                                                       |
| `Owner`               | owner → owned            | `use`, `defer`, `run`             | **delete `Owner.child`**; a nested owner is `owner.use(new Owner(label, { parentSignal }))` inside `Scope.child`                          |
| `Context`             | record → derived record  | `Context.derive(parent, patch)`   | rename from `child`                                                                                                                       |
| `InterceptorRegistry` | chain → extended chain   | `registry.extend()`               | rename from `child`                                                                                                                       |
| `Bus`                 | node → attached sub-node | `bus.attach(address)` → `BusNode` | **new**: a node publishes locally and fans in to its parent; subscribers see only local events; the node is owned (closes with its scope) |
| `Journal`             | log → filtered reader    | `journal.scoped(scope)` → view    | **new**: a read view filtered by the context's scope ids; one log, nothing to tear down                                                   |
| `Inbox`               | table → address          | the address                       | addresses become path-shaped: `host`, `host/session:s1`, `host/session:s1/timeline`                                                       |
| `Harness`             | placed in a scope        | `new XHarness(scope.child("x"))`  | constructor takes a `Scope`; no verb of its own                                                                                           |

```ts
interface Scope {
  readonly address: Address;
  readonly owner: Owner;
  readonly ctx: Context;
  readonly interceptors: InterceptorRegistry;
  readonly bus: BusNode;
  readonly journal: Journal;
  child(label: string, patch?: Partial<Context>): Scope;
}
```

Claims (each an `it`): a sub-scope's owner closes before its parent's resources; `Context.derive`
leaves the parent unchanged; `extend()` keeps parent interceptors outermost; **a bus node's
subscriber never sees a sibling node's events and the parent sees both** (this is the fix for
inventory `S` surprise 7 — channel frames crossing sessions — write it as the channel test);
closing a scope closes its bus node and nothing the parent owns; `journal.scoped` returns only
records whose context carries the scope's ids; every harness in `tools/kernel/` is constructed
from a `Scope` (grep: no `HarnessParent` remains).

Rule, lint-enforced like the no-Effect grep: the words `child`, `derive`, `extend`, `attach`,
`scoped` each name exactly one relationship in `tools/kernel/`; `fork` does not appear (it means
"branch a session" in agentick).

## 1b. Streaming is an output kind, not a second procedure

One `procedure()`. A streaming operation declares it on the descriptor:

```ts
const Generate = operation("model:generate", {
  input: GenerateRequest,
  output: stream(ModelChunk),
});
```

`stream(schema)` marks `O = ReadableStream<Chunk>`; `procedure()` branches on the declaration, never
on a runtime `instanceof`. Three rules, each a claim:

- **The end record is written when the stream settles**: close → `succeeded`, error → `failed`,
  `cancel` → `interrupted`. The returned stream is wrapped to observe its settlement; the handler
  returning is not the end of the operation.
- **Interceptors compose as `pipeThrough`**: a `use()` middleware on a streaming operation receives
  the stream from `next(input)` and returns `stream.pipeThrough(new TransformStream({ transform, flush }))`.
  Observe, transform and flush are the Streams spec's own; no chunk-interceptor pipeline of ours.
- **Cancellation and backpressure are the stream's**: `ctx.signal` → `stream.cancel(reason)`;
  buffered chunks are dropped by definition; a slow consumer pauses the producer through
  `highWaterMark`.

Chunks are not journaled (the journal is audit: start and end). The drive's model step becomes a
streaming operation; the drive consumes it with `for await` as today and persists chunks to the
timeline verbatim as it does now. The execution handle's `events` is a bus subscription exposed as
a `ReadableStream<StreamEvent>` with a high-water mark (closes inventory `R` surprise 16).

Claims: end record on close / error / cancel (three tests); a `pipeThrough` middleware sees every
chunk in order and its `flush` runs before the end record; a cancelled model stream yields an
`interrupted` outcome and the drive's partial entry (2a's recovery path) is unchanged.

## 2. Errors: adopt `@agentick/spec/errors` verbatim; no `extends Error`

- Add to `scripts/sync-types.mjs` WHOLE: `packages/spec/src/errors/{base,codec,registry,unknown,substrate,lifecycle,remaining,harnesses}.ts` and `index.ts`, into `types/spec/errors/`. These are runtime modules, copied the same way; the import-free assertion stays (they import only each other, plus two types: `StandardSchemaIssue` from the already-copied `standard-schema.ts` and `ToolConfirmationResolution`, which goes in EXTRACT). `--check` covers them.
- **Every error in `tools/kernel/` extends `AgentickError`**, declares `readonly _tag = "X" as const`, calls `registerAgentickError` once at module load, carries its payload as fields (never parsed from the message), and is listed in its surface's `*ErrorChannel` union. Convert: `OwnerClosed`, `Vetoed`, `SchemaViolation`, `OutputInvalid`, `AskClosed`, `LeaseHeld`, `LeaseLost`, `ExecutionNotFound`, `Parked`, `InterruptedStep`, `ConnectorExists`, `ConnectorStopped`, and any other. Where v2 already defines the same error (`AddressNotFound`, `HandlerError`, `InvalidPayload`, `AskTimeout`, `RoutingFailed`, `InboxClosed`, …) **use v2's class**; do not mint a twin.
- `operation()` gains a phantom error parameter: `Operation<I, O, E = never>`; `procedure()` returns `Outcome<O, E>` on its result face so each surface's channel union is the `E`. Describe how a caller narrows: `switch (outcome.error._tag)`; provide `isTag(e, "X")` as the one helper.
- Lint grep: `extends Error` must not appear in `tools/kernel/` outside `types/spec/`.
- Do **not** copy or raise `LifecycleHandlerError` (declared in v2, never raised).

Claims: a kernel error round-trips through `toJSON` and the codec into the same class; an unknown
tag deserializes to `UnknownAgentickError`; the registry rejects a second class on the same tag;
every `Outcome.failed.error` produced by the loop is an `AgentickError` (one test that drives every
failure path in the drive and asserts `instanceof`).

## 3. The oracle, closed

- The 38 ported claims stay green. Re-read `__conformance__/NOT-PORTED.md` and, for each of the 8, either port it against the kernel's actual shape (if it is loop-semantic after all) or leave it with its one-line reason; do not pad.
- Add the inventory's **gap-filler claims the kernel says it carries** as `it`s with names taken from `kernel-inventory.md` §2–§5, status "carried", wherever no test yet pins them. At minimum: provisional-continue on tool calls regardless of provider `stopReason`; results appended after the entry seals, never before; a canceled drive with partial work yields `interrupted` with the partial result; a drive on a closed session is refused (every operation, not only send — inventory `S` surprise 5); `end()` aborts the live drive (`S` surprise 4); the assistant entry's persisted text equals the fold of its raw chunks (the verbatim rule as a kernel invariant); `abort` of an unknown execution id changes nothing (`L` surprise 4); a tool the model was shown always dispatches (`X` surprise 12 — one resolver).
- Replace `model/adapter.ts` and `model/scripted.ts` with the real contract: add `packages/spec/src/data/execution-result.ts` whole (or the extractions already present) and EXTRACT `LanguageModelAdapter` and the `StreamAccumulatorView` types from `packages/model/src/language-model-adapter.ts` if import-free — read the file first; if it is not import-free, the kernel keeps its `ModelAdapter` **as a declared subset of `LanguageModelAdapter`** with a type-level assertion that the real adapter satisfies it, and the verdict names the gap. Inventory finding 1.1 says the model package is zero-Effect; prove or disprove it with a grep and record the answer.

## 4. The page and the verdict

- `tools/kernel/page/`: served like the atlas (`node serve.mjs`, port 4748). Three views, data generated from the tree, not hand-written: **Nouns** (the six verbs and what each harness derives — read from the `Scope` type and the harness constructors); **A run** (the journal of one drive from the test fixtures: operations as a tree, steps memoized vs run, asks raised/answered, the lease timeline); **Specs** (TLC results and the property tests, read from `specs/` output). No source code is served; file paths are shown as text.
- `tools/kernel/VERDICT.md`, written last, answering the charter's question in its own words: did the five interfaces (now the six verbs) carry the loop; what the kernel is (LOC per directory, tests, TLC); what it carries from the inventory and what it drops, by reference to `kernel-inventory.md` statuses; the three TLC-found design corrections (children in a Set, revision fence, finalizer owner) and the one accepted special case (render on memo hit); the smells left (per-chunk entry rewrite, inbox answer cache, uncancelled expiry entries); what the spec-neutralization PR would contain if the verdict is yes (the 39 signatures, by file); what the loop-executor strangler would touch first; and what remains undecided for Ryan (the inventory's §7). Honest about confidence per claim.

## Rules (unchanged)

Everything under `tools/kernel/`; nothing under `packages/`; no publish; no Knowify; no
`git add`/`commit`/`stash`/revert — nothing is committed in this phase by instruction. No `effect`
import; `types/spec/` generated only; test-first; `pnpm check` and `pnpm tla` green; `oxfmt` clean.
LOC: part 1 may _reduce_ LOC (deleting `Owner.child`, `HarnessParent`); part 2 adds ≤ 150 outside
the copied errors; part 3 adds tests only; part 4 is tooling, uncounted. Over 2× on part 2 is a
kill point.

## Kill-point watch

Does `Scope` make any harness simpler, or is it a wrapper around the same five fields? (If no
harness constructor shrinks, say so.) Does adopting the v2 error module force any kernel shape to
change? Does the real `LanguageModelAdapter` fit the drive's `streamModel` without an adapter
layer? Any of these is a finding, not a failure; the verdict records it.
