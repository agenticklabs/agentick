# Home page copy

Draft for review, 2026-09-28. Layout notes are in _italics_. Status tags in `[brackets]` are for review only and come from `INVENTORY.md`; on the live page, Shipped\* and Planned items carry their badge. Every code block becomes a real file in the examples package before launch.

Voice: precise, no narrative adjectives, no superlatives. Let the code carry the appeal.

Examples show what's possible, not what's recommended. They're chosen to show dynamism and reactivity: tools that appear with state, a model that changes with a knob, configuration that renders. None of them is a best practice the framework enforces; readers derive their own designs from them.

---

## 1. Hero

_Centered, generous whitespace. Headline, one-sentence subhead, install line with a copy button, two buttons._

**Headline**, pick one:

- A. **Build harnesses the way you build apps.**
- B. **React, rendered for models.**
- C. **Applications for models.**

Recommendation: A. It names the category and makes the promise in words the audience already uses. B is the better line for the second section, where the code proves it. C is the best idea but needs a sentence of explanation, so it works as the closing line, not the opener.

**Subhead:**

> agentick is a React framework for building harnesses: the context, tools and senses that let a model act in the world. Your components render what the model sees, and every step re-renders it.

**Install:** `[Planned: F-01, F-02]`

```sh
npm i agentick @agentick/model-anthropic
```

**Buttons:** `Get started` → Quickstart · `Read the docs` → Introduction

---

## 2. The idea in one screen

_Two panes side by side, stacked on mobile. Left: the code, with Twoslash hovers. Right: "What the model sees", the compiled context for the same props. A small toggle under the right pane flips `trips` to an empty list, and the right pane updates: the trips section empties and `get_weather` disappears from the tool list. That toggle is the whole pitch._

**Heading:** React, rendered for models.

**Body:**

> An agent is a component. Props, lists, conditions and composition work the way you expect. The difference is the render target: instead of DOM, your tree becomes the model's context.

**Left pane:** `[Shipped: examples/travel-agent/src/hero.tsx, typechecked, with <Model> in the tree]`

```tsx
import { createApp, createTool, Model, System, Section } from "agentick";
import { anthropic } from "@agentick/model-anthropic";
import { z } from "zod";
import { getForecast } from "./weather";

const Weather = createTool({
  name: "get_weather",
  description: "Current weather for a city",
  inputSchema: z.object({ city: z.string() }),
  handler: ({ city }) => getForecast(city),
});

function TravelAgent({ user, trips }: { user: string; trips: string[] }) {
  return (
    <>
      <Model model={anthropic("claude-sonnet-5")} />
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

const app = await createApp(<TravelAgent user="Ada" trips={["Lisbon", "Kyoto"]} />);
```

_Review note: the model is part of the tree, not app config. That's the point of the section: configuration renders too. D-02 shipped (99bf52bf9); the typechecked file declares `<Model>`._

_Compiler note: the function compiler landed (49a94c6ce). The hero code pane is a compiler-tabs block (React default, preference remembered; `examples/travel-agent/src/{react/hero.tsx,function/hero.ts}`) with one line under it: "The same agent runs on React or on plain functions." The function hero sets the model in `createApp` (no `model()` builder yet)._

**Right pane, "What the model sees":** `[Shipped: verified runtime output, today's shape]`

```
system   You are a concise travel assistant for Ada.

context  # Upcoming trips
         - Lisbon
         - Kyoto

tools    get_weather(city: string)
         Current weather for a city
```

_Review note: today every tool schema also gets a required `_summary` field (narration, on by default). The pane above assumes D-07 turns it off by default. If D-07 doesn't land, the pane must show it._

---

## 3. You already know this

_Three cards in a row, stacked on mobile. Each: a short heading, one sentence, a snippet of at most six lines._

**Heading:** Everything you know about React still applies.

**Card 1: Conditions decide what the model can do.** `[Shipped]`

> Mount a tool and the model can call it. Unmount it and it's gone on the next step.

```tsx
{
  user.isAdmin && <DeleteAccount />;
}
{
  phase === "review" ? <Approve /> : <Draft />;
}
```

