# 116 — A code execution can be suspended to state and resumed elsewhere

Status: PROPOSED · 2026-12-12 · Extends `@agentick/code` (docs/proposals/v2/code.md). First engine: `@agentick/code-psychoscript`.

A program the model wrote calls a binding that cannot answer yet — a question to the user, an approval, a job that runs for hours. Holding the process until it answers is a residency decision, and a short one. The program has to outlive it: stop where it is, become data, and continue later, possibly in another process, with the answer.

A native JavaScript stack cannot be serialized, so this is an ENGINE property. psychoscript has it: its VM saves a run to JSON and resumes it in a fresh runtime of the same build. This ADR decides how `@agentick/code` exposes that without naming the engine, and the seam a parked tool call uses.

## What a suspended execution is

An execution waiting on named binding calls, with engine-owned state. Three things, and only three:

- **state** — opaque, owned by the engine that wrote it, meaningful to that engine's build alone;
- **what it waits on** — the binding calls in flight when it stopped, each with a key that stays the same across resumes and the data its start produced;
- **its budgets** — a ceiling bounds the execution, not the process holding it, so they travel inside the state.

"Ask", "approval" and "parked" are words for a caller's use of this; none of them appears in the contract.

## Prior art, and why snapshot rather than replay

- **Journal and replay** (Temporal, DBOS, ADR 109's memoize-and-re-drive). Re-run the program from the top and answer every completed call from the journal by a stable key. That needs a deterministic program and a stable key for every call across the code membrane: ADR 109's open residual (`host:${generateId()}` inside `code:execute`). A model-written program reads `Date.now()` and `Math.random()` freely, so replay would diverge and nothing would detect it.
- **Continuation snapshot** (psychoscript, and Smalltalk images and Stackless pickling before it). Save the VM: heap, frames, pending promises, host calls in flight. Nothing re-runs, so determinism is not needed: a completed call's answer is a value in the heap.
- **Durable promise** (Restate's awakeables). A call that starts work, records a handle as JSON, and is resolved from outside by that handle. This is the right shape for one binding call: the start records the question; the answer arrives later and is matched by key.

Snapshot for the program and a durable promise for the call. What it costs is build pinning, below.

## Decisions

### 1. `suspends` is a capability, held to account

`CodeCapabilities.suspends: boolean`. The honest-tiering rule applies unchanged. `code-host` and `code-secure-exec` declare `false`, and the harness refuses `suspend` / `resume` on them with `CodeSuspendUnsupported` before touching the provider. An engine declaring `true` must pass the suspension cases of `runCodeConformance`, which run only for it.

### 2. One new binding form: durable

```ts
durableBinding({
  start: (input, call) => Promise<Data>, // once per call; Data is JSON, kept in the state
  wait: (data, call) => Promise<unknown>, // runs after start, and again after every resume
  cancel?: (data, call) => Promise<void>, // the execution ended with the call still pending
});
// call: { key, signal } — key stable across resumes; signal fires on abort, end or suspend
```

psychoscript distinguishes three call kinds when interrupted: a plain call, which cannot be repeated and blocks a suspend; an idempotent one, which is cut and re-run; and a durable one. Only durable is added. **Idempotent is derived from it:** `durableBinding({ start: (input) => input, wait: run })` is a call whose work may run twice, and a second form would be the same thing named twice. A plain `CodeBinding` stays plain: a suspend while one is in flight is refused.

On an engine that does not suspend, `flattenBindings` lowers a durable binding to `start` then `wait` inline, so one binding set runs on every engine. `cancel` never runs there. A durable binding is a leaf, so the audit record names it by its dotted path, as it names any other.

### 3. The caller requests a suspend with a method on the context

```ts
context.suspend(): Promise<void>
```

It resolves once the execution in flight has settled, normally as `suspended`; its result arrives through `execute` as before. With nothing running, it resolves at once. It rejects with `CodeSuspendRefused { inFlight: [{ binding, key }] }` when a plain call is in flight or the state cannot be saved, and the execution goes on.

It is a method and not a second signal on `execute`, because a suspend can be refused and abort cannot. A signal travels one way: a refusal would be invisible, and the caller could not tell "it is saved" from "it is still running" before it gives up the process. psychoscript's `program.suspend()` has the same shape for the same reason.

It sits on the context because the context is what serializes executions, so "the execution in flight" is unambiguous there. The one-shot `code.execute` cannot be suspended: a program you may park needs a handle to hold.

### 4. `suspended` is an outcome

```ts
interface CodeSuspended extends CodeOutput {
  readonly outcome: "suspended";
  readonly state: CodeSuspendedState;
  readonly waitingOn: readonly CodePendingCall[];
}
type CodeSuspendedState = CodeEngineState | CodeStateReference; // see §7
interface CodeEngineState {
  readonly engine: string; // capabilities.name of the writer
  readonly data: string; // opaque, JSON-safe
}
interface CodePendingCall {
  readonly binding: string; // dotted path, as in the audit record
  readonly key: string; // the call's key; stable across resumes
  readonly data: unknown; // what start returned
}
```

Abort is a rejection because a stopped program answered nothing. A suspension is different: the caller asked for it and must act on what it carries (store it), as a caller reads `limit` off `budget-exceeded`. It also passes through the journal as the `code:execute` terminal.

`data` is a string rather than bytes. The outcome is journaled and stored, and every journal, wire and column it passes through speaks JSON. A `Uint8Array` there serializes as an object of indices. psychoscript's bytes are UTF-8 JSON, so the string loses nothing.

`waitingOn` is empty when the program stopped between calls (a busy loop). It still resumes.

### 5. Resume is its own journaled command

```ts
context.resume(state): Promise<CodeExecuteResult>
fx.resume({ contextId, state })
```

The caller opens a context with the same binding names and resumes into it. A resumed run executes code, so it rides `code:resume`, with input `{ contextId, state, stateHash, bindings }`. That makes it journaled and vetoable by `guard({ codeResume })`. A guard on `codeExecute` sees only programs as written, so a policy that must cover continuations registers both. Function bindings come from the resuming context. Value bindings and budgets come from the state: what the program saw when it stopped, and what it may still spend. timeMs is the active time summed across every resume, and a resume cannot raise it.

### 6. Build pinning becomes a typed error, never a crash

A psychoscript state names the build that wrote it (a hash of format, opcodes, prelude, codecs and built-ins) and the names of the host globals it ran with. So a state does not survive:

- a psychoscript upgrade (the package is pinned exactly for that reason, and a bump retires every parked state);
- a change to the names it can **call**.

The engine splits bindings so that only what is callable is a host global. Data (a value, or a namespace holding only values) becomes a psychoscript program binding; it belongs to the run, travels in the state, and is pinned by nothing. A namespace whose leaves are all functions becomes psychoscript's lazy `Host.namespace`, which resolves at call time and keeps no members in the state. So data added or removed, and a tool added under `tools.*`, leave a parked program resumable. A tool removed from `tools.*` fails at its call, as an error the program can catch. A top-level function renamed, added or removed is refused, and so is any change to a namespace that mixes calls with data.

Every such failure on `resume` rejects with a `CodeError` the caller turns into a result, such as "this was paused across an upgrade; run it again":

| Error                    | When                                                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------- |
| `CodeStateIncompatible`  | another engine, another build, other callable binding names                                   |
| `CodeStateMalformed`     | not a state this engine can read at all                                                       |
| `CodeStateUnavailable`   | a store reference whose state is missing or not the one it names (§7)                         |
| `CodeSuspendRefused`     | `suspend` with a plain call in flight, or a state that cannot save or is over `maxStateBytes` |
| `CodeSuspendUnsupported` | `suspend` / `resume` on an engine declaring `suspends: false`                                 |

### 7. Where a state lives is the developer's choice; the journal is the default

```ts
defineCode({ runtime, stateStore }); // or withCode({ …, stateStore })

interface CodeStateStore {
  put(state: CodeEngineState, meta: CodeStateMeta): Promise<string>; // answers a ref
  get(reference: CodeStateReference): Promise<CodeEngineState>; // rejects when there is none
}
interface CodeStateMeta {
  readonly stateHash: string;
  readonly contextId: string;
  readonly waitingOn: readonly CodePendingCall[];
}
interface CodeStateReference {
  readonly engine: string;
  readonly ref: string;
  readonly stateHash: string;
}
```

This is the claim-check pattern: a payload too large or too sensitive for the message channel goes to a store, and a claim travels in its place.

- **No store.** The state rides the journal whole, in the `code:execute` terminal and the `code:resume` input. This is the behaviour of §§4–5, unchanged.
- **With a store.** The harness puts the state inside the `code:execute` command body, after normalization, and returns `{ engine, ref, stateHash }` in its place. The terminal the journal records is therefore the reference, and so is the `state` the caller holds. `code:resume` journals the reference and its hash, and its body reads the state back through `get` before the provider sees it.

The caller's type is the union `CodeSuspendedState`, and either arm resumes, so the parked tool call stores what it got without knowing which. Providers only ever see `CodeEngineState`.

The store sits on the definition beside `runtime`, not per context. Where states live is a deployment decision, as stable as the engine, and a store chosen per call would let two resumes of one program disagree about where to look.

The harness computes `stateHash` and checks it on the way back. A store answers with whatever reference it likes, and integrity does not depend on it. A store that hands back other bytes is caught, which also makes a tampered stored state detectable as long as the reference itself came from somewhere trusted.

`CodeStateUnavailable { ref, reason: "missing" | "mismatch" }` is new, and is not `CodeStateMalformed`. Malformed is an engine's verdict on bytes it was given. Here no engine has seen anything and the state may be intact: the fault is retention or integrity at the store, which is a different owner with a different remedy. A reference with no store configured is `missing`.

A `put` that fails leaves the state inline in the result and logs a warning. The engine has already stopped the run, so failing the execution would lose a parked program over a storage outage, the one outcome a caller cannot recover from. The journal is where the state would have gone without a store.

**Size is capped by the engine, not the store.** psychoscript's `suspend({ maxBytes })` is the engine option `maxStateBytes`. A larger state refuses the suspend as `CodeSuspendRefused` with nothing in `inFlight`, and the run goes on. It is an engine option because it bounds what the engine will serialize, and only the engine knows the size before serializing. The conformance case runs when a probe supplies `makeRuntimeWithStateCeiling`.

## The seam with a parked tool call

The parked tool call owns residency, storage and the answer. This package owns the program. They meet at four types, `CodeSuspended`, `CodeSuspendedState` (the state or a store reference, §7), `CodePendingCall` and `CodeDurableBinding`, and three calls:

1. The code-mode tool opens a context whose bindings include a durable one, for example `tools.ask_user`. Its `start` files the question under `call.key` and returns `{ questionId }`. Its `wait` resolves when that question is answered and honors `call.signal`.
2. When residency ends, the parker calls `context.suspend()`. The tool's `context.execute` settles as `suspended`, and the tool returns that up as its parked result: `state` to store, and `waitingOn` to say which question it waits for and to match the answer by key.
3. When the answer arrives, the tool rebuilds the same binding names, with an `ask_user` whose `wait` returns the stored answer for that key, opens a context, and calls `context.resume(state)`. The result is the program's final outcome, or `suspended` again if it asks a second question. A `CodeStateIncompatible` or `CodeStateMalformed` becomes a tool result telling the model to run the program again.

The engine's `call.key` is stable across resumes. That also closes ADR 109's residual for programs on this engine: a create issued from inside a durable binding has a key to deduplicate by.

## Consequences and limits

- **Time keeps running while the program waits in memory.** psychoscript counts active time, and a program awaiting a binding is active, so an answer awaited in memory spends `timeMs`, and parked time does not. A caller that waits on people suspends early or sets no `timeMs`.
- **State size is the heap.** About 6 KB for a trivial program, plus about 110 bytes per small object held. 10,000 rows held across a suspend is about 1 MB. `maxStateBytes` caps it, and a store keeps it out of the journal (§7).
- **No memory ceiling.** psychoscript enforces none, so `memoryMb` is not declared.
- **Values freeze at suspend.** A resumed program sees the value bindings it started with. A caller that needs fresh data gives the program a function binding to fetch it.
