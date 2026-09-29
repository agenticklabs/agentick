# Site structure

Draft for review, 2026-09-28. Assumes decisions D-01 to D-17 in `DX-LEDGER.md` as agreed. Vocabulary follows `GLOSSARY.md`.

## Principles

1. **Run something first, concepts second.** The quickstart comes before any mental model. The root README already does this; the old site didn't.
2. **One capability, one page, one template.** Every capability page has the same shape (below), so readers learn the site once.
3. **Every code block is a real file.** Pages import examples from a typechecked workspace package; nothing is pasted into MDX. Twoslash hover shows real types.
4. **Status is visible.** Every capability page and every example carries a badge from the inventory: Shipped, Shipped\* (works, with caveats in a popover) or Planned. Planned things never appear in a typechecked example.
5. **Two Reacts, said once and early.** Agent components run on the server and render context for the model; UI hooks run in the browser and render a session for a person. One diagram, on the quickstart and on the mental-model page.
6. **One tab per compiler.** Every example is a `CompilerTabs` block with one tab per compiler: React (the default), Function, and any compiler added later. The chosen compiler is remembered site-wide, so picking one switches every block on every page. A tab the compiler can't serve yet says "Not available in this compiler yet" with a one-line reason instead of disappearing. Each tab is a real file (`src/react/…`, `src/function/…`), and each example has a parity test asserting both compilers send identical model requests. This is how the site proves capability lives in the framework (D-17): the same agent, on more than one runtime.
7. **Examples show possibility, not prescription.** The framework takes no position on how a harness should be built. Examples are chosen to show what's possible (dynamic tools, reactive configuration, a model that changes mid-run) and say so. Best-practice guidance, where the site offers any, is labelled as such and kept separate from the examples.
8. **Configuration renders.** Wherever a setting can live in the tree (`<Model>`, `<MCP>`, `<Sandbox>`, `<Output>`, generation settings), the docs show the tree form first and the `createApp` option second.

## Top navigation

`Docs` · `Examples` · `API` · `Blog` · `GitHub`

The API section is generated TypeDoc for public packages only (not the internal ones). The glossary and status pages sit under Docs → Reference.

## Docs sidebar

Each page's status is its lowest-status dependency today. **Bold** marks a launch blocker: the page can't honestly exist until the linked ledger item lands.

### Start

| Page           | Content                                                                                                                  | Status                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Introduction   | What a harness is; what agentick is and isn't; the two Reacts diagram.                                                   | —                                                    |
| **Quickstart** | Install, a weather agent with one tool in three compiler tabs, streamed from a real model (Anthropic; OpenAI in a note). | Written; the install line waits on public npm (F-02) |
| Mental model   | App → session → run → step. The tree re-renders before every step. Only what you render reaches the model.               | Shipped                                              |

### Build the harness

Agent components: what the model sees and can do.

| Page                       | Content                                                                                                                                        | Status                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Context                    | `<System>`, `<Section>`, messages, plain HTML as markup, your own hyphenated tags, formatters.                                                 | Shipped\* (tables B-07)                                                 |
| Tools                      | `createTool`, `<Weather/>`, `<Tool/>`, conditional tools, props overriding defaults, errors vs failures, who can call a tool.                  | **Shipped\* until D-01 ships**                                          |
| Conversation               | The timeline is in context by default; `<Timeline>` to reshape it; compaction; persistent stores.                                              | Shipped                                                                 |
| State                      | Where state lives: `useState`, `useSessionState` (hidden from the model), `useKnob` (the model can see and change it), `ctx.state` from tools. | Shipped\* (F-12)                                                        |
| The loop                   | Steps, max steps, gates (`useGate`, `stopOnTools`), `useLoopControl`, lifecycle hooks.                                                         | Shipped                                                                 |
| Structured output          | `<Output>`, `send({ output })`, how it works on providers without native JSON.                                                                 | Shipped                                                                 |
| Asking the user            | `ctx.elicit`: confirm, select, forms, URLs; the confirmation decision table.                                                                   | Shipped                                                                 |
| Background tasks           | `ctx.tasks.submit`, progress, waking the model, detached work.                                                                                 | Shipped                                                                 |
| Resources, prompts, skills | Three ways to give the model material: chosen by the app, the user, or the model.                                                              | Shipped                                                                 |
| MCP                        | Connect servers (`defineMCP`, `<MCP/>`); serve your tools as an MCP server.                                                                    | **Shipped\*: `withMCP` today; `defineMCP` and `<MCP/>` Planned (D-03)** |
| Sandbox and code           | Shell and file tools in a jail; running model-written programs with budgets; choosing a runtime.                                               | Shipped\*                                                               |
| Branching and delegation   | `fork`, `reply`, sub-agents with `ctx.delegation`.                                                                                             | Shipped                                                                 |
| Models                     | Choosing a model, per-subtree `<Model>`, retry and fallback, caching, reasoning, the provider table.                                           | Shipped\* (`<Model>` Planned, D-02)                                     |

