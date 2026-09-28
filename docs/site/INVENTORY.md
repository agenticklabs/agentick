# Capability inventory

What agentick v2 can do today, as verified against `feat/v2` @ `db029c01c` on 2026-09-28. The docs site may claim a capability only at the status listed here. Private material: it stays in the source repo.

Evidence (file:line, tests, runnable probes) lives in `research/<area>.md`. Each row names its report.

## Status vocabulary

These map one-to-one onto the site's badges.

| Badge       | Meaning                                                                                                                            |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **Shipped** | Implemented, exported, tested, and verified by typecheck or probe.                                                                 |
| **Preview** | Works, with named caveats a user will hit. The site shows the caveat next to the example.                                          |
| **Planned** | Documented or typed somewhere, but not real. The site shows it only with a loud Planned badge, and never in a typechecked example. |

## Verification caveats that apply everywhere

- **No provider test calls a real API.** Anthropic, OpenAI and Google are tested against stubbed SDK clients; the AI SDK bridge against `MockLanguageModelV2`. Provider rows are "stub-verified". A live smoke suite is a precondition for the site's provider matrix.
- **Packages are not installable publicly yet.** v2 packages (`1.0.0-next.N`) are not on registry.npmjs.org; public `agentick@0.15.4` is v1. The npm publish target exists (`scripts/publish.mjs npm`) and is blocked by the private-strings gate until published comments are cleaned.
- **The `agentick` metapackage exists** (`packages/agentick`, commit cafcb259b): re-exports only; not yet published.
- **Test runs by the research agents:** authoring probes + 13 session/app specs (142/142), harnesses (962 pass, 19 skip), MCP/sandbox/code (921 pass, 16 skip, 1 flaky timeout that passes alone), wire (1089 pass, 15 skip). Postgres, AWS Lambda and Linux-jail suites skip without their environments.

---

## 1. Authoring: the agent as a React tree

Source: `research/authoring.md`

| Capability                                                                                                                                                  | Status  | Notes for the site                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `<System>` / `<User>` / `<Assistant>` / `<Message role>`                                                                                                    | Shipped | Children are the content. `<Message {...entry.message}/>` replays a stored entry.                                                                                                                            |
| `<Section title>`                                                                                                                                           | Shipped | Inside a message it becomes part of that message; alone it becomes a grounding message at that position.                                                                                                     |
| Plain HTML as prompt markup (`ul`, `strong`, `h1`, `blockquote`, …)                                                                                         | Preview | Lowers to markdown, XML or text per formatter. **Tables are broken** (cell tags leak). Lowercase `<code>` is a block, not inline.                                                                            |
| Content blocks `<Text>` `<Code>` `<Image>` `<Audio>` `<Video>` `<ToolResult>`                                                                               | Preview | `<Code>{src}</Code>` fails typecheck; must write `text={src}`. `<json>`, `<document>`, `<csv>` exist only as lowercase intrinsics.                                                                           |
| Application-defined hyphenated tags (`<relevant-context>`)                                                                                                  | Shipped | Zero declaration; lowers to a custom block in every formatter.                                                                                                                                               |
| Events: `<Event>` + `<system_event>` / `<user_action>` / `<state_change>`                                                                                   | Shipped | The PascalCase `<SystemEvent>` etc. are **not exported from the package root** (the README import fails).                                                                                                    |
| Per-subtree formatter `<Markdown>` `<XML>` `<PlainText>`                                                                                                    | Shipped |                                                                                                                                                                                                              |
| `<Output schema>` — declared structured answer                                                                                                              | Shipped | Tree-level and `send({ output })` both verified end to end.                                                                                                                                                  |
| `<ProviderTool>` — provider-executed tools (web search)                                                                                                     | Preview | Works on Anthropic and Google; OpenAI projection suspect; not forwarded by the AI SDK bridge.                                                                                                                |
| `createTool`: one value that is both component and tool (`<Weather />`, per-mount prop overrides, `Weather.handler`), inline `<Tool>`, conditional mounting | Shipped | Bound per mount and per session by `mountTool()`; cross-session tests at createApp level (7e0009f78). `name` is not overridable. Duplicate names produce a `DUPLICATE_TOOL_NAME` warning in the session log. |
| Handler `ctx` slots (`signal`, `progress`, `elicit`, `tools`, `log`, `resource`, `delegation`, `sandbox`, `code`)                                           | Shipped | Built-in slots are typed optional though always present. `ctx.setState` is a dead end.                                                                                                                       |
| Tool exposure (`model` / `dispatch` / `runtime`)                                                                                                            | Shipped |                                                                                                                                                                                                              |
| Tree interceptors: `<ToolGate>`, `useGuardToolDispatch`, `useTransformToolDispatch`, `useTransformModelInput`                                               | Shipped | Components veto or rewrite operations based on render state.                                                                                                                                                 |
| `useData(key, fetcher)` — async data in render                                                                                                              | Shipped | Throws the promise; the compile loop awaits and re-renders.                                                                                                                                                  |
| Lifecycle hooks `useOnToolEnd`, `useOnTickStart`, … and `useLoopControl`                                                                                    | Shipped |                                                                                                                                                                                                              |
| Render facts: `useContextInfo`, `useActiveModel`, `useResponseFormat`                                                                                       | Shipped | `useContextInfo` reports the _previous_ request (one-tick lag).                                                                                                                                              |
| `useKnob` + `<Knobs/>` — model-visible, model-settable state                                                                                                | Preview | Literal-type inference (`false` → type `false`); re-registers every render; invisible to the model without `<Knobs/>`, silently.                                                                             |
| `useSessionState` — session state the model never sees                                                                                                      | Preview | Setter takes no updater function.                                                                                                                                                                            |
| `<Timeline>` — the conversation, with filter / limit / token budget                                                                                         | Shipped | Optional: the conversation is folded in by default.                                                                                                                                                          |
| `<Compaction strategy>` + `rollingSummary`                                                                                                                  | Shipped | Durable compaction declared in the tree.                                                                                                                                                                     |
| Timeline stores (fs, Postgres)                                                                                                                              | Shipped | Postgres suite skips without a database URL.                                                                                                                                                                 |
| Formatters + `renderTemplate` / `compileTemplate`                                                                                                           | Shipped | JSX to prompt string with no session.                                                                                                                                                                        |
| React DevTools for the agent tree                                                                                                                           | Shipped | `enableReactDevTools`.                                                                                                                                                                                       |

