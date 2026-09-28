# Public vocabulary

The words the site uses, and the words it never uses. Draft; the definitions assume decisions D-12 to D-15 in `DX-LEDGER.md` go as recommended. Source: `research/docs.md` §5–6.

## Terms a user learns

Each definition is written for a React developer.

| Term                                  | Definition                                                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Harness**                           | What you build with agentick: the world around a model, its instructions, tools, context and senses. The product noun, never a class name.                                      |
| **Agent**                             | A React component tree whose render output is the model's context instead of DOM.                                                                                               |
| **App** (`createApp`)                 | The runtime you create once with your root agent element and a model. It creates sessions.                                                                                      |
| **Session**                           | One ongoing conversation with its own state and history; a mounted root that lives across many requests.                                                                        |
| **Run** (`send`)                      | One `send()`: the work from a message to the model's final answer. Returns a handle you can stream or await. The API calls it an execution.                                     |
| **Step**                              | One model call inside a run. The tree re-renders before every step, so each call sees current state. The API calls it a tick (see D-14).                                        |
| **Context**                           | Everything your tree renders for the model: instructions, sections, tools, the conversation. Only what you render reaches the model.                                            |
| **Components**                        | Built-in elements that describe the context (`<System>`, `<Section>`, `<Message>`), the way `<div>` describes DOM. Plain HTML works too. Any lowercase hyphenated tag is yours. |
| **Tool** (`createTool`)               | A typed function the model can call. It exists only while it's mounted.                                                                                                         |
| **Timeline**                          | The conversation history. It's in context by default; render `<Timeline>` to trim, summarize or reshape it.                                                                     |
| **Knob** (`useKnob`)                  | State the model can see and change: a controlled input the model operates.                                                                                                      |
| **Session state** (`useSessionState`) | Durable per-session state the model never sees.                                                                                                                                 |
| **Gate** (`useGate`)                  | A condition that keeps the run going until it's satisfied, such as "tests must pass before you finish".                                                                         |
| **Interceptor**                       | Code that runs before or after an operation (a tool call, a message append) and can allow, block, delay or rewrite it.                                                          |
| **Asking the user** (elicitation)     | The agent asking the human a typed question mid-run and waiting for the answer. Prose says "ask"; the API says `elicit`.                                                        |
| **Task**                              | Long-running background work started from a tool, with status you can watch and results you can await.                                                                          |
| **Skill**                             | A markdown document the model can list and read on demand instead of carrying it in every prompt.                                                                               |
| **Gateway**                           | The server that hosts your apps over HTTP or WebSocket, with authentication.                                                                                                    |
| **Client** / **UI hooks**             | The browser side: connects to a gateway and exposes live views of a session that plug into React.                                                                               |

## Two Reacts

The site must say this on page one, with a diagram:

- **Agent components** run on the server and render context for the model.
- **UI hooks** run in the browser and render a session for a human.

## Replace in prose

| Internal word               | Public word                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| fold                        | reduce, derived from                                                                                                                  |
| projection (timeline sense) | view, what the model sees                                                                                                             |
| hydrate                     | load, restore                                                                                                                         |
| principal                   | owner: the identity a session belongs to                                                                                              |
| actor                       | who is acting: the identity doing this run when it isn't the owner (a teammate, a delegated agent). Absent means the owner is acting. |
| wire                        | over the network, remote                                                                                                              |
| dialect                     | provider format                                                                                                                       |
| execution                   | run                                                                                                                                   |
| tick                        | step                                                                                                                                  |
| hooks (interceptor sense)   | interceptors                                                                                                                          |
| exposure                    | who can call this tool                                                                                                                |
| IR / RenderedTree           | the compiled context (one deep-dive page only)                                                                                        |

## Never on the public site

`XHarness` class names and "harness" meaning a class, bridge / `HookBridges` / `useBridges`, substrate, journal, bus, inbox, envelope, spine, door, lane, seam, surface / surfacing, slot (augmentation sense), projection (compiler sense), fiber, genesis, trunk, facet, `.fx`, Effect, `CommandExposure`, "addressable", dynamic-command lane, wire extension, `CheckpointCapable`, ADR or blueprint numbers, `-next`, and every v1 name (`createAgent`, `@agentick/core`, `OpenAIModel`, `useContinuation`, procedures, `ExecutionRunner`, `audience`).