### Control the run

| Page              | Content                                                                                           | Status                        |
| ----------------- | ------------------------------------------------------------------------------------------------- | ----------------------------- |
| Interceptors      | Before/after/around any operation, at app, session and tree level; the ordering.                  | Shipped (session typing A-04) |
| Human in the loop | One decision table across tool annotations, `ctx.elicit`, confirmation interceptors, UI approval. | Shipped                       |
| Observability     | Logs, traces, metrics from `ctx`; OpenTelemetry export; `app.events()`.                           | Shipped                       |

### Put a UI on it

UI hooks: rendering a session for a person.

| Page                | Content                                                                                                                                                                                              | Status                              |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| **Chat**            | `useChat`: messages, streaming, stop, errors, optimistic sends. A UI hook for the browser; transport comes from `<AgentickProvider>`. React Native is held for later (needs a WebSocket smoke test). | **Planned (F-03). Launch blocker.** |
| Client              | `createClient`, sessions, live views, `useHandle`.                                                                                                                                                   | Shipped                             |
| Approvals in the UI | Rendering asks and tool confirmations; confirm policies.                                                                                                                                             | Shipped                             |
| Browser tools       | Tools that run in the browser, called by the model on the server.                                                                                                                                    | Shipped                             |
| Custom channels     | Streaming app-specific state to the UI.                                                                                                                                                              | Shipped\*                           |

### Drive a session

Your own code, no JSX: the imperative side of an app. Every page runs its code against the scripted model and shows the printed output.

| Page                       | Content                                                                                                                                                                                 | Status  |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Apps and sessions          | `createApp`, `app.createSession({ sessionId })`, reopening by id, `session.close()`.                                                                                                    | Shipped |
| Sending and streaming      | `session.send`, `handle.result`, `handle.events()` for `content-delta`, `handle.abort()`.                                                                                               | Shipped |
| Writing to the timeline    | `session.timeline.append(...)`; the appended entry reaches the model on the next send.                                                                                                  | Shipped |
| The session's layers       | `session.knobs`, `session.tools.dispatch` (needs `"dispatch"` exposure; tree tools mount on first send), `resources`, `skills.run`, `prompts.invoke`, `model.setModel`, `tasks.submit`. | Shipped |
| Branching                  | `session.fork()`, `session.reply(entryId)`.                                                                                                                                             | Shipped |
| Rendering the conversation | `<Timeline>` (default and render prop) vs `useTimeline()` + `<Message>`; rendering entries yourself without `<Timeline>` duplicates the conversation.                                   | Shipped |

### Deploy