**Planned (documented but not real):** `<List>`, `<Table>`, `<Row>`, `<Column>`, `<Header>`, `<Json>`, `<Document>` components; `knob()` / `isKnob()`; `<Model>`; `<Knobs render>`; `<Tool render>`.

## 2. Running agents: app, session, execution

Source: `research/session.md`

| Capability                                                                             | Status  | Notes for the site                                                                                                                                                           |
| -------------------------------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createApp(<Agent/>, { model })`                                                       | Shipped | From `@agentick/app/react`. The base `@agentick/app` export requires a `compiler`. Root accepts `unknown` (passing `Agent` instead of `<Agent/>` typechecks and misbehaves). |
| `app.send("Hi")` — one-shot                                                            | Preview | Stateless (fresh session per call). **A missing API key resolves silently** with an empty response.                                                                          |
| Sessions: `createSession({ sessionId })` → `send` → `result`                           | Shipped | Same id = open or rehydrate. `send` needs a double await and takes no plain string.                                                                                          |
| Streaming `handle.events()` / `readable()` / `pipeTo()`                                | Shipped |                                                                                                                                                                              |
| `run(<Agent/>, …)` — one execution, auto-teardown                                      | Shipped | The README's `for await (… of run())` throws.                                                                                                                                |
| `generate` / `generateStream` / `generateObject`                                       | Shipped | Messages require part arrays (no plain string).                                                                                                                              |
| Structured output `send({ output: schema })` → `data`                                  | Shipped | Terminal-tool strategy covers providers without native JSON.                                                                                                                 |
| Steering: a `send` during a running turn joins it; `onBusy: "queue"`                   | Shipped |                                                                                                                                                                              |
| Abort ladder: handle, session (with cascade), execution tree, app signal               | Shipped |                                                                                                                                                                              |
| Runtime model swap `session.model.setModel(adapter)`                                   | Shipped |                                                                                                                                                                              |
| Per-send model override                                                                | Preview | Takes an executor + target, not an adapter.                                                                                                                                  |
| Per-tick model `useModelRegistration`                                                  | Preview | Needs a hand-built executor from four runtime objects; the hook returns an element you must render.                                                                          |
| Interceptors: `hooks` / `guards` / `use` at app level                                  | Shipped | Late registrations reach already-created sessions (verified).                                                                                                                |
| Session-level `hooks`                                                                  | Shipped | Session `use` / `guard` / `hook` / `reflect` exist at runtime but are **untyped** on `createSession()`'s return.                                                             |
| `tool:confirm` — approval as an interceptable command                                  | Shipped |                                                                                                                                                                              |
| Delegation: `ctx.delegation.spawn` / `.fork`, `createApp({ agents })`                  | Shipped | Model-facing spawn/fork tools opt-in via two parallel options.                                                                                                               |
| Branching: `fork()`, `reply(entryId)`, `branch()`, `relation()`                        | Shipped | Forking needs a live source.                                                                                                                                                 |
| Resume across app instances over shared stores                                         | Shipped | Verified with in-memory stores shared between two apps.                                                                                                                      |
| Crash recovery: `onInterruptedExecution`, `resumeExecution`                            | Shipped | App level only.                                                                                                                                                              |
| Gates: `useGate`, `stopOnTools`                                                        | Shipped |                                                                                                                                                                              |
| Loop bounds, tick-failure policy, `defineLoop`                                         | Shipped | Default max ticks: 8.                                                                                                                                                        |
| Identity: `app.as(identity)`, `createSession({ principal })`                           | Shipped | `as()` does not authenticate; it asserts.                                                                                                                                    |
| Image / embedding / decision slots → `ctx.images` / `ctx.embeddings` / `ctx.decisions` | Preview | Only Google ships image + embedding adapters; no test shows the slots reaching a handler.                                                                                    |
| Telemetry, `ctx.log` / `ctx.trace` / `ctx.metrics`, `app.events()`                     | Shipped |                                                                                                                                                                              |
| Test doubles: `scriptedAdapter`                                                        | Shipped | Text only; tool-call scripting needs the verbose fake executor.                                                                                                              |
| `openSession` (in-process)                                                             | Planned | Exists only on the wire/client side.                                                                                                                                         |

## 3. Models and providers

Source: `research/models.md`

| Capability                                                                            | Status                       | Notes for the site                                                                                                            |
| ------------------------------------------------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Adapters `anthropic()`, `openai()`, `google()`, `aisdk()`                             | Shipped (stub-verified)      | Env-var key fallbacks. `anthropic()` defaults to a retired model id.                                                          |
| Generation config via lowercase `<model temperature maxOutputTokens providerOptions>` | Shipped                      | Named like a model selector; it is generation config. `<model id>` selection is inert.                                        |
| `withRetry` / `withFallback` / `tapModel`                                             | Shipped                      | Fallback at stream start only.                                                                                                |
| Typed provider errors                                                                 | Shipped                      |                                                                                                                               |
| Prompt caching `<Section cache={{ ttlMs }}>`                                          | Preview                      | Native Anthropic only; declined on OpenAI/Google (they cache implicitly) and on the AI SDK bridge even for Anthropic handles. |
| Token estimation, model registry, context window                                      | Shipped                      | Registry seed is thin.                                                                                                        |
| Cost: `RateCard` via `rates` + `costResolver`; also `estimateCost` / `SEED_PRICING`   | Preview                      | Two incompatible pricing systems with different units.                                                                        |
| Reasoning / thinking                                                                  | Preview                      | Native per provider via `providerOptions`; no canonical knob. OpenAI native drops replayed reasoning.                         |
| Media input with declared capability screening                                        | Shipped                      |                                                                                                                               |
| BYO provider `defineLanguageModelAdapter`                                             | Shipped                      | No standalone adapter conformance suite.                                                                                      |
| `@agentick/eval`: `defineEval`, `.matrix`, pass@k, judge plugin, HTML report          | Shipped                      | Not on the current website.                                                                                                   |
| `model-chatjimmy`, `model-typesafe`                                                   | Shipped in code, unpublished | Not in the versioning groups. Keep off the site.                                                                              |

**Provider matrix (stub-verified only):**

| Feature                       | Anthropic                        | OpenAI (Chat Completions) | Google     | AI SDK bridge        |
| ----------------------------- | -------------------------------- | ------------------------- | ---------- | -------------------- |
| Streaming, tools, tool choice | yes                              | yes                       | yes        | yes                  |
| Image input                   | yes                              | yes                       | yes        | forwarded unscreened |
| Audio / video input           | no                               | audio only                | yes        | as file part         |
| Explicit cache breakpoints    | yes (≤4)                         | implicit                  | implicit   | declined             |
| Reasoning                     | signed round-trip                | partial                   | round-trip | yes                  |
| Native structured output      | dropped (terminal-tool fallback) | yes (`strict` hard-coded) | yes        | dropped              |
| Provider-executed tools       | yes                              | suspect                   | grounding  | no                   |
| Image generation / embeddings | no                               | no                        | yes        | no                   |

Known live-API risks (not caught by stubs): OpenAI sends `max_tokens`, which reasoning models reject; `strict: true` likely rejects Zod `.optional()` fields; OpenAI provider tools use Responses-API types on Chat Completions.

## 4. Capabilities the model uses

Source: `research/harnesses.md`

| Capability                                                                                                          | Status  | Notes for the site                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------ |
| Resources: `<Resource uri>` / `uriTemplate`, `resource_list` / `resource_read`, `session.resources`, `ctx.resource` | Shipped | `withResources()` only registers the model tools.                                                                  |
| Elicitation: `ctx.elicit.confirm / select / text / form / url`                                                      | Shipped | Same code in-process and inside an MCP server. No React surface.                                                   |
| Pending asks on the client, snapshot on reconnect                                                                   | Shipped |                                                                                                                    |
| Background tasks: `ctx.tasks.submit`, progress, wake, detached, child-process executor                              | Shipped | Returning a task without `withTasks()` gives the model an inert ref.                                               |
| Durable task store (Postgres)                                                                                       | Preview | All 13 tests skip without a database.                                                                              |
| Prompts: `definePrompt`, typed args, completion, JSX bodies                                                         | Shipped | No durable backend.                                                                                                |
| Skills: `skill_list` / `skill_read`, `SKILL.md` directories, `session.skills.run`                                   | Shipped |                                                                                                                    |
| Subscriptions: `<Cron>`, `<Webhook>`, `<EventListener>`                                                             | Preview | Only cron has a driver. **Triggers are app-global and collide across sessions.** Handler gets no session.          |
| Live media (voice/video pipes)                                                                                      | Preview | In-process transport only; harness not closed with the session.                                                    |
| Credentials: provider registry                                                                                      | Preview | Per-principal isolation does not work through `createApp` / `createGateway`; documented access path doesn't exist. |
| Argument completion                                                                                                 | Shipped | Only prompt arguments complete over the wire.                                                                      |
| Store substrate (`View`, `LogView`)                                                                                 | Shipped | Adapter-author material; off the main docs path.                                                                   |

## 5. Human UI: client and React

Source: `research/client.md`

| Capability                                                                        | Status            | Notes for the site                                                                                                                                                                                |
| --------------------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createClient` + HTTP / WebSocket / in-process transports                         | Shipped           | HTTP headers are snapshotted at construction.                                                                                                                                                     |
| Fetch handler for Next.js / Hono (`fetchServerTransport`, `gateway.handle(req)`)  | Preview           | The recipe runs end to end through real `Request`/`Response` in a test; never run inside real Next.js. Long-lived Node, one instance. Requires an explicit authorizer when sign-in is configured. |
| `session.send()` run handle with `events()` / `result` / `abort()`                | Preview           | Client `send` silently drops `signal`, `output`, `timeoutMs`, `tools`; `abort()` aborts the whole session.                                                                                        |
| `useHandle(handle)` / `useView(handle)`                                           | Shipped           | The only React hooks. `useHandle(session.status)` is a type error.                                                                                                                                |
| Live timeline on the client                                                       | Preview           | Starts empty until `loadOlder()`; committed entries only.                                                                                                                                         |
| `session.status`, elicitations, tool confirmations, confirm policies              | Shipped           |                                                                                                                                                                                                   |
| Browser-executed tools (`session.clientToolCalls.use`)                            | Shipped           | Stronger than AI SDK's `onToolCall`.                                                                                                                                                              |
| Live knobs and tasks; polled tools / gates / skills / prompts / resources / state | Shipped / Preview | Polled slots need `refresh()`.                                                                                                                                                                    |
| Thread list, create-or-resume, fork / reply                                       | Shipped           |                                                                                                                                                                                                   |
| Custom channels `session.channelView(name)`                                       | Preview           | No end-to-end test from `ctx.emit` to a client view.                                                                                                                                              |
| Typed wire namespaces via module augmentation                                     | Shipped           |                                                                                                                                                                                                   |
| Typed errors across the wire                                                      | Shipped           |                                                                                                                                                                                                   |
| Client extensions: retry, telemetry, cache                                        | Shipped           | `offline` is Preview and its README config breaks `send`.                                                                                                                                         |
| `useChat`, provider, `useSession`, streaming hook                                 | Planned           | v1 had 12 hooks; v2 ships none. Minimum chat UI today: ~116 lines.                                                                                                                                |
| DevTools                                                                          | Planned           | Package source is gone; the current website still documents it.                                                                                                                                   |

