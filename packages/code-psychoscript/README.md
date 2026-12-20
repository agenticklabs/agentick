# @agentick/code-psychoscript

**Run the model's code on an interpreter that can stop halfway and pick up later.** This is the [psychoscript](https://github.com/anomalyco/psychoscript) runtime for [@agentick/code](../code). A program is compiled to bytecode and run on psychoscript's VM, which has no file system, no network, no process, no timers and no module loader: the bindings you inject are the only way out. Because the VM owns the whole stack, a run in flight can be **saved as data and resumed** in another runtime, in this process or another, days later.

It is the third sibling on the [`Runtime`](../code) contract. [@agentick/code-host](../code-host) contains by confinement (an OS jail around a subprocess). [@agentick/code-secure-exec](../code-secure-exec) contains by construction (a V8 isolate with nothing in it). This one contains by construction too, but in an interpreter written in JavaScript, which is what makes suspension possible and is also its cost: it runs a subset of the language, more slowly.

> [!IMPORTANT]
> Containment here means the program cannot reach **out**. CPU is bounded by `timeMs` (a busy loop is stopped, not prevented). Memory is **not bounded at all**: psychoscript has no heap ceiling, so this engine does not declare `memoryMb`. A single regular-expression match runs on the host engine and cannot be interrupted, so a pathological pattern can run long.

## Install

```bash
npm install @agentick/code @agentick/code-psychoscript
```

