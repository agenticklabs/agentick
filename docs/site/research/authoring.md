# Authoring surface inventory: compiler, compiler-react, tool, knobs, state, timeline, formatters

I changed nothing in the repo; `git status` is the same as at session start. Every claim below comes from source, tests, or a probe I ran in the scratchpad (`/private/tmp/claude-501/-Users-ryan-Documents-agentick/8f9bb505-dd00-4499-8cb7-6cf2f3d05e09/scratchpad/probe`). The probe symlinks the workspace packages and runs `tsc` in strict mode plus `tsx`, driving `createApp` with `scriptedAdapter` from `@agentick/model/testing`.

**All code examples in section A typecheck against today's code.** Where an example only works with a caveat, the entry says so.

## Four findings to fix before the docs site says anything

1. **A tool's `use()` capture leaks between sessions (verified at runtime).** `packages/compiler-react/src/react/create-tool.tsx:127` puts one mutable cell (`const useRef`) in the closure of the `createTool` call, which runs once per module. Every session that renders `<X.Tool/>` writes to that same cell (`:150`), and every dispatch reads it (`:143`). I created session A, sent to it, then created session B and sent to it. `a.tools.dispatch("who")` returned `captured=<B's id> ctx=<A's id>`: A's handler ran with B's deps. There is no multi-session test.
2. **The `agentick` metapackage does not exist.** `git ls-files packages/agentick` is empty; only a stale `.turbo` and `tsbuildinfo` remain. The comment at the top of each package index says it is a private package bundled into `agentick` (`knobs/src/index.ts:1-10`, `state`, `timeline`). That is false. Every package is public at `1.0.0-next.218` with no `private` flag. Authors need 4–6 import roots.
3. **`<SystemEvent>`, `<UserAction>` and `<StateChange>` are not exported from `@agentick/compiler-react`.** They exist at `compiler-react/src/react/components/index.ts:30`, but the package index doesn't re-export them. `tsc` fails with TS2305 on the import that both `compiler-react/README.md:245` and CLAUDE.md show. The test (`event-components.spec.tsx:10`) imports them by a deep path, which is why it passes.
4. **HTML tables render broken in markdown (verified).** Output from `renderTemplate`:
   - `<table><tr><th>name</th>…` becomes `| <th>name</th> | <th>qty</th> |`, with the cell tags leaking into the text.
   - `<thead>`/`<tbody>` becomes `| <tr><th>name</th></tr> |`, which breaks the structure.

   The markdown formatter (`formatters/src/markdown.ts:196`) assumes table → row → cell. But `semantic-html.ts:240-250` turns `tr`/`td`/`th`/`thead`/`tbody` into `custom` nodes. No JSX-level table test exists.

---

## A) Inventory

Paths are relative to `/Users/ryan/Documents/agentick/packages/` unless marked otherwise.

### Messages and content

**1. `<System>` / `<User>` / `<Assistant>` / `<Message role>`** — SHIPPED

- Role-bearing entries. Children are the content; `<Message {...entry.message}/>` spreads a stored record back in.
- Impl: `compiler-react/src/react/components/semantic.tsx:35-50`, `message.tsx`
- Tests: `positional-sections.spec.tsx:145-181`, `template.spec.tsx:199`

```tsx
import { System, User } from "@agentick/compiler-react";
const A = () => (
  <>
    <System>You are terse.</System>
    <User>Hi</User>
  </>
);
```

**2. `<Section title id role cache>`** — SHIPPED

- Titled content. Inside a message it becomes part of that message. On its own it becomes a separate `grounding`-role message at that position.
- Impl: `components/section.tsx`, `compiler/src/collect/contributors/section.ts`
- Tests: `positional-sections.spec.tsx` (the whole file, including diagnostics)
- Verified at runtime: a free-standing section became `{role:"grounding", text:"# Upcoming trips\n- Lisbon\n- Kyoto"}`.

```tsx
import { System, Section } from "@agentick/compiler-react";
const A = () => (
  <System>
    Be terse.
    <Section title="Rules">
      <ul>
        <li>No emojis</li>
      </ul>
    </Section>
  </System>
);
```

**3. `<Grounding title>`** — SHIPPED

