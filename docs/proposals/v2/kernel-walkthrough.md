# Kernel walkthrough — proposed APIs, structures, internals

**Status: SKETCH** — 2026-10-05. Code is illustrative TypeScript: shapes and
semantics are the proposal, names are first drafts, nothing here compiles yet.
Node 24 primitives only (`using`, `AsyncDisposableStack`, `AbortSignal`,
`AsyncLocalStorage`, Web Streams). No Effect. Spec types (ContentBlock, Usage,
Store, model adapters) reused as they are.

Reading order: what an adopter writes → what the kernel is made of → how the
loop runs → the examples that matter (ask, crash, sub-agent, extension,
connector).

---

## 1. What an adopter writes

### 1.1 The 90% agent — sync, plain

```ts
import { agent, system, timeline, knobs, tool, createTool } from "agentick";

const Weather = createTool({
  name: "weather",
  description: "Current weather for a city",
  input: z.object({ city: z.string() }),
  replay: "safe", // re-run freely after a crash; the default is "unsafe"
  handler: async ({ city }, ctx) => fetchWeather(city, ctx.signal),
});

export const Assistant = agent((ctx) => [
  system(`You help ${ctx.session.metadata.userName}.`),
  timeline(),
  tool(Weather),
  knobs(),
]);
```

`agent(fn)` is a compiler: `(ctx) => IR`. Sync functions run inside the pass;
`async` functions are leaves (see §5.1). The same `ctx` reaches tool handlers.

### 1.2 Hosting it

```ts
import { createApp, memoryStores } from "agentick";

const app = createApp(Assistant, {
  model: anthropic("claude-opus-5-5"),
  stores: memoryStores(), // Store protocol unchanged; swap for your adapters
});

const session = await app.sessions.open({ id: "s1", principal: "7:32728" });
const turn = await session.send({ messages: "Weather in Oslo?" });
for await (const event of turn.events) render(event); // streaming, always
const result = await turn.result;
```

### 1.3 Interceptors — one descriptor, three faces

```ts
import { Tool, Execution, proceed, veto } from "agentick";

app.guard(Tool.Dispatch, (input, ctx) =>
  ctx.actor === undefined || ctx.actor === ctx.principal
    ? proceed
    : veto("a non-owner turn may speak, not act"),
);

app.use(Tool.Dispatch, async (input, ctx, next) => {
  const started = performance.now();
  const out = await next(input);
  ctx.metrics.histogram("tool.ms", performance.now() - started, { tool: input.name });
  return out;
});

session.hook(Execution.End, (input, ctx) => audit.record(ctx.execution.id, input.outcome));
```

Every operation takes exactly one input record. Middleware is `(input, ctx,
next)`; a guard is `(input, ctx) → Verdict` and is typed so it cannot
transform; a hook is middleware on a lifecycle operation. App-level composes
outside session-level.

### 1.4 Rungs — progressive disclosure

```ts
agent((ctx) => nodes);                       // sync: inside the pass
agent(async (ctx) => { await …; return nodes }); // async leaf: ctx.* calls are owned, the rest is yours
agent({ render, onTickEnd, … });             // the full compiler contract when you need the hooks
```

---

## 2. What the kernel is made of

Fourteen names in four groups. Everything else is derived.

