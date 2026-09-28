# Spec: agentick's JSX runtime (wave 2c)

JSX without React. `jsxImportSource: "agentick"` compiles JSX to the function compiler's agent nodes (`render-rule.md` §3.1). Closes L17 / D-11 for agent files: agent intrinsics exist only in files that opt into this runtime.

## 1. Usage: one agent, three forms

```tsx
// React: agentick/react
import { createApp, Message, Section, System, Timeline, useKnob } from "agentick/react";

function Agent() {
  const [verbose] = useKnob("verbose", false, { description: "Explain each step" });
  return (
    <>
      <System>You are a travel assistant.</System>
      <Section id="style">{verbose ? "Explain each step." : "One sentence."}</Section>
      <Timeline>
        {({ entries }) => entries.map((e) => <Message key={e.message.id} {...e.message} />)}
      </Timeline>
    </>
  );
}
await createApp(<Agent />, { model });
```

```tsx
/** @jsxImportSource agentick */ // agentick JSX: no React installed
import { createApp, Message, Section, System, Timeline, type AgentContext } from "agentick";

function Agent(_props: unknown, ctx: AgentContext) {
  const verbose = ctx.knob("verbose", false, { description: "Explain each step" });
  return (
    <>
      <System>You are a travel assistant.</System>
      <Section id="style">{verbose ? "Explain each step." : "One sentence."}</Section>
      <Timeline>
        {({ entries }) => entries.map((e) => <Message key={e.message.id} {...e.message} />)}
      </Timeline>
    </>
  );
}
await createApp(() => <Agent />, { model });
```

```ts
// Functions: agentick
import { createApp, messages, section, system, timeline } from "agentick";

await createApp(
  (ctx) => {
    const verbose = ctx.knob("verbose", false, { description: "Explain each step" });
    return [
      system("You are a travel assistant."),
      section({ id: "style" }, verbose ? "Explain each step." : "One sentence."),
      timeline({ render: ({ entries }) => messages(entries) }),
    ];
  },
  { model },
);
```

All three send identical model requests over two turns; the parity test (`agentick/src/__tests__/jsx-parity.spec.ts`) adds a tool and `knobs()`. The root is still a function: `createApp(() => <Agent />)`. A component is not a root: a component is `(props, ctx)`, a root `(ctx, props)`. The types don't catch `createApp(Agent)` when `Agent` declares `ctx` (the root's props infer as `AgentContext`); it fails at the first render.

## 2. The entries

| `jsxImportSource` | Module                                      | Functions                      | `JSX` namespace                     |
| ----------------- | ------------------------------------------- | ------------------------------ | ----------------------------------- |
| `agentick`        | `@agentick/compiler/jsx-runtime` (no React) | agent nodes                    | agent intrinsics + agent components |
| `agentick/react`  | `@agentick/compiler-react/jsx-runtime`      | React's, re-exported unchanged | React's + the agent intrinsics      |
| `react` (default) | React                                       | React's                        | React's only                        |

Each has a `jsx-dev-runtime` twin. Inside this repo, packages use the scoped names (`@agentick/compiler`, `@agentick/compiler-react`), since they can't depend on the metapackage.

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

Thin components over the builders, each in the package that owns its builder, exported from that package's root and from `agentick`: `System`, `User`, `Assistant`, `Grounding`, `Section`, `Message`, `Model` (`@agentick/compiler`); `Tool`, with `definition` or an inline spec (`@agentick/tool`); `Timeline`, `Knobs`, `Resources`, `McpServers` (their packages), each taking its render callback as `children`.

**Same names as `agentick/react`, on purpose.** The docs tabs read the same; the import line is the difference. The entry decides the runtime: `agentick` is agent nodes, `agentick/react` is React. Mixing them is a type error both ways: agentick JSX's `ElementType` is an intrinsic name or `(props, ctx, position) => AgentNodes`, and a React component returns a `ReactElement`; React's needs `(props) => ReactNode`, and an agentick component returns an `AgentElement`/`AgentDeferred`. At runtime a React element reaching the function compiler is `INVALID_NODE` (`render-rule.md` §6.2).

## 5. The `JSX` namespace

Exported from the runtime module only. No `declare global`, no `declare module "react"`. TypeScript reads it only for files on that import source, so `<message>`, `<tool>` and `<json>` don't exist in DOM files of the same program. The same holds for `agentick/react`: compiler-react's global `declare module "react"` augmentation is deleted, and its intrinsics (`AgentIntrinsicElements`) reach only files on `agentick/react`. Capitalized React components (`<System>`, `<Timeline>`) need no pragma; only lowercase intrinsics do.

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

## 8. TypeScript setup

Setups, by what the program holds. The pragma and tsconfig forms are equivalent; bundlers (esbuild, Vite, Next) read both.

**A React app with agents** (Next.js, Vite). Keep `"jsxImportSource": "react"`. Agent files built with React components need nothing; one that writes intrinsics (`<message>`, `<json>`) adds `/** @jsxImportSource agentick/react */`; one written for the function compiler adds `/** @jsxImportSource agentick */`.

**An agent-only project.** `"jsx": "react-jsx"` and `"jsxImportSource": "agentick"` (function compiler, React not installed) or `"agentick/react"` (React compiler).

**A monorepo, or a folder of agents.** An `agents/tsconfig.json` sets the source once:

```json
{
  "extends": "../tsconfig.json",
  "compilerOptions": { "jsx": "react-jsx", "jsxImportSource": "agentick" }
}
```

| Compiler                             | Needs            |
| ------------------------------------ | ---------------- |
| function compiler, builders          | no JSX setting   |
| function compiler, JSX               | `agentick`       |
| React compiler, components           | `react`          |
| React compiler, lowercase intrinsics | `agentick/react` |

A React element handed to the function compiler fails at mount with `UnsupportedRoot` naming both fixes: use `agentick/react`, or add `/** @jsxImportSource agentick */` to the file that builds it.