**Card 2: State changes the next step.** `[Shipped\*: F-12]`

> The tree re-renders before every model call. Give the model a knob and it can change its own instructions.

```tsx
const [verbose] = useKnob<boolean>("verbose", false, {
  description: "Explain each step",
});
return (
  <>
    <System>You are a support assistant.</System>
    <Timeline />
    <Section id="style">{verbose ? "Explain step by step." : "Be terse."}</Section>
    <Knobs />
  </>
);
```

**Card 3: Hooks see the run.** `[Shipped]`

> React to tool calls, steps and errors from inside the tree.

```tsx
useOnToolEnd((call) => {
  if (call.name === "submit" && call.outcome === "succeeded") {
    loop.stopAfterTick("done");
  }
});
```

**Card 4: Configuration is state too.** `[Shipped: the component from the public repo's examples/drive-a-session/src/model-knob.tsx, run with the scripted model]`

> The model, its settings and its capabilities are components, so they change with state like everything else.

```tsx
const [hard] = useKnob<boolean>("hard_problem", false, {
  description: "Set when the task needs deeper reasoning",
});
return (
  <>
    <Model model={hard ? deep : fast} />
    <System>Answer the question.</System>
    <Timeline />
    <Knobs />
  </>
);
```

_Layout: four cards in a 2×2 grid. Cards 2 and 4 render `<Knobs />` last, after `<Timeline />` (volatile content last keeps the prompt-cache prefix), and use `useKnob<boolean>`. Card 4's run prints the fast model's answer, then the deep model's after `hard_problem` is set._

_Review note: card 3 shows `stopAfterTick`. If D-14 renames tick to step, this becomes `stopAfterStep`._

---

## 4. What a harness needs

_A grid of capability tiles: two columns on desktop, one on mobile. Each tile is a heading, one sentence, and a link to its docs page. No icons, or one monochrome glyph each at most. The status badge appears only on tiles that aren't Shipped._

**Heading:** What a harness needs, as components.

| Tile                     | Sentence                                                                                                                                         | Status    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| Tools                    | Typed functions the model can call, mounted where they apply.                                                                                    | Shipped   |
| Conversation             | History is in context by default. Trim, summarize or reshape it with `<Timeline>`.                                                               | Shipped   |
| Asking the user          | Stop mid-run to confirm, choose or fill a form, then continue with the answer.                                                                   | Shipped   |
| Background tasks         | Start long work from a tool, report progress, wake the model when it's done.                                                                     | Shipped   |
| MCP                      | Connect any MCP server, or serve your own tools as one.                                                                                          | Shipped\* |
| Sandbox and code         | Shell and file access in an OS jail; model-written programs with time and memory budgets.                                                        | Shipped\* |
| Branching and sub-agents | Fork a conversation, reply in a thread, hand work to another agent.                                                                              | Shipped   |
| Interceptors             | Allow, block or rewrite any operation: a tool call, a model request, a message.                                                                  | Shipped   |
| Structured output        | Ask for a typed result and get it validated, on every provider.                                                                                  | Shipped   |
| Evals                    | Test behaviour across models with repeated trials and pass@k.                                                                                    | Shipped   |
| Storage                  | Every piece of state sits behind a store protocol. In memory by default; implement the protocol for your database and run its conformance suite. | Shipped\* |

_Review note: the budget contract has `timeMs`, `memoryMb` and `outputBytes`; which runtimes enforce `memoryMb` isn't verified yet (`secureExec` leaves output uncapped). Confirm per runtime before printing "memory"._

---

## 5. A coding agent in a sandbox

_A compiler-tabs block: React (`examples/coding-agent/src/react/coder.tsx`, read from disk) and Function ("Not available in this compiler yet" until the function compiler lands). One sentence above, one note below._

**Heading:** A coding agent in a sandbox.

**Above:** Shell and file tools inside a jail, with the person approving anything outside the allow list.