- The explicit spelling of what a free-standing `<Section>` compiles to.
- Impl: `semantic.tsx:72`. Test: `positional-sections.spec.tsx:308`.

**4. Plain HTML as markup** — PARTIAL

- `strong b em i mark u s del sub sup small kbd var q cite a h1-h6 p blockquote pre br hr ul ol li img div span article aside main header footer nav figure figcaption address` all lower to markdown, XML or text depending on the formatter in scope.
- Impl: `compiler/src/collect/contributors/semantic-html.ts:176-290`. Test: `semantic-html.spec.tsx`.
- Caveats:
  - Tables are broken (finding 4 above).
  - Lowercase `<code>` means a code block, not inline code (`semantic-html.ts:191-196`).
  - `<section>` is taken by the framework.

**5. `<H1>` `<H2>` `<H3>` `<Paragraph>`** — SHIPPED

- Aliases for `<h1>`–`<h3>` and `<p>`; there are no H4–H6 wrappers.
- Impl: `semantic.tsx:98-120`. Test: `semantic-wrappers.spec.tsx`.

**6. Content blocks `<Text>` `<Code>` `<Image>` `<Audio>` `<Video>` `<ToolResult>`** — PARTIAL

- Impl: `components/content-blocks.tsx:27-50`. Tests: `content-block-wrappers.spec.tsx`, `tool-result.spec.tsx`.
- Caveat: `<Text>hi</Text>` and `<Code language="ts">x</Code>` fail typecheck with TS2741 ("`text` is required"), even though the contributor reads children at runtime (`compiler/src/collect/contributors/textual-blocks.ts:44,61`). You must write `<Code language="ts" text={src}/>`.
- `<json data>`, `<document source>`, `<csv>`, `<xml-block>`, `<reasoning>` and `<content>` exist only as lowercase intrinsics (`react/jsx-intrinsics.ts:227-330`). There is no `<Json>` or `<Document>` component.

```tsx
import { User, Code } from "@agentick/compiler-react";
const A = () => (
  <User>
    <Code language="ts" text="let a = 1" />
    <json data={{ a: 1 }} />
  </User>
);
```

**7. Application-defined hyphenated tags** — SHIPPED

- `<relevant-context source="rag">` typechecks with no declaration and lowers to a `custom` block.
- Impl: `jsx-intrinsics.ts:384`, `compiler/src/collect/contributors/custom-block.ts`
- Tests: `custom-tags.spec.tsx`, `nested-custom.spec.tsx`
- Verified: it rendered as `<relevant-context source="rag">…</relevant-context>` under `<XML>`.

**8. Events** — PARTIAL

- `<Event>` is SHIPPED (`semantic.tsx:56`).
- The lowercase `<system_event>`, `<user_action>` and `<state_change>` are SHIPPED.
- The PascalCase `<SystemEvent>`/`<UserAction>`/`<StateChange>` components are NOT reachable from the package root (finding 3).
- Test: `event-components.spec.tsx`, `formatters/src/__tests__/event-blocks.spec.ts`.

```tsx
import { Event } from "@agentick/compiler-react";
const E = () => (
  <Event>
    <state_change entity="job-113" field="status" from="draft" to="active" />
  </Event>
);
```

**9. Per-subtree formatter: `<Markdown>` `<XML>` `<PlainText>` `<FormatScope>`** — SHIPPED

- Impl: `components/format-scope.tsx`
- Tests: `formatter-scope.spec.tsx`, and `positional-sections.spec.tsx:413-470` for islands

```tsx
import { System, Section, XML } from "@agentick/compiler-react";
const A = () => (
  <System>
    Rules…
    <XML>
      <Section title="data">{"a & b"}</Section>
    </XML>
  </System>
);
```

**10. `<Formatted>`** — SHIPPED

- Renders nested messages as one framed string.
- Impl: `components/formatted.tsx`. Test: `formatted.spec.tsx`.

**11. `<Output schema name description strategy>`** — SHIPPED

- Declares the structured answer shape.
- Impl: `components/output.tsx`
- Tests: `collect.spec.tsx` (declaration), `session/src/__tests__/structured-output.spec.ts` (end to end, including tree-only `<Output>`)

```tsx
import { z } from "zod";
import { System, Output } from "@agentick/compiler-react";
const X = () => (
  <>
    <System>Extract.</System>
    <Output schema={z.object({ total: z.number() })} name="submit_invoice" />
  </>
);
```

