# 114 — `tool:confirm` is a command

Status: BUILT on `feat/v2`, unpublished · 2026-09-21 · Lands blueprint 51 §6.1 on the ADR 80 command plane.

Confirmation is the step inside tool dispatch that decides whether to ask the
user and, if so, asks. Today it is private to the dispatch body, which is why
every attempt to shape it grows an option. Make it a command, and shaping it
is a hook.

```ts
declare module "@agentick/runtime" {
  interface CommandRegistry {
    "tool:confirm": { input: ToolConfirmInput; output: ToolConfirmationResolution };
  }
}

interface ToolConfirmInput {
  readonly declaration: ToolDeclaration;
  readonly input: unknown; // validated
  readonly toolCallId: string; // the op id and the resolution key
  readonly sessionId?: string; // op scope
  readonly executionId?: string;
  readonly tickId?: string;
  readonly ask: boolean; // projected from the tool's annotations
  readonly declared: boolean; // the tool itself asked; hints did not decide this
  readonly message?: string; // ── what the user sees ──
  readonly preview?: unknown; //   under metadata.preview, beside the arguments
  readonly timeoutMs?: number; //  how long the ask waits
}
```

The body is dumb: `ask: false` resolves as approved without asking, `ask: true`
sends exactly this elicitation, built from the input and nothing else:

```ts
elicitation.elicit({
  message: confirm.message,
  schema: TOOL_CONFIRMATION_REPLY_SCHEMA,
  hints: { kind: "tool_confirmation" },
  metadata: { toolUseId, toolName, arguments: confirm.input, preview: confirm.preview },
});
```

`message`, `preview` and `timeoutMs` are resolved from the tool's
`confirmationMessage` / `confirmationPreview` / `confirmationTimeoutMs` in the
dispatch body, before any hook runs. By the time a hook sees them they are
fields on the input: whatever the hook passes to `next` is what the user sees.

The command is `exposure: "internal"`, like
`code:execute`: reachable only from the dispatch body, no facade. Lifecycle is
intrinsic to `command()` (ADR 80 §1), so it journals and takes guards, hooks
and middleware like any other.

`ToolConfirmationResolution` gains `asked: boolean`: the command's output
says whether anyone was asked. `DispatchResult.confirmation` is unchanged —
present for a decision (an approval somebody gave, a denial by the user or by
a hook), absent for a dispatch nobody decided about.

## Usage

`onToolConfirm` wraps the command: `(confirm, next, ctx) => resolution`. Call
`next` with the input you want, or return a resolution yourself and nobody is
asked.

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

Force an ask:

```ts
hooks: {
  onToolConfirm: (confirm, next) => {
    if (confirm.declaration.annotations?.readOnlyHint) return next(confirm);
    return next({ ...confirm, ask: true });
  },
},
```

Retire one with a standing grant, and remember the user's "always":

```ts
hooks: {
  onToolConfirm: async (confirm, next) => {
    if (!confirm.ask || confirm.declared) return next(confirm);
    if (await grants.granted(keyFor(confirm))) return next({ ...confirm, ask: false });

    const resolution = await next(confirm);
    if (resolution.outcome === "approved" && resolution.always) {
      await grants.grant(keyFor(confirm));
    }
    return resolution;
  },
},
```

Both halves in one function, closed over the same key.

Deny without asking:

```ts
hooks: {
  onToolConfirm: async (confirm, next) => {
    if (await tenantDenies(confirm)) return denied(confirm, "disabled for this account");
    return next(confirm);
  },
},
```

`denied` is the resolution shape the executor turns into its soft error.

Or as a guard, which runs before any hook and answers with a verdict:

```ts
guards: {
  toolConfirm: async (confirm) => {
    if (await tenantDenies(confirm)) return { kind: "veto", reason: "disabled for this account" };
    return undefined;
  },
},
```

A veto here is the same soft error. The guard on `tool:dispatch` is the same
thing one step earlier, before validation.

There is one confirmation dialog per dispatch and the body sends it. A hook
shapes it through the input; it does not send its own. `confirm.ctx.elicit`
is there for a hook that must ask the user something _else_ first — a
justification, a second factor — and that is a separate prompt before the
confirmation, not instead of it.

Everything else is the same shape with a different condition: a mode is which
hook is registered, `off()` switches it, a session-level hook wraps inside an
app-level one by the cascade blueprint 80 §6 defines, a classifier is
`ctx.decisions` in the condition once the interceptor ctx carries it. The one-sided `onBeforeToolConfirm`
and `onAfterToolConfirm` exist too, as for every verb; they are sugar over
this. The framework holds no memory and ships no presets.

