# Spec: agentick's JSX runtime (wave 2c)

JSX without React. `jsxImportSource: "agentick"` compiles JSX to the function compiler's agent nodes (`render-rule.md` §3.1). Closes L17 / D-11 for agent files: agent intrinsics exist only in files that opt into this runtime.

## 1. Usage: one agent, three forms

```tsx
// React: agentick/react
import {
  createApp,
  Knobs,
  Message,
  Section,
  System,
  Timeline,
  Tool,
  useKnob,
} from "agentick/react";

function Agent() {
  const [verbose] = useKnob("verbose", false, { description: "Explain each step" });
  return (
    <>
      <System>You are a travel assistant.</System>
      <Section id="style" title="Style">
        {verbose ? "Explain each step." : "One sentence."}
      </Section>
      <Tool definition={searchFlights} />
      <Timeline>
        {({ entries }) => entries.map((e) => <Message key={e.message.id} {...e.message} />)}
      </Timeline>
      <Knobs />
    </>
  );
}
await createApp(<Agent />, { model });
```

```tsx
/** @jsxImportSource agentick */ // agentick JSX: no React installed
import {
  createApp,
  Knobs,
  Message,
  Section,
  System,
  Timeline,
  Tool,
  type AgentContext,
} from "agentick";

function Agent(_props: unknown, ctx: AgentContext) {
  const verbose = ctx.knob("verbose", false, { description: "Explain each step" });
  return (
    <>
      <System>You are a travel assistant.</System>
      <Section id="style" title="Style">
        {verbose ? "Explain each step." : "One sentence."}
      </Section>
      <Tool definition={searchFlights} />
      <Timeline>
        {({ entries }) => entries.map((e) => <Message key={e.message.id} {...e.message} />)}
      </Timeline>
      <Knobs />
    </>
  );
}
await createApp(() => <Agent />, { model });
```

```ts
// Functions: agentick
import { createApp, knobs, messages, section, system, timeline, tool } from "agentick";

await createApp(
  (ctx) => {
    const verbose = ctx.knob("verbose", false, { description: "Explain each step" });
    return [
      system("You are a travel assistant."),
      section({ id: "style", title: "Style" }, verbose ? "Explain each step." : "One sentence."),
      tool(searchFlights),
      timeline({ render: ({ entries }) => messages(entries) }),
      knobs(),
    ];
  },
  { model },
);
```

All three send identical model requests over two turns (`agentick/src/__tests__/jsx-parity.spec.ts`). The root is still a function: `createApp(() => <Agent />)`. A component is not a root: a component is `(props, ctx)`, a root `(ctx, props)`. The types don't catch `createApp(Agent)` when `Agent` declares `ctx` (the root's props infer as `AgentContext`); it fails at the first render.

## 2. The entry

- `agentick/jsx-runtime` exports `jsx`, `jsxs`, `Fragment` and the `JSX` namespace; `agentick/jsx-dev-runtime` exports `jsxDEV`, `Fragment`, `JSX`. Both re-export `@agentick/compiler/jsx-runtime` / `jsx-dev-runtime`, where the runtime lives: the compiler owns nodes, `component()` and the function compiler, and depends on nothing React. `jsxImportSource: "@agentick/compiler"` works too.
- Opt in per project (`"jsx": "react-jsx", "jsxImportSource": "agentick"` in tsconfig) or per file (`/** @jsxImportSource agentick */`). A Next.js app keeps React for its pages and marks agent files with the pragma, or the reverse.

## 3. How JSX maps to nodes

| JSX                                                 | Node                                                                                                                         |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `<message role="user">hi</message>`                 | `element("message", { role: "user" }, "hi")`: a lowercase tag is a contributor intrinsic, `children` become element children |
| `<Agent a={1} />`                                   | `deferred("Agent", (ctx, position) => Agent({ a: 1 }, ctx, position))`: resolved at render with that render's `ctx`          |
| `<Todos key="t" />`                                 | the deferred node's key: what `position.keep` / `onCommitOnce` attach to (`render-rule.md` §4.2)                             |
| `<OpenTodos title="x" />` (a `component()` factory) | the factory called with `{ title: "x", key }`: the same node `OpenTodos({ title: "x" })` returns                             |
| `<>…</>`                                            | `Fragment`, a component returning its children                                                                               |
| `{timeline()}`, `{OpenTodos({…})}`                  | builders and factories are agent nodes, so they are valid children: the JSX and function forms mix freely                    |

A component is `(props, ctx, position) => AgentNodes`, exported as `AgentComponent<P>`; `component()` takes the same function. Components are synchronous; a root may be `async`. A key on an intrinsic identifies nothing and is dropped: elements have no identity.

## 4. The capitalized components