**12. `<ProviderTool provider type>`** — SHIPPED

- Provider-executed tools such as web search.
- Impl: `components/provider-tool.tsx`
- Tests: `compiler/src/__tests__/contributors.spec.ts`, plus the projection tests in each adapter (`model-openai`, `model-anthropic`, …)

### Tools

**13. `createTool` (React) and `<X.Tool/>`** — PARTIAL

- A tool with its handler inline; mounting the component registers it, unmounting removes it. Conditional mounting (`{cond && <Weather/>}`) works, and I verified the tool appeared in `tools` end to end.
- Impl: `compiler-react/src/react/create-tool.tsx:120`. Test: `create-tool.spec.tsx`.
- Caveats:
  - The cross-session `use()` leak (finding 1).
  - `ReactToolSpec` drops `title`, `displaySummary`, `narrate`, `confirmationMessage`, `confirmationPreview` and `defaultResult` (TS2353 "`title` does not exist").
  - `handler` is required, so you cannot declare a client-handled tool in JSX.
- A handler can return a plain `string`; I verified that dispatch returned a text block.

```tsx
import { z } from "zod";
import { createTool } from "@agentick/compiler-react";
const { Tool: Weather } = createTool({
  name: "get_weather",
  description: "Current weather for a city",
  inputSchema: z.object({ city: z.string() }),
  handler: async ({ city }) => `Sunny in ${city}.`,
});
```

**14. `use()` render-captured deps** — PARTIAL

- `use: () => ({...hooks})` runs at render; the handler gets the result as `{ use }`.
- Test: `create-tool.spec.tsx:108`.
- Caveat: the same leak as finding 1. The key is also named `use`, not the "`deps` merged with `{ctx}`" CLAUDE.md describes.

**15. `ctx` slots in handlers** — SHIPPED

- `ctx.signal`, `ctx.progress`, `ctx.elicit`, `ctx.tools`, `ctx.log`, `ctx.resource`. Packages add optional slots by module augmentation, e.g. `ctx.sandbox?` (`sandbox/src/augment.ts:49`) and `ctx.delegation?`.
- Impl: `spec/src/data/tool-handler.ts:105-180`, `tool-executor/src/harness.ts:~1072`
- Test: `tool/src/__tests__/create-tool.spec.ts:121`
- Exception: `ctx.setState` is a dead end (see ledger L4).

**16. `exposure: ["model" | "dispatch" | "runtime"]`** — SHIPPED

- Tests: `loop-executor/src/__tests__/layered-tools.spec.ts:258` (dispatch-only tools never reach the model), `model/src/__tests__/narration-injection.spec.ts:115`.

**17. Generic `createTool` / `createToolGroup` (`@agentick/tool`)** — SHIPPED

- Compiler-agnostic bundle `{declaration, handlerRef, handler, validator}`; supports client-handled tools and the confirmation seams.
- Impl: `tool/src/create-tool.ts:293`, `tool-group.ts`
- Tests: `tool/src/__tests__/create-tool.spec.ts`, `tool-group.spec.ts`
- There is no JSX component, and `createToolGroup` returns bare declarations with the handlers dropped.

**18. `<ToolGate tool confirm>`, `useGuardToolDispatch`, `useTransformToolDispatch`, `useTransformModelInput`, `useCommandInterceptor`** — SHIPPED

- Components can veto or transform operations based on render state.
- Impl: `components/tool-gate.tsx`, `hooks/use-guard-tool-dispatch.ts:49`
- Tests: `tree-interceptors.spec.tsx`; end to end in `session/src/__tests__/tree-interceptors.spec.tsx:227,267`

```tsx
import { useGuardToolDispatch } from "@agentick/compiler-react";
function DangerLock() {
  useGuardToolDispatch((call) => (call.name.startsWith("delete_") ? "veto" : "proceed"));
  return null;
}
```

### Hooks

**19. `useData(key, fetcher)`** — SHIPPED

- Blocking async data: throws the promise, and the compile loop awaits and re-renders. This is not `<Suspense>`, which warns.
- Impl: `hooks/use-data.ts`. Tests: `hooks.spec.tsx:29-160`, `template.spec.tsx:72-139`.