Pure JavaScript, no native build. Requires **Node ≥ 24** (psychoscript's own floor). psychoscript is pinned to an exact version because a suspended state can only be resumed by the build that wrote it: an upgrade is a deliberate act that retires every state saved before it. See [What a state survives](#what-a-state-survives).

Subpaths: `/testing` (the JavaScript source vocabulary this provider is certified with).

## Quick start

```tsx
import { withCode } from "@agentick/code";
import { psychoscriptRuntime } from "@agentick/code-psychoscript";

const app = await createApp(<Agent />, {
  model,
  extensions: [withCode({ runtime: psychoscriptRuntime() })],
});

const session = await app.createSession();
const code = session.code!;

const result = await code.execute({
  source: `
    const rows = await tools.query({ table: "orders", since });
    const late = rows.filter((row) => row.shippedAt > row.dueAt);
    console.log(\`checked \${rows.length} orders\`);
    return { late: late.length, worst: late.at(-1) };
  `,
  bindings: {
    tools: { query: (input: unknown) => session.tools.dispatch("query", input) },
    since: "2026-01-01",
  },
  budgets: { timeMs: 5_000, outputBytes: 64_000 },
});
```

A program is an **async function body**, as on the other engines: `return` answers, top-level `await` is ordinary, every binding is a name already in scope. `return null` answers `null`; no `return` answers nothing (`no-value`).

`psychoscriptRuntime({ language: "typescript" })` erases type annotations, `interface`, `type`, `as`, `satisfies` and generics without checking them. TypeScript with runtime meaning (`enum`, parameter properties, decorators, `namespace` with values) is refused as a `SyntaxError` the program answers with.

## The language

Modern strict-mode JavaScript: `let`/`const`, destructuring, spread, arrow, async and generator functions, `for await`, classes with fields, getters and setters, `try`/`finally`, labels. Built-ins include `Object`, `Array`, `String`, `Number`, `BigInt`, `Math`, `JSON`, `Date`, `RegExp`, `Map`, `Set`, `Promise`, iterator helpers, `URL`, `URLSearchParams`, `TextEncoder`/`TextDecoder`, `atob`/`btoa`, `structuredClone`, typed arrays and `crypto.randomUUID`.

What a model tends to write that fails here, every one of them as an answer (`threw`) the model can read and correct, never as a crash:

| It writes                                          | What happens                                                                    |
| -------------------------------------------------- | ------------------------------------------------------------------------------- |
| `await new Promise((r) => setTimeout(r, 1000))`    | no timers: `setTimeout` is unknown. There is nothing to wait for but a binding. |
| `await new Promise(() => {})`                      | fails at once: psychoscript sees that nothing could ever settle it.             |
| `fetch(url)`, `process.env`, `require("fs")`       | unknown names; `require` binds only host globals, so `require("fs")` fails.     |
| `new Intl.NumberFormat()`                          | no `Intl`. `toLocaleString()` works, in the host's default locale.              |
| `class A { #secret }`, `static { … }`              | refused as a `SyntaxError`.                                                     |
| `function F() {}; new F()`                         | only classes can be constructed.                                                |
| `eval`, `new Function`, `with`, `Proxy`, `Reflect` | not available, by design.                                                       |
| `Symbol("x")`                                      | only the well-known symbols exist.                                              |
| `tools.map(items, (item) => …)`                    | a function cannot be handed to a binding: the call fails with a `TypeError`.    |
| `import` / `export`                                | the program is a function body; there is nothing to import.                     |

Values cross into and out of the program as JSON would copy them: a `Date` becomes its ISO string, a `Map` becomes `{}`, `undefined` members drop, a `BigInt` is refused.

## What it does — and does not — contain

**Removed by construction**, pinned by [a test](src/__tests__/engine.spec.ts) that runs each against the real VM: `process`, `fetch`, `setTimeout`, `setInterval`, `queueMicrotask`, `globalThis`, `eval`, `Intl`, the file system, the module system. The only names in scope are psychoscript's built-ins, your bindings, and a `console` that writes to the captured output, not to the host's stdout.

**Not removed**: CPU (bounded by `timeMs`), memory (not bounded), and regular-expression backtracking (not interruptible).

## Bindings

A binding lands one of two ways, split on whether the program can **call** it:

- **Data** — a value, or a namespace holding only values — is copied into the run as JSON and frozen. It belongs to the run, so a suspended state carries it.
- **Callables** are host functions. A namespace of callables is resolved lazily, member by member, when the program calls it; it lists its members to `Object.keys` and refuses assignment. A namespace that mixes calls with data is a frozen object.

Each call crosses as a copy: the program's argument out, your function's answer back. A binding that rejects reaches the program as an error it can `catch`, with your error's name, message and own properties. Its stack is the program's, so no host file path leaks to the model. Bind a `console` of your own and it replaces the engine's. `__agentick_write` is reserved.

## Budgets

| Budget        | Mechanism                                    | On overrun                                                       |
| ------------- | -------------------------------------------- | ---------------------------------------------------------------- |
| `timeMs`      | psychoscript's `timeoutMs`, between VM steps | `budget-exceeded`. Counts time spent awaiting a binding, too.    |
| `outputBytes` | the program's `console`, on the host side    | stdout and stderr cut at one combined ceiling; the answer stands |

psychoscript's own `maxOutputBytes` is not used: it cuts the returned value along with the logs, and a budget on narration must never cost the answer. `memoryMb` is not declared, and asking for it is `CodeBudgetUnsupported`.

`timeMs` is **active** time: it runs while the program computes and while it awaits a binding, and it stops while the run is suspended. It is summed across every resume, and a resume runs under the ceiling the execution started with, whatever the resuming context says.

## Suspending and resuming

This is the engine that declares `suspends: true`. The contract is [@agentick/code's](../code#suspending-a-program); here is what this engine adds to it.

```ts
const ask = durableBinding({
  start: async (question, call) => ({ id: await questions.file(call.key, question) }),
  wait: ({ id }, call) => questions.answered(id, call.signal),
});

const context = await code.createContext({ bindings: { tools: { ask } } });
const running = context.execute(source);
await context.suspend(); // when this process wants to let go
const result = await running; // outcome: "suspended", state, waitingOn
```

A durable binding is psychoscript's own durable function. `start` runs once; what it returns must be JSON (anything else fails the call), because the state keeps it. `wait` runs again on every resume with that data. `cancel` runs if the execution is aborted while the call waits. A plain binding is an async host call that cannot be cut off, so a suspend during one is refused with `CodeSuspendRefused`, and so is a suspend while a durable call's `start` is still running.

A run can also be suspended mid-computation, with no call in flight: `waitingOn` is empty and the resume picks up the loop where it stopped.

### What a state survives

A state is psychoscript's snapshot of the run as JSON text: the program, its heap, its frames, its pending calls, and the ledger this engine keeps on the run (budgets, output spent, durable calls waiting). It names the psychoscript build that wrote it and the names of the host globals it ran with, and refuses to resume under any other:

| Change between suspend and resume               | Resume                                        |
| ----------------------------------------------- | --------------------------------------------- |
| a psychoscript upgrade                          | `CodeStateIncompatible`                       |
| a top-level function added, removed or renamed  | `CodeStateIncompatible`                       |
| any change to a namespace mixing calls and data | `CodeStateIncompatible`                       |
| a tool added to a namespace of callables        | resumes                                       |
| a tool removed from a namespace of callables    | resumes; calling it fails in the program      |
| data bindings added, removed or changed         | resumes, with the data it had when it stopped |

A function binding's implementation can change freely: only names are pinned. Text that is not a state at all is `CodeStateMalformed`.

**Size.** A trivial run's state is about 6 KB. Everything the program holds is in it: about 110 bytes per small object, so 10,000 rows held across a suspend is about 1 MB. Drop what you do not need before the binding that may park, and set a ceiling:

```ts
psychoscriptRuntime({ maxStateBytes: 256_000 });
```

A suspend whose state would be larger is refused, as `CodeSuspendRefused` with nothing in `inFlight`, and the run goes on. The ceiling is the engine's because only the engine knows the size before it serializes. Where the state goes once saved is the harness's choice: the journal by default, or a [state store](../code#where-a-state-lives).

## When to use this

|                                       | `code-host` + `sandboxHost` | `code-secure-exec` | `code-psychoscript`  |
| ------------------------------------- | --------------------------- | ------------------ | -------------------- |
| Contains via                          | OS jail                     | V8 isolate         | interpreter          |
| Native build                          | no                          | yes (isolated-vm)  | **no**               |
| Language                              | all of JS/TS, plus a shell  | all of JS/TS       | a strict-mode subset |
| Memory ceiling                        | node only                   | yes                | **no**               |
| Speed                                 | native                      | native             | interpreted          |
| Suspend a run and resume it elsewhere | no                          | no                 | **yes**              |

Reach for it when a program may have to wait on something slow — a person, an approval, a long job — and the process holding it should not have to. For pure computation that never waits, `code-secure-exec` is faster and has a memory ceiling.

**Warm-up.** Importing psychoscript costs about 130 ms, and a process's first run about 20 ms; later short runs take well under a millisecond. On Bun, call psychoscript's `Runtime.warmup()` once at startup, or later programs can run several times slower; on Node it makes little difference.

## API

```ts
function psychoscriptRuntime(config?: PsychoscriptConfig): PsychoscriptProvider;

interface PsychoscriptConfig {
  language?: "javascript" | "typescript"; // default "javascript"
  maxStateBytes?: number; // refuse to save a larger state; default no ceiling
}
```

A `maxStateBytes` that is not a positive integer throws `RangeError` at configuration. `psychoscriptRuntime()` is session-blind: `capabilities()` and `resolve()` take no installer, and `resolve()` returns a fresh `Runtime` synchronously. Every execution is a fresh psychoscript run, so nothing carries between executions on one context (`persistentContext: false`). Capabilities: `{ name: "psychoscript" | "psychoscript+ts", enforces: ["timeMs", "outputBytes"], persistentContext: false, suspends: true }`.

## Certifying your own layer

```ts
import { runCodeConformance } from "@agentick/code/testing";
import { psychoscriptCodeProbe } from "@agentick/code-psychoscript/testing";

runCodeConformance(psychoscriptCodeProbe());
runCodeConformance(psychoscriptCodeProbe({ language: "typescript" }));
```

`psychoscriptRuntimeInstance(config)` resolves the provider to a live `Runtime` for tests that drive the engine directly.

## Roadmap & known gaps

- **No memory ceiling.** psychoscript does not bound its heap. A program can allocate until the host process suffers; bound the host instead.
- **Speed is an interpreter's.** Short programs are fast enough not to notice; a program that crunches millions of rows will.

## Verified by

- `src/__tests__/provider-conformance.spec.ts` — the language-neutral suite, unchanged, in JavaScript and TypeScript mode, including every suspension case: a run waiting on a durable call suspended, carried through JSON and finished in a fresh runtime without repeating a completed call; a plain call refusing the suspend while the run goes on; values and budgets travelling with the state; and foreign or garbled states refused with typed errors.
- `src/__tests__/engine.spec.ts` — containment, `return null` against no answer, errors on the model's own line numbers, data frozen, namespaces listed and refusing assignment, the console's two streams, a caller's console winning, the reserved name, and TypeScript erasure and refusal.
- `src/__tests__/suspension.spec.ts` — a state from another psychoscript build refused as `CodeStateIncompatible`; data and namespace members added or dropped without breaking a resume, a removed tool failing only where it is called, a top-level function added breaking it; a busy loop suspended with nothing waiting; a durable `start` in flight refusing the suspend; `start` required to return JSON; `cancel` on abort; the output ceiling spanning a resume; and a `maxStateBytes` that is not a positive integer refused at configuration. The conformance suite holds the ceiling itself (a suspend over it refused, the run going on) and round-trips this engine's states through a state store.