## The executor after this

Registered beside `tool:dispatch` (`harness.ts:265`):

```ts
this.command<ToolConfirmInput, ToolConfirmationResolution>({
  name: "tool:confirm",
  exposure: "internal",
  opId: (i) => `tool:confirm:${i.ctx.toolCallId}`,
  scope: (i) => omitUndefined({ sessionId: i.ctx.sessionId, executionId: i.ctx.executionId }),
  handler: (i) => this.confirmBody(i),
});
```

`dispatchBody` (`:1089–1275`) replaces its confirmation block with one nested
call:

```ts
const resolution =
  yield *
  this.commands["tool:confirm"]({
    declaration: reg.declaration,
    input: validated,
    ctx,
    ...(await askFromAnnotations(reg.declaration, validated, ctx)), // { ask, declared }
    message,
    timeoutMs,
  });
if (resolution.outcome !== "approved") return denialResult(resolution);
```

`askFromAnnotations` is today's `requiresConfirmation` resolution plus
`hintedConfirmationVerdict`, moved to `confirm.ts` and exported. The dispatch
body also resolves `message` and `preview` before the call, so the hooks see
them. `confirmBody` is the existing elicit flow behind `if (input.ask)`,
building the envelope from the input alone; `modifiedArguments`
re-validation stays in the dispatch body after the call; the timeout arm
rejects with the record on the error; the denial shape is unchanged.

Deleted: `confirmationPolicy` (`types.ts:114`), `ToolConfirmationPolicy` /
`ToolConfirmationDecision` (`spec/data/declarations.ts:129–168`), the
`toolVerdict` plumbing. `dispatchPolicy` (admission) is untouched.

## Two facts from the build

- A hook's ctx is `InterceptorCtx`: the runtime context — `principal`,
  `actor`, `sessionId`, `executionId`, `origin`, … — plus the observability
  and ops facets, the same surface a handler's ctx carries. What it lacks
  today is the extension facets (`elicit`, `decisions`, `sandbox`). That is
  a runtime gap to close in the runtime; the input carries only what the
  body needs (`toolCallId`, the scope dims), not a ctx. Cancellation is not on the input either: the body finds the in-flight dispatch's abort controller by `toolCallId`.
- Raw `.fx.use` middleware is global and now wraps the nested confirm op as
  well. The typed `on<Command>` hooks are per-verb and unaffected.

## Knowify

`libs/ernesto-v2/src/apps/ernesto/hooks/standing-grants.ts` is the grants
example above: `decide` becomes the before-hook with `confirm.declared` in
place of its annotation re-check (`:61`); `record` moves from
`onAfterToolDispatch` to `onAfterToolConfirm`. The `confirmationPolicy`
option in `ernesto/index.ts:329` goes.

## Not in this change

- The projection stays "declared → hints → do not ask". Making every write
  ask by default is sized separately (≈40 spec files / ≈170 unattended
  dispatch sites that would stall on the 5-minute timeout, 14 built-ins
  needing honest `readOnlyHint`, a headless story).
- Client-tool advisory hints and their absence-defaults. Right, and its own
  change.

## Code

| File                                             | Change                                                                    | ~LOC     |
| ------------------------------------------------ | ------------------------------------------------------------------------- | -------- |
| `tool-executor/src/confirm.ts` (new)             | `ToolConfirmInput`, `askFromAnnotations`, `confirmBody` (moved), `denied` | +90      |
| `tool-executor/src/harness.ts`                   | register the command; call it; delete the inline block + helper           | +25 −150 |
| `tool-executor/src/types.ts`, `testing/index.ts` | delete `confirmationPolicy`                                               | −25      |
| `spec/data/declarations.ts`                      | delete the two policy types                                               | −40      |
| `spec/protocol/tool-executor.ts`                 | `asked` on the resolution                                                 | +8       |
| docs                                             | STATUS entry; 07 gate paragraph; 51 §6.1 amendment; README section        | +40      |

Tests: `confirmation-policy.spec.ts` → `confirm.spec.ts` (a hook forces, a
hook retires, a hook short-circuits with a denial, the after-hook sees every
resolution, `asked` stamped, the projection in its five arms);
`confirmation-resolution.spec.ts:387` and
`app/__tests__/confirmation-grant-policy.spec.tsx:105` onto hooks.

Half a day framework, half a day Knowify + lane.