**20. Lifecycle observers** — SHIPPED

- `useOnTickStart/End`, `useOnExecutionStart/End`, `useOnToolStart/End`, `useOnModelGenerateStart/End`, `useOnError`, `useOnLifecycleCustom`, `useOnMount/Unmount`.
- Test: `lifecycle.spec.tsx`.

```tsx
import { useLoopControl, useOnToolEnd } from "@agentick/compiler-react";
function StopOnSubmit() {
  const loop = useLoopControl();
  useOnToolEnd((e) => {
    if (e.name === "submit_answer" && e.outcome === "succeeded") loop.stopAfterTick("done");
  });
  return null;
}
```

**21. Render-time facts** — SHIPPED, with one caveat

- `useContextInfo`, `useActiveModel`, `useResponseFormat`, `useRenderContext`, `useSession`, `useLoopControl`.
- Tests: `use-context-info.spec.tsx`, `render-context.spec.tsx`, `hooks.spec.tsx:162-218`.
- Caveat: the README admits `useSession().status` does not update reactively.

**22. `useModelRegistration`** — SHIPPED, but odd: it is a hook that returns an element you must render.

- Impl: `hooks/use-model-registration.ts:43`
- Tests: `model-registration.spec.tsx`, `session/src/__tests__/model-bridge.spec.tsx`

### Knobs, state, timeline

**23. `useKnob` and `<Knobs/>` (`@agentick/knobs/react`)** — PARTIAL

- Reactive state the model can see and set, through the `knob_set` tool plus a "Knobs" grounding section. I verified the full wire shape end to end.
- Impl: `knobs/src/react/use-knob.ts:66`, `knobs.tsx:427`
- Test: `knobs/src/__tests__/integration-with-compiler.spec.tsx`
- Caveats:
  - Literal inference: `useKnob("verbose", false)` infers `T = false`, and `set(true)` fails with TS2345.
  - `useEffect` deps include the inline `options` object (`use-knob.ts:80`), so the knob re-registers on every render.
  - Without `<Knobs/>` the knob is invisible to the model, with no warning.
  - `<Knobs.Provider>`, `<Knobs.Controls>` and the render-prop child are also shipped.

```tsx
import { Knobs, useKnob } from "@agentick/knobs/react";
import { System } from "@agentick/compiler-react";
function Agent() {
  const [verbose] = useKnob<boolean>("verbose", false, { description: "Explain steps" });
  return (
    <>
      <System>{verbose ? "Explain step by step." : "Be terse."}</System>
      <Knobs />
    </>
  );
}
```

**24. `useSessionState` (`@agentick/state/react`)** — PARTIAL

- Session state the model never sees; survives remounts.
- Impl: `state/src/react/use-session-state.ts:21`
- Test: `state/src/__tests__/integration-with-compiler.spec.tsx`
- Caveat: the setter takes a value only. `setTodos(prev => …)` fails with TS2345.

**25. `<Timeline>` and `useTimeline` (`@agentick/timeline/react`)** — SHIPPED

- The conversation, with `roles`, `limit`, `filter`, a `maxTokens`/`strategy` budget, `onEvict`, and a render prop `(entries, budget, seqs)`.
- Impl: `timeline/src/react/timeline.tsx:140`
- Test: `timeline/src/__tests__/integration-with-compiler.spec.tsx`
- Notes:
  - It is optional: the default projection folds the conversation in after authored content (`compiler-react/src/harness/compiler-harness.ts:709-711`; test `surfacing.spec.tsx:90`). I verified the user message arrived with no `<Timeline/>` rendered.
  - `useTimeline` is read-only; CLAUDE.md claims read/write.
  - `<Transcript>` is the same function (`transcript.ts:16`).

**26. `<Compaction strategy>` + `rollingSummary` (`@agentick/timeline/strategies`) and `defineTimeline({ compact })`** — SHIPPED

- Durable compaction. A strategy declared in the tree wins while mounted.
- Tests: `compaction-declaration.spec.tsx`, `rolling-summary.spec.ts`, `session/src/__tests__/compaction-trigger.spec.ts`

**27. Timeline stores: `fsTimelineStore`, `postgresTimelineStore`, via `createApp({ timeline: { store } })`** — SHIPPED