| group       | nouns                                                                                       |
| ----------- | ------------------------------------------------------------------------------------------- |
| runtime     | `Operation` (descriptor), `Procedure` (a call), `Owner` (a lifetime), `Context` (the trunk) |
| actor       | `Harness` (inbox + state + operations + owner), `Message`, `Inbox`, `Bus`, `Journal`        |
| durable     | `Store`, `Execution`, `Task`, `Session`                                                     |
| application | `Compiler` (→ IR), `Timeline` (the log's projection)                                        |

### 2.1 Operation — a named, typed message

```ts
export interface Operation<I, O> {
  readonly name: string; // "tool:dispatch" — journal key, wire key, telemetry key
  readonly input: Schema<I>;
  readonly output: Schema<O>;
  readonly boundary: "always" | "child" | "auto" | "none"; // does invoking it open an Execution?
  readonly replay: "safe" | "unsafe"; // on re-drive: run again, or memoized
}

export function operation<I, O>(
  name: string,
  spec: {
    input: Schema<I>;
    output: Schema<O>;
    boundary?: Operation<I, O>["boundary"];
    replay?: Operation<I, O>["replay"];
  },
): Operation<I, O> {
  return Object.freeze({ name, boundary: "none", replay: "unsafe", ...spec });
}

// The built-ins are values, exported, augment-free:
export const Tool = {
  Dispatch: operation("tool:dispatch", {
    input: DispatchInput,
    output: DispatchOutput,
    boundary: "auto",
  }),
  Confirm: operation("tool:confirm", { input: ConfirmInput, output: Verdict }),
};
export const Execution = {
  Start: operation("execution:start", { input: ExecutionRef, output: Unit, boundary: "always" }),
  Tick: operation("execution:tick", { input: TickInput, output: TickResult }),
  End: operation("execution:end", { input: ExecutionEnd, output: Unit }),
};
```

The descriptor is the single source: the string is what the journal and the
wire see; the type is what `use`/`guard`/`hook` see. Declaring a new operation
is creating a descriptor.

### 2.2 Owner — a lifetime, lexically

```ts
export class Owner implements AsyncDisposable {
  readonly #stack = new AsyncDisposableStack();
  readonly #abort: AbortController;
  readonly #inflight = new InFlight();
  readonly label: string;

  constructor(label: string, parentSignal?: AbortSignal) {
    this.label = label;
    this.#abort = new AbortController();
    parentSignal?.addEventListener("abort", () => this.#abort.abort(parentSignal.reason), {
      once: true,
    });
  }
  get signal() {
    return this.#abort.signal;
  }

  /** A resource released when this owner closes (LIFO). */
  use<T extends AsyncDisposable | Disposable>(resource: T): T {
    return this.#stack.use(resource);
  }
  defer(release: () => void | Promise<void>) {
    this.#stack.defer(release);
  }

  /** Work this owner waits for before releasing resources. */
  run<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.signal.aborted) throw new OwnerClosed(this.label);
    return this.#inflight.track(fn(this.signal));
  }
  child(label: string): Owner {
    return this.use(new Owner(label, this.signal));
  }

  async [Symbol.asyncDispose]() {
    this.#abort.abort(new OwnerClosed(this.label)); // 1. cancel: reaches every await that took the signal
    const unsettled = await this.#inflight.settled(GRACE_MS); // 2. wait: in-flight work finishes or is abandoned
    if (unsettled > 0) this.#onFailure?.({ kind: "unsettled", count: unsettled });
    await this.#stack.disposeAsync(); // 3. release: children first, then resources
  }
}
```

`InFlight` is a counter with a settle promise (~40 lines). `Nursery` is an
`Owner` that `spawn`s children and, on dispose, aborts-then-awaits them if the
block threw, awaits-then-releases if it didn't. That is the entire
structured-concurrency runtime.

### 2.3 Context — the explicit trunk

```ts
export interface Context {
  readonly owner: Owner;
  readonly signal: AbortSignal;
  readonly op: { readonly id: string; readonly name: string; readonly parentId?: string };
  readonly execution?: { readonly id: string; readonly sessionId: string; readonly tick: number };
  readonly session?: SessionRef;
  readonly principal?: string; // sub — whose credentials
  readonly actor?: string; // act — who started this turn
  readonly journal: Journal;
  readonly bus: Bus;
  readonly log: Log;
  readonly trace: Tracer;
  readonly metrics: Metrics;
  /** Slots extensions contribute (state, tasks, elicit, sandbox, …). */
  readonly [slot: symbol]: unknown;
}

const current = new AsyncLocalStorage<Context>();
export const Context = {
  current: () => current.getStore(), // only for auto-parenting; never load-bearing
  run: <T>(ctx: Context, fn: () => Promise<T>) => current.run(ctx, fn),
  child: (parent: Context, patch: Partial<Context>) => Object.freeze({ ...parent, ...patch }),
};
```

Frozen records. A child context is a new frozen record, never a mutation.
Handlers receive `ctx` explicitly; ALS only tells a nested procedure who its
parent operation is.

### 2.4 Procedure — invoking an operation

```ts
export function procedure<I, O>(
  op: Operation<I, O>,
  handler: (input: I, ctx: Context) => Promise<O>,
  chain: Middleware<I, O>[] = [],
): Procedure<I, O> {
  const call = async (input: I, parent: Context): Promise<O> => {
    const validated = op.input.parse(input);
    const ctx = Context.child(parent, {
      op: { id: opId(), name: op.name, parentId: parent.op?.id },
    });
    const record = ctx.journal.start(ctx.op, digest(validated));
    try {
      const out = await Context.run(ctx, () =>
        ctx.owner.run(() => runChain(chain, validated, ctx, (i) => handler(i, ctx))),
      );
      ctx.journal.end(record, { outcome: "succeeded" });
      return out;
    } catch (cause) {
      ctx.journal.end(record, { outcome: ctx.signal.aborted ? "interrupted" : "failed", cause });
      throw cause;
    }
  };
  return Object.assign(call, {
    op,
    use: (mw: Middleware<I, O>) => procedure(op, handler, [...chain, mw]),
  });
}

type Middleware<I, O> = (input: I, ctx: Context, next: (input: I) => Promise<O>) => Promise<O>;
type Guard<I> = (input: I, ctx: Context) => Verdict | Promise<Verdict>;
const asMiddleware =
  <I, O>(g: Guard<I>): Middleware<I, O> =>
  async (i, ctx, next) => {
    const v = await g(i, ctx);
    if (v.kind === "veto") throw new Vetoed(v.reason, v.code);
    return next(i);
  };
```

One journal record per invocation, parented by `ctx.op`. Middleware is
immutable composition. A guard is a middleware that may only veto.

### 2.5 Harness — the actor

```ts
export abstract class Harness implements AsyncDisposable {
  readonly address: Address; // "session:s1", "gateway:g1/connectors"
  readonly owner: Owner;
  readonly #inbox: Inbox;
  readonly #ops = new Map<string, Procedure<any, any>>();
  readonly #registry: InterceptorRegistry; // use/guard/hook by op name, walked outward

  constructor(
    address: Address,
    parent: { owner: Owner; registry: InterceptorRegistry; substrate: Substrate },
  ) {
    this.address = address;
    this.owner = parent.owner.child(address);
    this.#registry = parent.registry.child();
    this.#inbox = parent.substrate.inbox.open(address, (m) => this.#dispatch(m));
    this.owner.use(this.#inbox);
  }

  /** Define what this harness answers. The procedure's chain is static + registry at call time. */
  protected define<I, O>(op: Operation<I, O>, handler: (input: I, ctx: Context) => Promise<O>) {
    const proc = procedure(op, handler).use((i, ctx, next) =>
      runChain(this.#registry.chainFor(op.name), i, ctx, next),
    );
    this.#ops.set(op.name, proc);
    return (input: I, ctx: Context) => proc(input, ctx);
  }

  use<I, O>(op: Operation<I, O>, mw: Middleware<I, O>) {
    this.#registry.use(op.name, mw);
    return this;
  }
  guard<I>(op: Operation<I, unknown>, g: Guard<I>) {
    this.#registry.use(op.name, asMiddleware(g));
    return this;
  }
  hook = this.use;

  /** The one door: a message is an operation invocation addressed to this harness. */
  async #dispatch(m: Message) {
    const proc = this.#ops.get(m.op);
    if (!proc) return m.reject(new UnknownOperation(this.address, m.op));
    try {
      m.resolve(await proc(m.input, m.ctx));
    } catch (e) {
      m.reject(e);
    }
  }

  async [Symbol.asyncDispose]() {
    await this.owner[Symbol.asyncDispose]();
  }
}
```

Sending to a harness is `substrate.inbox.deliver(address, message)`; the
harness owns its reactions; the journal records what it did. Addresses are
location-transparent — a non-local address forwards to the host holding the
lease.

### 2.6 Substrate — inbox, bus, journal

```ts
export interface Substrate {
  readonly inbox: {
    open(address: Address, handle: (m: Message) => void): Inbox;
    deliver(address: Address, m: Message): void;
  };
  readonly bus: Bus; // typed events out: `bus.publish(Event, payload)`, `bus.subscribe(Event, fn)` → Disposable
  readonly journal: Journal; // append-only operation records; the audit, not the checkpoint
}
```

The journal is for observability and audit. Checkpoints are store writes (§3).
The two are deliberately not the same object: event-sourcing is a Store
someone may implement, not the ground.

---

## 3. Durable shapes

```ts
export interface ExecutionRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly status: "running" | "input_required" | "completed" | "failed" | "interrupted";
  readonly actor?: string;
  readonly tick: number;
  readonly steps: Record<string, StepResult>;   // memoized by deterministic step id
  readonly lease?: { host: string; until: number };
}

export interface SessionRecord { id; principal; metadata; currentExecutionId?; … } // as today
export interface TaskRecord   { id; sessionId; status: TaskStatus; executionId?; … } // agentick/MCP Task, as today
```

The timeline is the log (as today); `ExecutionRecord.steps` is the resume
index. A step is written the moment its result exists.

```ts
/** Memoize-and-re-drive. The only durability mechanism. */
async function step<T>(
  ctx: Context,
  exec: ExecutionHandle,
  id: string,
  replay: "safe" | "unsafe",
  fn: () => Promise<T>,
): Promise<T> {
  const hit = exec.record.steps[id];
  if (hit) return hit.value as T; // re-drive: already happened
  if (exec.resumed && replay === "unsafe" && exec.wasInFlight(id)) {
    throw new InterruptedStep(id); // the model is told; nothing re-runs
  }
  const value = await fn();
  await exec.commit(id, { value, at: Date.now() }); // checkpoint before anything observes it
  return value;
}
```

---

## 4. The loop

```ts
export async function runExecution(host: Host, exec: ExecutionHandle, compiler: Compiler) {
  await using owner = host.owner.child(`execution:${exec.id}`);
  const ctx = host.context({ owner, execution: exec.ref, actor: exec.record.actor });

  await hooks(Execution.Start)(exec.ref, ctx);

  for (let tick = exec.record.tick; ; tick++) {
    await exec.commit("tick", tick);

    // 1. render → collect → fixpoint (reads tracked; post-collection steps may write)
    const ir = await step(ctx, exec, `render:${tick}`, "safe", () => renderFixpoint(ctx, compiler));

    // 2. model — streaming is the only mode; the stream is a child of this owner
    const output = await step(ctx, exec, `model:${tick}`, "safe", async () => {
      const stream = await ctx.models.stream(ir, owner.signal);
      return exec.timeline.appendStreaming(stream); // chunks persisted verbatim as they arrive
    });

    // 3. tools — parallel under a nursery; each dispatch is its own step
    const calls = toolCalls(output);
    if (calls.length) {
      await using tools = new Nursery(owner, "tools");
      await Promise.all(
        calls.map((call) =>
          tools
            .spawn(() =>
              step(ctx, exec, `tool:${tick}:${call.id}`, call.tool.replay, () =>
                dispatch(Tool.Dispatch)(call, ctx),
              ),
            )
            .then((result) => exec.timeline.appendToolResult(call, result)),
        ),
      );
    }

    // 4. an ask ends the execution; the answer starts the next one
    if (exec.pendingAsk) {
      await exec.end("input_required");
      return;
    }

    // 5. continue?
    const decision = await hooks(Execution.Tick)({ tick, output }, ctx);
    if (decision.stop) break;
  }
  await exec.end("completed");
  await hooks(Execution.End)({ outcome: "completed" }, ctx);
}
```

Leaving the block disposes the owner: the model stream is cancelled if still
open, in-flight tool handlers get the grace period, resources release LIFO.
Nothing about the execution is in memory afterwards.

### 4.1 Render fixpoint

```ts
async function renderFixpoint(ctx: Context, compiler: Compiler): Promise<IR> {
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const reads = new ReadSet();
    const ir = await compiler.render(ctx.withReadTracking(reads));
    const collected = collect(ir); // declarations commit after render
    const writes = await postCollection(ctx, collected); // compaction, budget trim, …
    if (!writes.intersects(reads)) return collected.ir;
  }
  throw new RenderDidNotConverge();
}
```

Monotone post-collection steps (compaction shrinks, trim shrinks) plus the pass
cap make termination a provable property.

---

## 5. Compilers

```ts
export interface Compiler {
  render(ctx: Context): IR | Promise<IR>;
}
export const agent = (fn: (ctx: Context) => IR | Promise<IR>): Compiler => ({ render: fn });
```

A React/Solid/Vue/Angular compiler is the same contract with the framework's
one-shot renderer inside: mount → read host tree → unmount, per tick. The tree
never outlives a tick; state lives in stores.

### 5.1 The leaf boundary (async bodies)

```ts
render: (ctx) => Context.run(ctx, async () => {
  const todos = await ctx.state.get("todos");   // ctx.* → owner.run → owned, cancellable, traced
  const extra = await fetch(url);               // yours: not owned; takes ctx.signal if you pass it
  return [system(…), timeline(), …];
}),
```

Everything through `ctx` is in the owner tree; everything else is the body's
own. The rule is stated once, and it's the same for tool handlers.

---

## 6. Examples that matter

### 6.1 A tool asks a human

```ts
const Approve = createTool({
  name: "approve_quote",
  input: z.object({ quoteId: z.string() }),
  handler: async ({ quoteId }, ctx) => {
    const answer = await ctx.elicit.form({ title: "Approve?", schema: YesNo });
    return answer.approved ? `Quote ${quoteId} sent.` : "Not sent.";
  },
});
```

Internally `ctx.elicit.form` writes the ask as a keyed step (`ask:<tick>:<callId>`),
sets `exec.pendingAsk`, and returns a _rejection_ that unwinds the handler —
the execution ends `input_required` (§4 step 4). The answer arrives as a
message to the session's inbox (`Session.Answer`), is committed into the same
step id, and a new execution starts at the same tick; on re-drive the tool's
step finds the answer memoized and returns it. The handler author wrote one
`await`. Days may pass in between; nothing was parked in memory.

### 6.2 Crash mid-tool, resume on another host

```
host A: tick 7 → model done → tool:7:c1 (send_sms, replay: "unsafe") in flight → process dies
host B: lease expires → hydrate(session) → runExecution(resumed)
        render:7  memoized → skip
        model:7   memoized → skip
        tool:7:c1 no result, was in flight, unsafe → InterruptedStep → model is told
        tool:7:c2 (weather, replay: "safe") → re-runs
        continues at tick 8
```

### 6.3 A sub-agent, as a Task

```ts
const Research = createTool({
  name: "research",
  input: z.object({ topic: z.string() }),
  handler: async ({ topic }, ctx) => {
    const task = await ctx.tasks.spawn(Researcher, { messages: topic }); // a Task record; its body is a child session's Execution
    return task.ref; // the loop does not block; ADR 115
  },
});
```

`Task` here is agentick's (background, MCP-projected). Its _body_ is an
`Execution` on a child session, with its own owner under the parent task's
owner, its own checkpoints. The parent wakes when the task completes (a message
to its inbox).

### 6.4 An extension adds an operation, a ctx slot and a hook

```ts
export const Memory = {
  Recall: operation("memory:recall", { input: RecallInput, output: RecallOutput }),
};
export const withMemory = (store: MemoryStore) =>
  extension({
    install(host) {
      host.define(Memory.Recall, (input, ctx) =>
        store.search(ctx.session!.id, input.query, ctx.signal),
      );
      host.provide(memorySlot, (ctx) => ({
        recall: (q: string) => host.call(Memory.Recall, { query: q }, ctx),
      }));
      host.hook(Execution.End, (input, ctx) => store.index(ctx.session!.id, input.outcome));
    },
  });
// adopter
createApp(Assistant, { extensions: [withMemory(pg)] });
// handler
handler: async (input, ctx) => (await ctx.memory.recall(input.q)).join("\n");
```

No module augmentation for the operation; the slot type is declared once by
the extension and inferred on `ctx`.

### 6.5 A connector — the one door

```ts
export const telegram = (token: string) =>
  defineConnector({
    name: "telegram",
    start(ctx) {
      const bot = new Bot(token);
      bot.on("message", (m) =>
        ctx.inbound({ sessionId: `tg:${m.chat.id}`, messages: m.text, wake: true }),
      );
      void bot.start();
      ctx.owner.defer(() => bot.stop()); // `using`-style teardown
    },
    deliver: ({ sessionId, response }) => bot.api.sendMessage(chatOf(sessionId), response),
  });
```

`ctx.inbound` is `inbox.deliver("session:<id>", Session.Receive, …)`. The web
client's `session/send` is the same message from a different connector; a
relay is a connector whose source is a tool call. Admission (`guard(Session.Receive, …)`)
is written once and applies to every medium.

### 6.6 Hosting — stateless workers

```ts
const host = await Host.start({ id: hostname(), stores, lease: redisLease });
host.on(Session.Receive, async (address, m) => {
  const session = await host.hydrate(address); // lease or forward
  await session.deliver(m);
});
process.on("SIGTERM", () => host[Symbol.asyncDispose]()); // every owner closes, LIFO, with grace
```

---

## 7. What is proven, and how

| property                                                                   | where                                  | tool                                                                                               |
| -------------------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------- |
| nothing outlives its owner; close terminates                               | `Owner`, `Nursery`                     | TLA+ model of owner tree + InFlight; type-level `using` discipline; lint on disposable acquisition |
| a side effect runs at most once across crash / re-drive, and never skipped | `step()`, leases                       | TLA+ (two hosts, one lease, crash at any step)                                                     |
| one door: every message passes the same admission                          | `Harness.#dispatch`, `Session.Receive` | types (no other entry) + conformance                                                               |
| render terminates                                                          | `renderFixpoint`                       | TLA+ with monotone post-collection; pass cap                                                       |
| an ask never loses its answer                                              | `ask:` steps, `Session.Answer`         | TLA+                                                                                               |

Open: `AsyncContext` (TC39) replaces ALS when it lands — same semantics, no
design change. Generators appear only as async streams. Effect appears nowhere.