| Page            | Content                                                                                                                                                                                | Status                                                                                                |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **Next.js**     | The ~10-line recipe: a `globalThis` gateway singleton, your own `identity`, `runtime = "nodejs"`, one instance. No wrapper package (deferred until the recipe is proven).              | **Launch blocker on the core fixes it needs** (B-25, B-27, gateway compiler default, creation order). |
| Gateway         | Hosting apps; transports (HTTP, WebSocket, Unix socket, in-process).                                                                                                                   | Shipped                                                                                               |
| Auth            | Identity at ingress, authorization policies, owner and actor.                                                                                                                          | Shipped\* (F-05 default)                                                                              |
| Persistence     | Data is store-based: every piece of state sits behind a store protocol, in-memory by default. The table of stores, what each holds, what survives a restart, and the shipped adapters. | Shipped\* (A-07, D-19)                                                                                |
| Writing a store | Implement a protocol for your database and certify it with the conformance suite.                                                                                                      | Shipped (journal suite private, X1)                                                                   |
| Where it runs   | Long-lived Node today; serverless and edge Planned (D-08).                                                                                                                             | —                                                                                                     |
| Connectors      | Telegram, SMS, webhooks as sessions.                                                                                                                                                   | Shipped                                                                                               |

### Test

| Page    | Content                                                        | Status           |
| ------- | -------------------------------------------------------------- | ---------------- |
| Testing | Scripted models, test doubles.                                 | Shipped\* (F-18) |
| Evals   | `defineEval`, matrices across models, pass@k, judges, reports. | Shipped          |

### Extend

| Page                    | Content                                                                                  | Status                                           |
| ----------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------ |
| How capabilities work   | `defineX()` + slot + `ctx` + compiler wrappers; why capability lives below the compiler. | Shipped as a pattern (A-01 limits third parties) |
| Writing a capability    | Build your own, end to end, including its React wrapper.                                 | **Shipped\* until A-01**                         |
| Writing a model adapter | `defineLanguageModelAdapter`.                                                            | Shipped                                          |
| Writing a compiler      | The contract a compiler implements.                                                      | Planned (D-17)                                   |

### Reference

| Page                     | Content                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| Status                   | Every capability with its badge; generated from the inventory file so it can't drift.        |
| Tools the framework adds | `knob_set`, `skill_*`, `resource_*`, `task_*`: what each does and how to turn it off (N-30). |
| Glossary                 | The public terms.                                                                            |
| API                      | TypeDoc.                                                                                     |

## Capability page template

Adopted from the existing v2 MCP and resources pages, which already work this way.

1. **One-paragraph mental model.** What it is, in React terms.
2. **Smallest complete example.** One tab per compiler (React default, preference remembered); a gap is shown as "Not available in this compiler yet", with its reason.
3. **The details.** Example-led sections, one idea each.
4. **When not to use it.** And the traps.
5. **API.** A compact table linking to TypeDoc.
6. **See also.**

The status badge sits under the page title. A Shipped\* page lists its caveats in a callout right below the badge.

## Examples

Each is a runnable project in the public repo, typechecked in CI, with a page showing the key files. The examples index opens with one line: these show what's possible, not how you must build.

| Example               | Shows                                                | Status                          |
| --------------------- | ---------------------------------------------------- | ------------------------------- |
| Travel agent          | Props, lists, conditional tools. The home-page hero. | Shipped\* (D-01 shape)          |
| Coding agent          | Sandbox, shell and file tools, approvals.            | Shipped (today's `.Tool` shape) |
| Issue triage over MCP | MCP servers next to local tools.                     | Shipped\*                       |
| Chat app (Next.js)    | Agent components + UI hooks + route handler.         | Planned (F-03, F-04)            |
| Deploy with progress  | Background task, progress in the UI.                 | Shipped                         |
| Model shoot-out       | Eval matrix across providers.                        | Shipped                         |

## Public repo layout

The public repo holds no source (see memory: public showcase repo).

```
README.md          install, the hero example, links
AGENTS.md          how coding agents should use agentick: imports, patterns, traps
llms.txt           index of every docs page as markdown, for agents
docs/              the site (Next.js + Fumadocs)
examples/          the runnable examples above; each also a docs source
skills/            agent skills: "build a tool", "add MCP", "put a UI on it"
```

Every docs page is also served as raw markdown at the same path with `.md`, so an agent can read it without scraping HTML.