Thin components over the builders, each in the package that owns its builder, exported from that package's root and from `agentick`:

| Component                                    | Over                              | Package               |
| -------------------------------------------- | --------------------------------- | --------------------- |
| `System`, `User`, `Assistant`, `Grounding`   | `system()` … `grounding()`        | `@agentick/compiler`  |
| `Section`, `Message`                         | `section()`, `element("message")` | `@agentick/compiler`  |
| `Model`                                      | `model()` (new, §6)               | `@agentick/compiler`  |
| `Tool` (`definition` or inline spec)         | `tool()` (inline: `defineTool`)   | `@agentick/tool`      |
| `Timeline` (render callback as `children`)   | `timeline()`                      | `@agentick/timeline`  |
| `Knobs` (render callback as `children`)      | `knobs()`                         | `@agentick/knobs`     |
| `Resources` (render callback as `children`)  | `resources()`                     | `@agentick/resources` |
| `McpServers` (render callback as `children`) | `mcpServers()`                    | `@agentick/mcp`       |

**Same names as `agentick/react`, on purpose.** The docs tabs read the same; the import line is the difference. The entry decides the runtime: `agentick` is agent nodes, `agentick/react` is React. Mixing them is a type error both ways: agentick JSX's `ElementType` is an intrinsic name or `(props, ctx, position) => AgentNodes`, and a React component returns a `ReactElement`; React's needs `(props) => ReactNode`, and an agentick component returns an `AgentElement`/`AgentDeferred`. At runtime a React element reaching the function compiler is `INVALID_NODE` (`render-rule.md` §6.2).

## 5. The `JSX` namespace

Exported from the runtime module only. No `declare global`, no `declare module "react"`. TypeScript reads it only for files whose JSX import source is `agentick`, so `<message>`, `<tool>` and `<json>` don't exist in DOM files of the same program. L17 stays open for `agentick/react`: compiler-react still augments React's global `JSX` (`jsx-intrinsics.ts`); its fix is the same move (a `@agentick/compiler-react/jsx-runtime`), a separate change (`TODO(l17-react)`).

- `Element` = `AgentNode`; `ElementType` as §4; `ElementChildrenAttribute` = `children`; `IntrinsicAttributes` = `{ key?: string }`.
- `IntrinsicElements`: every built-in contributor intrinsic typed with its contributor's props (`MessageProps`, `SectionProps`, `ToolProps`, `ModelProps`, the block props, …) plus `children`, the semantic HTML tags (`p`, `h1`–`h6`, `ul`, `li`, `strong`, `table`, …), and hyphenated application tags (`<relevant-context>`).

## 6. What doesn't exist here, and what replaces it

| React                                                            | agentick JSX                                                                             |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `useKnob`, `useSessionState`, `useHistory`, `useAgentContext`, … | the component's `ctx` (`ctx.knob`, `ctx.state`, `ctx.history`, …; `render-rule.md` §1.2) |
| `useState`, `useRef`                                             | `position.keep` under a `key`; durable state in `ctx.state`                              |
| context providers                                                | props and closures                                                                       |
| `useData`, Suspense                                              | `await` in the root                                                                      |
| `useOn*`, `useGuardToolDispatch`, `useTransform*`                | `hook` / `guard` / `use` on the app or session                                           |

**`<Model>`.** The function compiler already collects the `model` intrinsic and `ctx.bridges.models` is a base slot, so the missing piece was a builder: `model({ model, ...settings })` registers the source under a ref kept at its position (key `model`) and emits `<model modelRef …settings>`; without `model` it only tunes settings. `<Model>` is that builder as a component. The root re-runs every step, so hoist the source: `<Model model={openai("gpt-4o")} />` inline builds a new source each step, re-registers it, and logs `MODEL_RESOLUTION_UNSTABLE` (the React `<Model>` has the same hazard, less often).

## 7. Gaps vs React (stated on the docs tabs)

- `<Timeline onEvict>`, momentary knobs, `<Knobs.Provider>`/`<Knobs.Controls>`: need an effect phase (`TODO(timeline-on-evict)`, `TODO(fn-momentary-knob)`).
- Formatter scopes (`<Markdown>`, `<XML>`, `<FormatScope>`), `<Output>`, `<ProviderTool>`, `<ToolGate>`/`useGate`, `<Compaction>`: no builders yet (`render-rule.md` §2.2). `<formatted>`, `<output>` and `<provider-tool>` exist as raw intrinsics.
- Capitalized content-block components (`<Text>`, `<Code>`, `<Json>`, `<H1>`, `<List>`, `<Table>`): use the intrinsics (`<code language="ts">`, `<json data={…}>`, `<h1>`, `<ul>`).