- Tests: `timeline-fs/src/__tests__/{conformance,restart}.spec.ts`, `timeline-postgres/src/__tests__/*`, `app/src/__tests__/run.spec.tsx`
- The `createApp` option typechecked in the probe.

### Formatters and templates

**28. Formatters** — SHIPPED

- `markdownFormatter` (the default), `xmlFormatter`, `textFormatter`, `createFormatter`, `formatters([...])`, `reactCompiler({ formatters, defaultFormatterId })`.
- Tests: `formatters/src/__tests__/*`, `formatter-registry.spec.tsx`

**29. `compileTemplate` / `renderTemplate`** — SHIPPED

- JSX → IR or string with no session.
- Impl: `compiler-react/src/template.ts`. Test: `template.spec.tsx`.

```tsx
import { renderTemplate, Section } from "@agentick/compiler-react";
const { output } = await renderTemplate(
  <Section title="Greeting">
    <p>
      Hello, <strong>world</strong>.
    </p>
  </Section>,
);
```

**30. `<Project projectionKey>`, `<Resources>`, `<McpServers>`** — SHIPPED

- Override where a default projection lands in the tree.
- Tests: `surfacing.spec.tsx`, `explicit-surfacing.spec.tsx`, `default-projections.spec.tsx`

**31. Custom compiler / renderer internals** — SHIPPED, but internal

- `defineCompiler`, the contributor registry, `createHostConfig`.
- Should not appear on a React-developer site.

**32. React DevTools** — SHIPPED

- `enableReactDevTools`. Test: `devtools.spec.ts`.

### Aspirational: documented but not real

- CLAUDE.md components that do not exist: `<List>`, `<ListItem>`, `<Table>`, `<Row>`, `<Column>`, `<Header level>`, `<Json>`, `<Document>`. Plain HTML is the real surface for these.
- CLAUDE.md helpers that do not exist: `knob()` and `isKnob()` (grep finds neither).
- The `set_knob` tool name in CLAUDE.md; the real name is `knob_set`.
- The `input:` key in CLAUDE.md and `example/v2-real/README.md:46`; the real key is `inputSchema`.
- `<Knobs render={...}>` (`example/v2-real/README.md:107`); the real form is a child function.
- The `<Tool render>` pattern (`tool-executor/src/harness.ts:662` doc comment).
- The `agentick` metapackage.
- The `<Model>` sugar component (the README admits it is deferred).

---

## B) DX ledger

**L1 · High · Tool `use()` capture is shared across sessions**

- Where: `compiler-react/src/react/create-tool.tsx:127,143,150`
- Fix: key the cell per mount. Inside `Tool`, `const ref = React.useRef<TDeps>()`, then register a per-mount handler that closes over `ref` under a per-session `handlerRef` (the bridge is already per session). Add a two-session test.

**L2 · High · No single import root, and the index comments say otherwise**

- Where: `knobs/src/index.ts:1-10`, `state/src/index.ts`, `timeline/src/index.ts`; `packages/agentick` is not tracked in git.
- The hero needs `@agentick/app/react`, `@agentick/compiler-react`, `@agentick/knobs/react`, `@agentick/state/react`, `@agentick/timeline/react` and a model package.
- Fix: ship `agentick` with `agentick/react` re-exporting the authoring surface:
  `import { createApp, createTool, System, Section, useKnob, Timeline } from "agentick/react"`

**L3 · High · Event components missing from the root export**

- Where: `compiler-react/src/index.ts` (not re-exported); `README.md:245`
- Fix: a one-line re-export, plus a test that imports from the package root.

**L4 · High · `ctx.setState` goes nowhere**

- Where: `spec/src/data/tool-handler.ts:114`, `tool-executor/src/harness.ts:1080`
- Only `getState` and `snapshotState` on the executor read the map, and only `tool-executor/src/__tests__/harness.spec.ts:443` calls those. `useSessionState` never sees it. The "Stateful Tool Pattern" in CLAUDE.md suggests otherwise.
- Fix: delete `setState` and add a `ctx.state` slot backed by the state store (the same one `useSessionState` reads):
  `handler: async (i, { ctx }) => { ctx.state.set("todos", (t) => [...t, i.text]); }`