## 6. MCP, sandbox, code execution

Source: `research/extensions.md`

| Capability                                                                      | Status     | Notes for the site                                                                                        |
| ------------------------------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------- |
| `withMCP({ servers })` — MCP tools become session tools                         | Shipped    | Serial connects per session; a failed server is silently skipped; unannotated tools ask for confirmation. |
| Streamable HTTP transport with OAuth                                            | Preview    | OAuth never run against a real identity provider.                                                         |
| Remote resources (`mcp://alias/uri`), prompts, list_changed, elicitation, tasks | Shipped    | Prompt fold needs prompts installed first (silent ordering dependency).                                   |
| `<McpServers/>` — connected servers in model context                            | Shipped    |                                                                                                           |
| Sampling, roots on the raw MCP client                                           | Preview    | Not reachable through `withMCP`.                                                                          |
| `<MCP>` component / `<mcp>` intrinsic                                           | Planned    | The intrinsic typechecks and does nothing.                                                                |
| MCP protocol version                                                            | 2025-11-25 | Via `@modelcontextprotocol/sdk@1.29.0`. The "2026-07-28" codec is a passthrough label.                    |
| MCP server: `spawnStandaloneMcpServer` over stdio / HTTP                        | Shipped    | Tools, prompts, resources, completions, elicitation, tasks, RFC 9728 auth.                                |
| Gateway-hosted MCP (`mcpServers`, `mcp://gateway/<name>`)                       | Planned    |                                                                                                           |
| Sandbox slot + `Bash` / `ReadFile` / `WriteFile` / `EditFile` tools             | Shipped    | Headless first run stalls 30s per call without an `allow` list.                                           |
| Approval ladder: ACL → ask → remembered grant                                   | Shipped    |                                                                                                           |
| `<Sandbox>` tree-scoped sandbox                                                 | Preview    | Duplicate ids silently overwrite and leak.                                                                |
| Providers: local (macOS Seatbelt / Linux bwrap), Docker, Lambda                 | Preview    | Linux jail and Lambda not run by the suite; Docker conformance passed live.                               |
| Code execution: `session.code.execute` with budgets, typed outcomes             | Shipped    |                                                                                                           |
| Runtimes: `hostRuntime` (uncontained), `sandboxHost`, `secureExec` (V8 isolate) | Shipped    |                                                                                                           |
| Built-in `execute_code` tool                                                    | Planned    | Pattern only; the README version doesn't compile.                                                         |
| A real coding-agent example                                                     | Planned    | The existing example runs unsandboxed `exec`. A real one is ~10 lines and typechecks today.               |

