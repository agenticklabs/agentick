# Declared observers and interceptors

Status: implemented (2026-09-29). Builders in `@agentick/compiler`, re-exported from `agentick`. Amended 2026-09-29: every handler is `(event, ctx)`; React forms are generated from the builders; vetoed calls project `tool-end`.

Function roots and agentick JSX can't observe the run or intercept operations from the tree. React can (`useOnToolEnd`, `useGuardToolDispatch`, …). The machinery is compiler-agnostic already: `LifecycleDispatch` and `CommandInterceptorRegistry` live in `@agentick/compiler`. Only React exposes them. This spec gives the other compilers the same capability as declarations.

## The null hypothesis

App and session interceptors (`hook`, `use`, `guard`) already see every tool call, step and error. A tree-declared observer adds two things they can't:

1. **Scope by render.** It is active only while its branch renders. "Stop after `submit`, but only in review mode" is a condition in the render, not a flag the session hook keeps in sync.
2. **Render state.** The handler closes over the render that declared it (props) and always sees the latest; its `ctx` argument is the agent context as of the event.

## Usage

```ts
const Agent = () => [
  system("Answer, then call submit."),
  timeline(),
  tool(Submit),
  onToolEnd((call, ctx) => {
    if (call.name === "submit" && call.outcome === "succeeded") {
      ctx.loop.stopAfterTick("done");
    }
  }),
];
```

```tsx
/** @jsxImportSource agentick */
function Agent() {
  return (
    <>
      <System>Answer, then call submit.</System>
      <Timeline />
      <Submit />
      <OnToolEnd handler={(call, ctx) => { … }} />
    </>
  );
}
```

Interceptors are declarations too:

```ts
guardToolDispatch((call, ctx) =>
  call.name === "delete_account" && !ctx.state("confirmed", false)
    ? { kind: "veto", reason: "confirm first" }
    : "proceed",
);
```

React writes the same thing as a hook or a component:

```tsx
useOnToolEnd((call, ctx) => {
  if (call.name === "submit" && call.outcome === "succeeded") ctx.loop.stopAfterTick("done");
});
<GuardToolDispatch handler={(call, ctx) => (ctx.state("confirmed", false) ? "proceed" : "veto")} />;
```

## Semantics

- **A declaration is a node.** `onToolStart`, `onToolEnd`, `onTickStart`, `onTickEnd`, `onExecutionStart`, `onExecutionEnd`, `onModelGenerateStart`, `onModelGenerateEnd`, `onError`, `onLifecycleCustom(kind, fn)`; `guardToolDispatch`, `transformToolDispatch`, `transformModelInput`, `commandInterceptor(name, kind, fn)`. Each returns a capability node (not content), so it is exempt from placement, like `tool()` and `model()`.
- **Keyed by position.** Each compile collects the declarations into the mount's `LifecycleDispatch` / `CommandInterceptorRegistry`, keyed by `PositionTable` identity. Same position: the handler is replaced (latest closure wins). Position gone: unregistered. Nothing is registered imperatively, so nothing leaks: the live set is exactly what the last compile returned.
- **Timing.** A declaration takes effect from the compile that returned it. Tools and the model call follow the compile, so `onToolEnd` sees the same tick's tools. Catch-up as in React: a new `onTickStart` / `onExecutionStart` receives the active event once; the rest do not.
- **Errors.** Observer errors follow `LifecycleDispatch`'s existing rules; interceptor errors are the operation's errors.
- **One handler signature.** Observers are `(event, ctx)`, guards `(input, ctx)`, transforms `(input, next, ctx)`. `ctx` is a `TreeHandlerCtx` (spec): the mount's `AgentContext` assembled when the event fires (`loop`, `state`, `knob`, `history`, `model`, `tools`, `session`, …) merged flat with the operation's `OperationCtx` (`op`, `sessionId`, `tickId`, `log`, `trace`, `metrics`, `run`, `runner`). A member both define throws, the rule `assembleAgentContext` applies between bridges. The session hands each projected event its forwarder's ctx (`DispatchLifecycleInput.ctx`); a direct `dispatchLifecycle` without one gets a detached ctx.
- **React forms are generated.** `hookFrom(builder)` (compiler-react) is the React hook: latest handler in a ref, registered in `useEffect`, released on unmount, re-registered when the declaration's signature (kind, command) changes, catch-up through the same dispatch. `componentFrom(builder)` is the component `({ handler }) => null` over that hook; `componentFrom` in `@agentick/compiler` is the agentick JSX component. `useOnToolEnd = hookFrom(onToolEnd)`, `OnToolEnd = componentFrom(onToolEnd)`, and so on for every builder. An extension's custom kind is `defineObserver<MyEvent>("app:ext:kind")`, and gets its hook and components the same way. The declaration nodes themselves do not mount in React.
- **Every attempted tool call ends.** The session's tool forwarder is call-scoped and guard-tagged, so it composes outside every guard tier. `tool-start` fires before any guard runs; `tool-end` follows with `vetoed`, `deferred` or `replaced` when a verdict (app, session or tree guard) stops the call, never `failed`.
- **Identity is structural.** A declaration's position is its path through the returned nodes (array indexes, element types, component names or keys), the same rule React applies to hooks by component position.

## `ctx` additions

- `ctx.loop` (`continueAfterTick`, `stopAfterTick`), the `LoopBridge` already reachable as `ctx.bridges.loop`. Same shape as `ctx.knob` / `ctx.state`, and present on every handler's `ctx`.
- No registration methods on `ctx`, and none on `ctx.session` (a read-only snapshot: id, status, tick, execution).

## Open questions

1. `ctx.loop`, or the loop passed as the handler's second argument? Resolved: the second argument is the whole `TreeHandlerCtx`, so `ctx.loop` reads the same in render and in handlers.
2. Ship observers and interceptors together? Recommendation: yes; the Tools page's empty tabs are the same capability.
3. Where the builders live: `@agentick/compiler` (next to `LifecycleDispatch`), re-exported from `agentick`.

## Tests

- Parity: the same agent in all three compilers produces the same events and the same stop.
- A declaration inside a conditional branch observes only while the branch renders.
- 1,000 renders leave exactly one registered handler per position.
- A guard declared from render state denies and then allows as that state changes.
- A tree guard's veto and an app guard's veto each end the call `vetoed` in all three compilers (`observers-parity.spec.ts`); veto / defer / replace each follow a `tool-start` (`session/tree-interceptors.spec.tsx`).
- `expectTypeOf(useOnToolEnd)` handler params are `[LifecycleToolEnd, TreeHandlerCtx]`; an extension's custom kind gets builder, JSX component and React hook (`compiler` + `compiler-react` `declarations.spec.tsx`).