**L5 · High · `createApp` accepts `rootElement: unknown`**

- Where: `app/src/react.ts:40`, `app/src/create-app.ts:86`
- `createApp(Agent, …)` (the component, not `<Agent/>`) typechecks. At runtime it sent the model only the user message with no system prompt; the only signal was a React console warning.
- Fix: type it `ReactElement | ComponentType<P>` and accept both.

**L6 · High · Tables are broken**

- Where: `formatters/src/markdown.ts:196`, `compiler/src/collect/contributors/semantic-html.ts:240-250`
- Fix: give `tr`/`td`/`th` real semantics (`table-row`, `table-cell`), flatten `thead`/`tbody`, and add markdown, XML and text table tests.

**L7 · High · Two `createTool`s with the same name and different capabilities**

- Where: `tool/src/create-tool.ts:293`, `compiler-react/src/react/create-tool.tsx:120`
- The React one lacks the confirmation/presentation seams and client-handled tools; the generic one has no component.
- Fix: one `createTool` that spreads the generic spec (`ReactToolSpec = ToolSpec & { use? }`) and always returns `Tool`.

**L8 · Medium · `<Text>` and `<Code>` children don't typecheck**

- Where: `compiler/src/collect/contributors/textual-blocks.ts:44,61`; `content-blocks.tsx:27,32`
- Fix: make `text` optional when `children` is present, so `<Code language="ts">{src}</Code>` works.

**L9 · Medium · `useKnob` infers a literal type**

- Where: `knobs/src/react/use-knob.ts:66`
- Fix: widen with an overload (`useKnob(id, initial: boolean): [boolean, …]`) or `T extends KnobPrimitive = Widen<…>`. Also drop `options` from the effect deps (`:80`) or compare it structurally.

**L10 · Medium · Setters take no updater function**

- Where: `use-session-state.ts:21`, `use-knob.ts`
- Fix: match React's `useState` signature: `(next: T | ((prev: T) => T)) => void`.

**L11 · Medium · Tool narration is on by default and required**

- Every tool schema gains a required `_summary` property (verified in the wire payload). A React developer would not predict this, and it costs tokens.
- Where: `app/src/harness.ts:698` (`narrate` default `true`)
- Fix: default it off, or document it on the first tools page.

**L12 · Medium · Stale docs and examples**

- `example/v2-real/src/agent.tsx:71` says "Nothing injects history automatically". False: the default timeline projection does.
- `example/v2-real/README.md` omits `<Timeline/>`, uses `input:`, and shows `<Knobs render>`.
- `compiler-react/README.md:673` says the content-block wrappers are "not exported"; they are (`index.ts`).
- CLAUDE.md lists components that don't exist (see the Aspirational list).
- Fix: correct each and add README-snippet typecheck CI, like my `readme_imports.ts` probe.

**L13 · Medium · Internal vocabulary leaks into user-facing names**

- `useBridges`, `useToolBridge`, `useModelBridge`, `KnobsHarness`, `CompilerHarness`, `stubKnobsHarness`, `projectionKey`, `role="grounding"`, `providerMetadata`.
- `<ToolGate>`'s README example has to reach through `useBridges().elicitation` because there is no `useElicitation()` (elicitation has no `/react` subpath).
- Fix: add `useElicitation()`, and keep `useBridges` out of the docs.

**L14 · Medium · Two names for one thing**

- `<Transcript>` === `<Timeline>`
- `<H1>` === `<h1>`, `<Paragraph>` === `<p>`
- `useOnMount` ≈ `useEffect`
- `<Section>` alone ≈ `<Grounding>`
- `<Event><system_event/></Event>` vs `<SystemEvent/>`
- Fix: pick one of each (for example, delete `Transcript`, and H1–H3/Paragraph in favour of plain HTML).

**L15 · Medium · Compaction naming**

- `CompactionStrategy` (render-time eviction, `token-budget.ts:41`) vs `CompactStrategy` (durable fold).
- `<Timeline maxTokens strategy>` vs `<Compaction strategy>`: same word, two mechanisms.
- Fix: rename the render-time prop to `window` (`<Timeline window={{ maxTokens, keep: "sliding" }}/>`) or similar.

**L16 · Medium · Knob silently invisible without `<Knobs/>`**