## 7. Serving and deployment

Source: `research/wire.md`

| Capability                                                                                                         | Status                     | Notes for the site                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP, WebSocket, Unix socket, in-process transports                                                                | Shipped / Preview          | HTTP `close()` takes ~4s; Unix client can hang on redial; no stream size bounds.                                                                                                                                          |
| Several transports on one Node server                                                                              | Shipped                    |                                                                                                                                                                                                                           |
| Web-security defaults (loopback bind, CSRF, Host/Origin checks)                                                    | Shipped                    | Refusals are silent empty 403s.                                                                                                                                                                                           |
| Ingress authentication (`AuthSource`)                                                                              | Shipped                    | Static token table only; JWT/OAuth are yours.                                                                                                                                                                             |
| Authorization: the adopter's authorizer decides; helpers `allowAll()`, `ownerOnly()`, `staticGrants()`, `claims()` | Shipped                    | No default policy: with sign-in configured and no authorizer, `listen()` fails. Requests carry the owner fact (owned / unowned / lost / new). HTTP sessions use random ids bound to the user who opened them (64ad1ce37). |
| Custom typed wire namespaces (`defineWireExtension`)                                                               | Shipped                    |                                                                                                                                                                                                                           |
| Wire exposure of harness commands, `commands/list`                                                                 | Preview                    | Breaks in clusters.                                                                                                                                                                                                       |
| `gateway.as(identity)` — in-process calls through the same checks                                                  | Shipped                    |                                                                                                                                                                                                                           |
| Per-tenant subscription isolation (bus tree)                                                                       | Preview                    |                                                                                                                                                                                                                           |
| Cross-app session listing, remount-on-send                                                                         | Shipped                    |                                                                                                                                                                                                                           |
| Progress streaming including sub-agents (`fanIn`)                                                                  | Preview                    |                                                                                                                                                                                                                           |
| Gateway-level hooks/guards reaching existing sessions                                                              | Shipped                    |                                                                                                                                                                                                                           |
| Connectors (Telegram, SMS, webhooks)                                                                               | Shipped                    | Durability claim needs a durable timeline store.                                                                                                                                                                          |
| OTLP telemetry                                                                                                     | Shipped                    | No test exports to a live collector.                                                                                                                                                                                      |
| `gateway.close({ drain })`                                                                                         | Preview                    | `drain` is ignored.                                                                                                                                                                                                       |
| Lossless reconnect                                                                                                 | Planned                    | Server ignores the resume cursor.                                                                                                                                                                                         |
| Durable session registry (`@agentick/session-store-postgres`)                                                      | Shipped                    | Certified with the session store conformance suite against Postgres 16. Durable history over in-memory session records fails at startup. A durable operation journal is still Planned.                                    |
| Clustering                                                                                                         | Preview, **not scale-out** | Sessions stay on one node; the dynamic wire lane breaks at 2+ nodes (probe).                                                                                                                                              |
| Serverless / multi-replica HTTP                                                                                    | Not supported              | Per-process CSRF token and in-memory session map; `node:crypto` import likely blocks Edge.                                                                                                                                |

