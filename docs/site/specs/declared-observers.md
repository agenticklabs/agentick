# Declared observers and interceptors

Status: implemented (2026-09-29). Builders in `@agentick/compiler`, re-exported from `agentick`.

Function roots and agentick JSX can't observe the run or intercept operations from the tree. React can (`useOnToolEnd`, `useGuardToolDispatch`, …). The machinery is compiler-agnostic already: `LifecycleDispatch` and `CommandInterceptorRegistry` live in `@agentick/compiler`. Only React exposes them. This spec gives the other compilers the same capability as declarations.

## The null hypothesis

App and session interceptors (`hook`, `use`, `guard`) already see every tool call, step and error. A tree-declared observer adds two things they can't:

1. **Scope by render.** It is active only while its branch renders. "Stop after `submit`, but only in review mode" is a condition in the render, not a flag the session hook keeps in sync.
2. **Render state.** The handler closes over the render that declared it (props, `ctx.state`, knobs) and always sees the latest.

## Usage

```ts
const Agent = component((props, ctx) => [
  system("Answer, then call submit."),
  timeline(),
  tool(Submit),
  onToolEnd((call) => {
    if (call.name === "submit" && call.outcome === "succeeded") {
      ctx.loop.stopAfterTick("done");
    }
  }),
]);
```

```tsx
/** @jsxImportSource agentick */
function Agent() {
  return (
    <>
      <System>Answer, then call submit.</System>
      <Timeline />
      <Submit />
      <OnToolEnd handler={(call) => { … }} />
    </>
  );
}
```

Interceptors are declarations too:

```ts
guardToolDispatch((call) =>
  call.name === "delete_account" && !ctx.state("confirmed", false)
    ? { kind: "veto", reason: "confirm first" }
    : "proceed",
);
```

## Semantics

- **A declaration is a node.** `onToolStart`, `onToolEnd`, `onTickStart`, `onTickEnd`, `onExecutionStart`, `onExecutionEnd`, `onModelGenerateStart`, `onModelGenerateEnd`, `onError`, `onLifecycleCustom(kind, fn)`; `guardToolDispatch`, `transformToolDispatch`, `transformModelInput`, `commandInterceptor(name, kind, fn)`. Each returns a capability node (not content), so it is exempt from placement, like `tool()` and `model()`.
- **Keyed by position.** Each compile collects the declarations into the mount's `LifecycleDispatch` / `CommandInterceptorRegistry`, keyed by `PositionTable` identity. Same position: the handler is replaced (latest closure wins). Position gone: unregistered. Nothing is registered imperatively, so nothing leaks: the live set is exactly what the last compile returned.
- **Timing.** A declaration takes effect from the compile that returned it. Tools and the model call follow the compile, so `onToolEnd` sees the same tick's tools. Catch-up as in React: a new `onTickStart` / `onExecutionStart` receives the active event once; the rest do not.
- **Errors.** Observer errors follow `LifecycleDispatch`'s existing rules; interceptor errors are the operation's errors.
- **React is unchanged.** The hooks keep registering on mount/unmount through the same dispatch. The declaration nodes do not mount in React (a React tree renders React elements); React uses the hooks.
- **Identity is structural.** A declaration's position is its path through the returned nodes (array indexes, element types, component names or keys), the same rule React applies to hooks by component position.

## `ctx` additions

- `ctx.loop` (`continueAfterTick`, `stopAfterTick`), the `LoopBridge` already reachable as `ctx.bridges.loop`. Same shape as `ctx.knob` / `ctx.state`.
- No registration methods on `ctx`, and none on `ctx.session` (a read-only snapshot: id, status, tick, execution).

## Open questions

1. `ctx.loop`, or the loop passed as the handler's second argument? Recommendation: `ctx.loop` (one way to reach it, usable outside handlers).
2. Ship observers and interceptors together? Recommendation: yes; the Tools page's empty tabs are the same capability.
3. Where the builders live: `@agentick/compiler` (next to `LifecycleDispatch`), re-exported from `agentick`.

## Tests

- Parity: the same agent in all three compilers produces the same events and the same stop.
- A declaration inside a conditional branch observes only while the branch renders.
- 1,000 renders leave exactly one registered handler per position.
- A guard declared from render state denies and then allows as that state changes.