- No default projection and no diagnostic.
- Fix: add a `knobs` default projection (like `timeline`), or warn when knobs are registered but not surfaced.

**L17 · Medium · Global JSX augmentation**

- `declare module "react" { JSX.IntrinsicElements }` (`jsx-intrinsics.ts:69`) makes `<message>`, `<tool>` and `<json>` valid in DOM code across the same TS program, e.g. a Next.js monorepo.
- Fix: a dedicated `jsxImportSource` (`@agentick/compiler-react/jsx-runtime`) so the intrinsics only apply to agent files.

**L18 · Low · Hyphenated tags can collide with the framework**

- The custom-tag rule says hyphenated names "can never collide", but the framework claims `provider-tool`, `model-declaration` and `xml-block` (`jsx-intrinsics.ts:141,181,261`).
- Fix: rename them (`xmlblock`, or keep them non-hyphenated) or reserve a prefix.

**L19 · Low · `useModelRegistration` returns JSX**

- Where: `use-model-registration.ts:43`
- Fix: ship `<Model ref=… model=…/>` and make that the documented surface.

**L20 · Low · Positional render-prop args**

- `(entries, budget, seqs)` at `timeline.tsx:70`, where `seqs` is keyed by object identity.
- Fix: `{({ entries, budget }) => …}`.

**L21 · Low · `.Tool` property on the tool object**

- `<Calculator.Tool/>` is an unusual shape.
- Fix: return the component itself, with its metadata attached (`const Calculator = createTool(...); <Calculator/>`).

**L22 · Low · React is both a dependency and a peer**

- `compiler-react/package.json:76,85` lists `react` as a dependency (`^19.2.4`) and a peer (`^19.0.0`), which risks two copies of React.
- Fix: peer only.

**L23 · Low · `__identity` dunder in the formatter API**

- `formatters/src/index.ts` (`f.__identity.id`). Fix: expose `formatter.id`.

**L24 · Low · Formatter naming mismatch**

- `<PlainText>` vs `textFormatter` vs id `"text"`. Fix: align on one name.

**L25 · Low · Base `createApp` requires `compiler`, and the README omits it**

- Quick-start readers who import from `@agentick/app` rather than `/react` get TS2345. Fix: always document `@agentick/app/react`.

**L26 · Low · `createToolGroup` drops handlers**

- It returns bare declarations, and app-level tools need a `tools` / `toolHandlers` map split that loses the validator (`app/src/harness.ts:636,705`).
- Fix: `createApp({ tools: [createdTool] })` should accept `CreatedTool` directly.

---

## Hero snippet

This typechecks with strict `tsc`. I ran the same component (swapping in `scriptedAdapter`) end to end:

- the system message and the "Upcoming trips" grounding section reached the model;
- the `ul` rendered as `- Lisbon\n- Kyoto`;
- `get_weather` appeared in `tools`;
- the user turn was folded in with no `<Timeline/>`.

```tsx
import { z } from "zod";
import { createApp } from "@agentick/app/react";
import { openai } from "@agentick/model-openai";
import { System, Section, createTool } from "@agentick/compiler-react";

const { Tool: Weather } = createTool({
  name: "get_weather",
  description: "Current weather for a city",
  inputSchema: z.object({ city: z.string() }),
  handler: async ({ city }) => `Sunny and 21°C in ${city}.`,
});

function TravelAgent({ user, trips }: { user: string; trips: string[] }) {
  return (
    <>
      <System>You are a concise travel assistant for {user}.</System>
      <Section title="Upcoming trips">
        <ul>
          {trips.map((trip) => (
            <li key={trip}>{trip}</li>
          ))}
        </ul>
      </Section>
      {trips.length > 0 && <Weather />}
    </>
  );
}

const app = await createApp(<TravelAgent user="Ada" trips={["Lisbon", "Kyoto"]} />, {
  model: openai("gpt-4o"),
});
```

It avoids the knob literal-inference trap, stateful setters and `use()` on purpose.

To add model-settable state (`useKnob`) or tool-written state to the hero, three changes are needed first:

- `useKnob` must widen its type (L9);
- state needs an updater form and a real `ctx.state` (L4, L10);
- the `use()` leak must be fixed (L1).

A single `agentick/react` import (L2) would cut the four import lines to two.