### Storage

Source: `packages/{timeline,session,tasks,prompts,resources,skills}/src/*store-conformance.ts`

| Capability      | Status  | Notes for the site                                                                                                      |
| --------------- | ------- | ----------------------------------------------------------------------------------------------------------------------- |
| Writing a store | Shipped | Timeline, session, task, prompt, resource and skill stores each ship a conformance suite to run against your own store. |

---

## Showcase candidates (verified today)

These are the examples the site can lead with. Each typechecks against today's code; the ones marked _run_ were executed against a scripted model.

1. **Travel agent** (_run_) — props, `.map`, conditional tool mounting. `research/authoring.md` "Hero snippet".
2. **Ask the user from a tool** — `ctx.elicit.confirm` in a handler. `research/harnesses.md` §2.
3. **Coding agent in ~10 lines** — sandbox slot + four file/shell tools. `research/extensions.md` §19.
4. **MCP next to local tools** — `withMCP` + `<McpServers/>` + a JSX tool. `research/extensions.md` "Showcase snippet". Configured in `createApp`, not JSX; say so.
5. **Stop when the answer is submitted** — `useGate("done", stopOnTools("submit_answer"))`.
6. **Veto from the tree** — `useGuardToolDispatch`.
7. **Background task with progress** — `ctx.tasks.submit`. `research/harnesses.md` §4.
8. **Branching** — `session.fork()` / `session.reply(entryId)`.
9. **Evals** — `defineEval` + `.matrix` across models.
10. **Hello world** (_run_) — 3 imports, 2 statements. `research/session.md` "Hello world today".