**React tab:** `[Shipped\*: tree-scoped <Sandbox>]` `<Sandbox provider={localProvider()} allow={…}>` wrapping `<System>` and `<Bash />`, `<ReadFile />`, `<WriteFile />`, `<EditFile />`; `createApp(<Coder />, { model, extensions: [withSandbox()] })`. Without `withSandbox()` (or a `sandbox:` option) the first send fails: "<Sandbox> requires the sandbox extension".

**Function tab:** the same agent on the function compiler, with the `sandbox` option and the four tools, once that compiler lands. The earlier "Without JSX" tab (`createElement(System, …)` plus `sandbox:` and `tools:`) is retired: the function compiler replaces it.

**Below:** Two `<Sandbox>` elements with the same `id` silently overwrite each other. On macOS the sandbox is a real OS jail, and it tells you when one isn't available.

_Verified 2026-09-28 with the scripted model: the React tab, and `<Sandbox>` with `sandbox: {}` instead of `withSandbox()`, register the four tools and a `"primary"` sandbox; `<Sandbox>` with neither fails on first send._

---

## 6. One agent, every channel

_Split: a small diagram on the left (the gateway in the centre; browser, terminal, Telegram and another service around it), code on the right. Badge only what isn't Shipped._

**Heading:** One agent, every channel.

**Body:**

> The gateway hosts your apps and answers on HTTP, WebSocket and Unix sockets, and connectors turn a source such as Telegram or SMS into sessions. Every request carries who is calling, and your authorizer decides what they can do.

**Code:** `examples/gateway/src/gateway.tsx` in the public repo: `createGateway`, `allow`, HTTP and WebSocket transports from `agentick/server`, two apps (`support`, `travel`), HTTP + WebSocket + Unix socket server transports, a static-token `authSource`, `authorizer: allow({ sessions: "own" })`, and an inline `defineConnector` fed by a webhook emitter. `[Shipped\*: the transports row. Connectors, authentication and authorizer helpers Shipped.]`

**Diagram:** Browser (`useChat` over HTTP) `[Planned: F-03]` · Terminal (Unix socket) · Telegram (a connector you write; no packaged Telegram connector) · Another service (HTTP or WebSocket).

---

## 7. Put a UI on it

_Split: a short diagram on the left (agent components on the server → gateway → UI hooks in the browser), code on the right._

**Heading:** Two Reacts, one session.

**Body:**

> Agent components render the model's context on the server. UI hooks render the same session for a person in the browser: messages, streaming text, approvals, background tasks.

`[Planned: F-03. Launch blocker.]`

```tsx
"use client";
import { useChat } from "agentick/client/react";

export function Chat() {
  const { messages, streaming, send, stop } = useChat({ app: "travel" });
  return <ChatView messages={messages} streaming={streaming} onSend={send} onStop={stop} />;
}
```

_Review note: shipping the home page with a Planned hero section is the one exception I'd refuse. `useChat` and the Next.js route (F-04) gate the launch, or this section shows today's `useHandle(session.timeline)` with the honest 116-line caveat, which would weaken the page._

---

## 8. Models

_One line of provider names as text. No logos until each provider has a live smoke test._

**Heading:** Any model.

**Body:** Anthropic, OpenAI and Google natively, plus every provider the Vercel AI SDK supports. Switch per app, per session, or per part of the tree.

`[Shipped\*: provider claims are stub-verified only.]`

---

## 9. Closing

_Centered. One line, one button._

> **Applications for models.** Build the world they work in.

**Button:** `Start building` → Quickstart

---

## Launch dependencies from this page

The home page as drafted needs these to land, in this order of weight:

1. F-01, F-02: the `agentick` metapackage, published publicly.
2. F-03: `useChat`, served by the Next.js recipe (section 7). The recipe needs the gateway core fixes (B-25, B-27, compiler default, creation order); the `agentick/next` package is deferred.
3. D-01: the `createTool` component shape (sections 2 and 5). D-02: `<Model>` (sections 2 and 3).
4. D-07: narration off by default (section 2's right pane).
5. B-14: duplicate sandbox ids (section 6's React tab).
6. A live provider smoke test before any provider appears by name as supported (section 8).
