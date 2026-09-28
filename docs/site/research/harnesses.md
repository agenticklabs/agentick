# Inventory: capability harnesses (resources, elicitation, tasks, tasks-store-postgres, prompts, prompts-react, skills, subscriptions, live, credentials, completions, store)

Repo: /Users/ryan/Documents/agentick @ feat/v2. Read-only: I changed nothing in the repo (`git status` matches the start-of-session snapshot).

## How I checked

- **Tests:** ran `npx vitest run` over the 12 in-scope packages. 94 files and 962 tests passed; 19 skipped (13 of those are the Postgres suites, which skip when `TASKS_PG_URL` is unset).
- **Examples:** every example in section A was typechecked with strict `tsc` against repo sources via a scratch path-mapped tsconfig (`scratchpad/ex/`), 0 errors. None were run.
- **Runtime probes (with `tsx`):** the credentials provider ctx, and the prompts-react role output.
- **README snippets:** deliberately typechecked a set of README snippets; the failures are in section B.
- **Status legend:** SHIPPED = implemented + tested + exported. PARTIAL = works with named caveats. ASPIRATIONAL = documented but not real.

---

# A) INVENTORY

### 1. Resources — `@agentick/resources`

- **What it does:** app-owned readable content as `URI → resolver` bindings. The model pulls via `resource_list` / `resource_read`; your code uses `session.resources`; tool handlers use `ctx.resource`.
- **Implementation:**
  - `packages/resources/src/harness.ts:182`
  - `<Resource>`: `src/react/resource.tsx:135`
  - tools: `src/tools.ts:198`
  - store mounts: `src/mounts.ts:112-212`
  - loaders: `src/loaders.ts:55,79`
  - app constructs one per session: `packages/app/src/harness.ts:2865`
- **Tests:** `src/__tests__/{conformance,harness,ctx-spine,store-backing,tools,mount}.spec.ts`, `src/react/__tests__/resource.spec.tsx`, `src/client/__tests__/*`
- **Status:** SHIPPED. Caveats (the README says so): `withResources()` can't take a store/loaders; `hydrate()` isn't wired into resume.

```tsx
import { createApp } from "@agentick/app/react";
import { withResources } from "@agentick/resources";
import { Resource } from "@agentick/resources/react";

function Agent() {
  return (
    <>
      <Resource uri="config://app" name="App config" content={JSON.stringify({ region: "us" })} />
      <Resource uriTemplate="users://{id}">{(uri) => `user ${uri.slice(8)}`}</Resource>
    </>
  );
}
const app = await createApp(<Agent />, { model, extensions: [withResources()] });
const session = await app.createSession();
const contents = await session.resources.read("config://app");
```

### 2. Elicitation — ask the user from a tool (`ctx.elicit`)

- **What it does:** typed one-call asks (`confirm`, `select`, `text`, `number`, `multiSelect`, `form`, `url`, plus `try*` twins that don't throw). Same code runs in-process and inside an MCP server.
- **Implementation:**
  - `packages/elicitation/src/harness.ts:157`
  - sugar: `src/elicit-sugar.ts:296,328`
  - built per session: `app/src/harness.ts:2811`
- **Tests:** `src/__tests__/{conformance,harness,pending-snapshot,command-hooks,elicit-sugar-schema,flatness}.spec.ts`
- **Status:** SHIPPED. Gaps (the README says so): no targeted `cancel(correlationId)`; no React surface.

```tsx
import { createTool } from "@agentick/compiler-react";
import { z } from "zod";

export const DeleteFile = createTool({
  name: "delete_file",
  description: "Delete a file from the workspace",
  inputSchema: z.object({ path: z.string() }),
  handler: async ({ path }, { ctx }) => {
    const target = await ctx.elicit?.select("Where?", ["staging", "prod"] as const);
    const ok = await ctx.elicit?.confirm(`Delete ${path} on ${target}?`);
    return ok ? `Deleted ${path}` : "The user declined.";
  },
});
// mount: <DeleteFile.Tool />
```

### 3. Pending asks on the client — `@agentick/elicitation/client`

- **What it does:** `client.session(id).elicitations`. The first frame is a snapshot, so a reconnecting client still sees in-flight asks. Each item carries `accept` / `decline` / `cancel`.
- **Implementation:** `src/client/elicitations.ts:114,216`
- **Tests:** `src/client/__tests__/elicitations-handle{,.conformance}.spec.ts`
- **Status:** SHIPPED. Works with `useHandle` from `@agentick/client-react` (`subscribe`/`list` are arrow functions, `elicitations.ts:197-199`).

```ts
import "@agentick/elicitation/client";
import "@agentick/tasks/client";
import type { Client } from "@agentick/client-core";
declare const client: Client;
const s = client.session("s1");
s.elicitations.subscribe(() => {
  for (const ask of s.elicitations.list()) void ask.accept(true);
});
s.tasks.subscribe(() => console.log(s.tasks.list()));
```

### 4. Background tasks — `@agentick/tasks`

- **What it does:** `ctx.tasks.submit(work)` returns a handle synchronously. Returning that handle from a tool gives the model a task ref plus the `task_list`/`get`/`cancel`/`await` tools.
- **Features:** progress, `awaitingInput`, `task.elicit`, `wake`, `detached`, `ttl`, child-process executor.
- **Implementation:**
  - `packages/tasks/src/harness.ts:288`
  - tools: `src/tools.ts:347`
  - `src/child-executor.ts:106`
  - `src/handler-registry.ts:104`
  - `src/worker.ts:187`
  - app: `app/src/harness.ts:2832`
- **Tests:** 16 spec files, including `harness`, `task-wake`, `input-required`, `escalation`, `child-executor`, `child-elicit`, `cluster-inbox`, `close-teardown`.
- **Status:** SHIPPED. Caveats (the README says so): `submit` has no interceptor seam; store writes aren't awaited; a dropped wake is invisible.

```tsx
import { createTool } from "@agentick/compiler-react";
import { withTasks } from "@agentick/tasks";
import { z } from "zod";

export const Deploy = createTool({
  name: "deploy",
  description: "Deploy a service",
  inputSchema: z.object({ target: z.string() }),
  handler: ({ target }, { ctx }) =>
    ctx.tasks!.submit(
      async (task) => {
        const bar = task.progress.begin({ total: 3 });
        for (let i = 0; i < 3; i++) {
          task.signal.throwIfAborted();
          bar.advance();
        }
        return [{ type: "text" as const, text: `deployed ${target}` }];
      },
      { wake: true },
    ),
});
export const ext = withTasks(); // without this the returned ref is inert
```

### 5. Durable task store — `@agentick/tasks-store-postgres`

- **What it does:** `postgresTaskStore({ executor: pool })`, passed as `createApp({ tasks: { store } })`.
- **Implementation:** `src/store.ts:334`
- **Tests:** `src/__tests__/{conformance,resume}.spec.ts`
- **Status:** PARTIAL. All 13 tests skip unless `TASKS_PG_URL` is set, so the default run proves nothing about Postgres behavior.

### 6. Tasks on the client — `@agentick/tasks/client`

- **What it does:** live `session.tasks` handle plus `taskStatusView`.
- **Implementation:** `src/client/tasks-handle.ts:79`
- **Tests:** `src/client/__tests__/*`
- **Status:** SHIPPED (example: see #3).

### 7. Prompts (user-triggered templates) — `@agentick/prompts`

- **What it does:** a library of named, parameterized prompts. `invoke` renders and appends to the timeline; `render` only returns the messages.
- **Features:** typed args (`definePrompt`), argument completion, `prompt://` resources, provenance stamps.
- **Implementation:**
  - `packages/prompts/src/harness.ts:236`
  - `define-prompt.ts:123`
  - `definition.ts:199`
  - `hydrators.ts:49-208`
  - `projection.ts:48,89`
  - `src/extension.ts`
- **Tests:** 15 spec files, plus `app/src/__tests__/prompts-invoke-{elicit,timeline}.spec.tsx`
- **Status:** SHIPPED. Gaps (the README says so): no durable backend; `render` doesn't survive the store.

```tsx
import { createApp } from "@agentick/app/react";
import { definePrompt, definePrompts, hydrateFrom } from "@agentick/prompts";

const summarize = definePrompt({
  name: "summarize_doc",
  description: "Summarize a document by id.",
  arguments: [{ name: "docId", required: true }],
  render: (args) => `Summarize the document at ${args.docId}.`,
});
const app = await createApp(<></>, {
  model,
  prompts: definePrompts({ hydrate: hydrateFrom([{ declaration: summarize }]) }),
});
const session = await app.createSession();
await session.prompts?.invoke({ name: "summarize_doc", args: { docId: "42" } });
```

### 8. JSX prompt bodies — `@agentick/prompts-react`

- **What it does:** a prompt's `render` may return JSX, which compiles to messages.
- **Implementation:** `src/renderer.ts:35`, `src/extension.ts`
- **Tests:** `src/__tests__/renderer.spec.tsx`
- **Status:** SHIPPED. Runtime probe: `<System>` + `<Section>` + `<User>` produce roles `["system","grounding","user"]`.

```tsx
import { System, User } from "@agentick/compiler-react";
import { definePrompt, hydrateFrom } from "@agentick/prompts";
import { withReactPrompts } from "@agentick/prompts-react";

const weekly = definePrompt({
  name: "weekly_status",
  description: "Draft the weekly status report",
  arguments: [{ name: "week", required: true }],
  render: (args) => (
    <>
      <System>Be terse.</System>
      <User>Report for week {args.week}.</User>
    </>
  ),
});
export const ext = withReactPrompts({ hydrate: hydrateFrom([{ declaration: weekly }]) });
```

### 9. Skills (model-discovered documents) — `@agentick/skills`

- **What it does:** searchable library the model reaches via `skill_list` / `skill_read`, plus `skill://` resources.
- **Features:** `session.skills.run(name, { args, output, isolate })`, `SKILL.md` directory hydrators, `allowedTools` restriction.
- **Implementation:**
  - `packages/skills/src/harness.ts:189`
  - `tools.ts:172`
  - `definition.ts:219`
  - `hydrators-node.ts:79-163`
  - `compose-run.ts:29`
- **Tests:** 11 spec files, plus the app e2e test for `session.skills!.run`
- **Status:** SHIPPED.

```tsx
import { createApp } from "@agentick/app/react";
import { defineSkills, hydrateFrom } from "@agentick/skills";
import { z } from "zod";

const app = await createApp(<></>, {
  model,
  skills: defineSkills({
    hydrate: hydrateFrom([
      { name: "code_review", description: "Review a diff.", content: "## Steps\n..." },
    ]),
  }),
});
const session = await app.createSession();
const handle = await session.skills!.run("code_review", {
  args: { diff: "..." },
  output: z.object({ approved: z.boolean() }),
});
export const r = (await handle.result).data;
```

### 10. Subscriptions (cron / webhook / event triggers) — `@agentick/subscriptions`

- **What it does:** `<Cron>`, `<Webhook>`, `<EventListener>` declare triggers; every fire runs as a journaled, guardable `subscriptions:dispatch` operation.
- **Implementation:** `src/bridge.ts`, `src/scheduler.ts:36`, `src/react/components.tsx:87,120,149`
- **Tests:** `src/__tests__/{bridge,scheduler,dispatch-operation}.spec.ts`, `src/react/__tests__/components.spec.tsx`
- **Status:** PARTIAL. Caveats (details in section B):
  - Only cron has a driver.
  - The handler gets no session; `ctx.sessionId` is always `"app"`.
  - Triggers collide across sessions.
  - The `metadata` prop is dropped.
  - No `/testing` subpath and no conformance suite.

```tsx
import { createApp } from "@agentick/app/react";
import { Cron, withSubscriptions } from "@agentick/subscriptions/react";

function Agent() {
  return <Cron id="nightly" expr="@daily" onTick={(e, ctx) => console.log(e.firedAt, ctx.id)} />;
}
export const app = await createApp(<Agent />, { model, extensions: [withSubscriptions()] });
```

### 11. Live media (voice/video pipes) — `@agentick/live`

- **What it does:** a session-scoped media stream: uplink, downlink, transcripts, state, interrupt, stop.
- **Implementation:** `src/harness.ts:143`, `src/extension.ts`, `src/wire.ts`, `src/client/live-session-handle.ts:88`
- **Tests:** `src/__tests__/{harness,wire,teardown-operations,in-process-media-e2e}.spec.ts`, plus the client handle spec
- **Status:** PARTIAL. Caveats:
  - Only the in-process transport can carry media; no network lane.
  - The harness isn't closed when the session closes (B-M8).
  - STT, TTS and turn-taking are yours to build.

```tsx
import { createApp } from "@agentick/app/react";
import { withLive } from "@agentick/live";

export const app = await createApp(<></>, {
  model,
  extensions: [withLive({ onStream: (stream) => stream.onFrame((f) => console.log(f)) })],
});
// also required: createGateway({ wireExtensions: [liveWireExtension] })
```

### 12. Credentials — `@agentick/credentials`

- **What it does:** a namespace-keyed provider registry readable from host code; deliberately not on the tool `ctx`.
- **Implementation:**
  - `src/harness.ts:99` (`get` at `:201`)
  - `define-provider.ts:11`
  - `providers/env.ts:34`
  - app wiring: `app/src/harness.ts:1414-1422`
- **Tests:** `src/__tests__/{conformance,harness-conformance,layered-isolation-proof,mutation-operations}.spec.ts`
- **Status:** PARTIAL. Caveats (details in B-H2, H3, H4):
  - A provider's `get` is generic and needs a cast.
  - The README's per-principal isolation doesn't work through `createApp`/`createGateway`.
  - `bridges.credentials` is never populated.

```ts
import { createApp } from "@agentick/app/react";
import { defineCredentialProvider } from "@agentick/credentials";

const acme = defineCredentialProvider({
  namespace: "acme",
  backend: "env",
  get: async <T>(key: string) => process.env[`ACME_TOKEN_${key}`] as T | undefined,
});
const app = await createApp(null, { model, credentials: [acme] });
export const token = await app.credentials.get<string>("acme", "default");
```

### 13. Argument completion — `@agentick/completions`

- **What it does:** named completion sources plus builders. Not journaled. Clients call it over the `completions/complete` wire verb.
- **Implementation:** `src/harness.ts:73`, `builders.ts:57-166`, `definition.ts:62,125`, `wire.ts`
- **Tests:** `src/__tests__/{harness,definition,builders,wire,wire-proxy.type}.spec.ts`, plus an in-process e2e test
- **Status:** SHIPPED. Only prompt arguments complete over the wire.

```tsx
import { createApp } from "@agentick/app/react";
import { completeDependent, completeFromList, defineCompletions } from "@agentick/completions";

const completions = defineCompletions({
  sources: {
    "crm.stage": completeFromList(["prospect", "qualified", "won", "lost"]),
    "crm.contacts": completeDependent({ requires: ["account"] }, (typed, { account }) => [
      `${account}:${typed}`,
    ]),
  },
});
const app = await createApp(<></>, { model, completions });
const session = await app.createSession();
export const r = await session.completions?.resolve("crm.stage", { value: "q" });
```

### 14. Store substrate — `@agentick/store`

- **What it does:** `MemoryCollection`, `MemoryLog`, `View`, `LogView`, store decorators.
- **Tests:** 6 spec files.
- **Status:** SHIPPED, but for adapter authors. A React developer never touches it; keep it off the main docs path.

### 15. `agentick` metapackage

- **Status:** ASPIRATIONAL. `packages/agentick/` has no tracked files, only build leftovers.
- Yet `live/README.md:33` imports `createApp` from `"agentick"`, and several index docblocks call their package a "private workspace package bundled into the agentick metapackage".
- In reality every in-scope package is `publishConfig.access: public` with no `private` flag.

---

# B) DX LEDGER

## High

**H1. Optional namespaces are typed `?`, so the README quick starts don't compile.**

- Where: `prompts/src/augment.ts:59`, `skills/src/augment.ts:71`, `live/src/augment.ts:44`, `completions/src/augment.ts:62`.
- These README lines fail strict `tsc` (confirmed): `prompts/README.md:43,250`, `skills/README.md:41,97`, `live/README.md:112`.
- The repo's own tests write `session.prompts!` / `session.skills!`.
- Fix: make installing narrow the type (e.g. `createApp` returning a slot-typed app), or return typed handles (`const { session, prompts } = await app.createSession()`). At minimum, docs use `?.` consistently.

**H2. A credential provider's `get` can't be written plainly.**

- `CredentialProviderSpec.get` is `<T>(key, ctx) => Promise<T | undefined>` (`spec/src/protocol/credentials*.ts:175`).
- `credentials/README.md:63` (`get: (key, ctx) => redis.get(...)`) and `:194` (sync `return undefined`) both fail `tsc`.
- Even the bundled env provider needs `<T>` plus a cast (`providers/env.ts:52`).
- Fix: generic on the provider, not the method: `defineCredentialProvider<string>({ get: (key, ctx) => redis.get(...) })`, accepting `T | undefined | Promise<...>`.

**H3. Per-principal isolation doesn't work through `createApp` / `createGateway`.**

- `get` passes `this.storeCtx()`, the harness's construction scope (`credentials/src/harness.ts:201`).
- The app and gateway construct that harness without a principal (`app/src/harness.ts:1416`, `gateway/src/harness.ts:661`).
- Runtime probe: the provider saw `principal: undefined` and `sessionId: "app:…:credentials"`.
- So the multi-tenant pattern at `credentials/README.md:188-198` makes every read return `undefined`.
- The isolation test builds its own harness with `principal: "user-a"`.
- Fix: thread the caller's op ctx (`get(ns, key, ctx?)`) or a per-session scoped view (`session.credentials.get("acme", key)`).

**H4. The documented credentials access path doesn't exist.**

- The README says `bridges.credentials.get(...)` (`credentials/README.md:77,254`).
- Nothing populates `bridges.credentials`; `session.credentials` is `undefined` (runtime probe).
- The real path is `app.credentials` or `gateway.credentials`.
- `withMCP` reads `installer.getNamespace("credentials")` (`mcp/src/integration/with-mcp.ts:805`), which is also empty unless the adopter registers it.
- Fix: register the app harness as the `credentials` namespace; document `app.credentials`.

**H5. Subscription triggers are app-global but declared from session JSX.**

- The bridge sessionId is hardcoded `"app"` (`subscriptions/src/bridge.ts:171`); the docblock at `:28-31` claims otherwise.
- `declare` means the last one to mount wins (`bridge.ts:196-210`). With N sessions rendering `<Cron id="nightly">`, only the newest session's handler fires, and closing that session deletes the trigger for everyone.
- The handler receives no session, so "wakes the session" is DIY.
- Untested; derived from reading.
- Fix: key triggers by `(sessionId, id)` and give the ctx the owning session: `onTick={(e, { session }) => session.send(...)}`.

**H6. Adding to a tool handler's `ctx` requires editing `@agentick/app`.**

- The `ctx.<slot>` projection is a curated, hand-edited list: sandbox, skills, completions, code… (`app/src/harness.ts:2983-3006`, with the comment "Add one line per tool-shipping harness").
- A third-party harness can augment the `ToolHandlerCtxExtensions` type but is never populated. That violates ADR 27 (built-ins are bundled, not privileged).
- `session.<name>` is generic (`session/src/harness.ts:1174-1190`); `ctx` isn't.
- Fix: `installer.exposeOnToolCtx("myslot", harness)`, or project every registered namespace that declares ctx exposure.

**H7. Four configuration styles, and the same key means different things.**

- `createApp({ prompts | skills | completions: defineX(...) })` installs the whole namespace.
- `createApp({ tasks: { store, executors, defaultWake } })` configures storage only; the model tools still need `extensions: [withTasks()]` (`app/src/harness.ts:514-518`).
- `createApp({ credentials: [provider] })` takes an array (`:410`).
- Resources, elicitation and live have no key at all.
- `withSubscriptions` is the only app-level extension.
- Fix: one rule — every harness gets a slot accepting `defineX()`, e.g. `createApp({ tasks: defineTasks({ store, modelTools: true }) })`.

**H8. `withX()` often doesn't install X.**

- `withElicitation()` is a no-op (`elicitation/src/extension.ts:34-41`).
- `withResources()` and `withTasks()` only register model tools, so `withTasks({ registerModelTools: false })` equals not installing it.
- Meanwhile `withPrompts`, `withSkills`, `withLive` and `withCompletions` do construct their harness.
- Returning a task handle without `withTasks` gives the model an inert ref (silent trap).
- Fix: delete `withElicitation`; rename the other two to what they do (`resourceTools()` / `taskTools()`), or make the tools default-on via the slot.

**H9. The metapackage is fiction.**

- `import { createApp } from "agentick"` (`live/README.md:33`) doesn't resolve.
- "Bundled, not published independently" (`resources/src/index.ts:12`, `tasks/src/index.ts:11`, `elicitation/src/index.ts:12`, `store/src/index.ts:39`, `subscriptions/README.md:18`) contradicts every README's `npm install @agentick/x` and the public `publishConfig`.
- Fix: build it or delete the claims. Docs should use per-package installs.

## Medium

**M1. One harness, several names.**

- Resources: `ctx.resource` (singular, `spec/src/data/tool-handler.ts:222`) vs `session.resources` / `bridges.resources`.
- Elicitation: `ctx.elicit` + `ctx.elicitation`, `session.elicit` + `session.elicitation` (server), `session.elicitations` (client).
- Fix: `ctx.resources`; one `elicit` surface everywhere; the raw harness only via an explicit `.harness`.

**M2. Built-in ctx slots are typed optional but always present.**

- `ctx.elicit`, `ctx.tasks`, `ctx.resource` (`tool-handler.ts:191-222`) are documented as "undefined only on test fixtures".
- That forces `ctx.tasks!` everywhere (as in the tasks README).
- Fix: make them required; fixtures supply stubs.

**M3. Two `createTool`s.**

- `@agentick/tool` (`tool/src/index.ts:14`) returns a declaration.
- `@agentick/compiler-react` (`compiler-react/src/index.ts:104`) returns `{ Tool }` to mount.
- The elicitation README imports the `@agentick/tool` one; CLAUDE.md documents `input:`, but the real key is `inputSchema`.
- Fix: one JSX-author surface (e.g. `createTool` only in compiler-react; rename the base `defineToolDeclaration`).

**M4. `hydrateFrom` takes different record shapes.**

- Prompts wants `{ declaration: {...} }` (`spec/src/protocol/prompts-harness.ts:245`); skills takes flat records. `register` has the same split.
- `hydrateFrom`, `composeHydrators` and `hydrateFromStore` share names across both packages and will collide in a barrel.
- Fix: flatten prompts to `hydrateFrom([summarize])`, or name them `promptsFrom` / `skillsFrom`.

**M5. `defineCompletion(name, fn)` is positional; `definePrompt({ name, ... })` takes an object.** Fix: `defineCompletion({ name, resolve })`.

**M6. Hooks are spelled two ways.**

- On a definition's `hooks:`/`guards:` bags the verb has no prefix: `{ onAfterRender }`, `guards: { invoke }`.
- On the harness, full prefixed names: `harness.hook({ onBeforeElicitationElicit })`, `onBeforeSubscriptionsDispatch`.
- Fix: accept the short name everywhere, scoped by namespace.

**M7. `session.live.guard(...)` doesn't compile.**

- `Live` has no `guard` (`spec/src/protocol/live-harness.ts:82-122`); it works at runtime only because the class is a `BaseHarness`.
- The README relies on it at `live/README.md:112`.
- Fix: put the interceptor seams (`guard`/`use`/`hook`) on every harness protocol type.

**M8. `withLive` never closes its harness.**

- No `installer.onClose` (`live/src/extension.ts:58-71`; compare `prompts/src/extension.ts`).
- So the `live:<sessionId>` inbox address and its streams outlive the session.
- Untested; moderate confidence it leaks.
- Fix: `installer.onClose(() => harness.close())`.

**M9. Live's wire extension is register-it-yourself; completions' and tasks' are built in (`app/src/builtin-wire.ts:46`).** Fix: `withLive` contributes its wire extension via the installer.

**M10. The subscription components' `metadata` prop is broken twice over.**

- The scheduler dispatches without metadata (`subscriptions/src/scheduler.ts:53`), so `<Cron metadata>` never reaches `ctx.metadata`.
- It's also a `useMemo` dependency (`components.tsx:97,131,159`): an inline `metadata={{…}}` re-declares the trigger on every render and aborts the previous one.
- Fix: forward `intent.config.metadata` into dispatch; compare by value.

**M11. `<EventListener>` shadows the DOM's global `EventListener` type in any `.tsx` with the DOM lib.** Fix: rename to `<BusListener>` or `<OnEvent>`.

**M12. README claims that don't match the code.**

- `prompts/README.md:451-457` shows `inbox.send({ addressedTo, ... })`. Real signature: `send(address, input)` returning an Effect (`spec/src/protocol/inbox.ts:72`). Real address: `prompts:${hostId}:prompts`, not `prompts:s_42`.
- `prompts-react/README.md:84` claims roles `["grounding","user"]`; the runtime probe gives `["system","grounding","user"]`.
- `subscriptions/README.md:60` imports `createApp` from `@agentick/app` without the required `compiler`.
- Quick starts drop `await` on `createApp` (`resources/README.md:38`, `completions/README.md:41`).
- `tasks-store-postgres/README.md:24` passes `MyAgent`, not `<MyAgent />`. It typechecks (`rootElement: unknown`); runtime unverified.

**M13. The README-examples type specs don't cover the failing lines.**

- e.g. `skills/src/__tests__/readme-examples.type.spec.ts` compiles only the config calls, not the `session.skills.*` lines.
- Fix: compile the whole quick start, including `createSession` and its usage.

**M14. `createApp({ credentials: [...] })` registers fire-and-forget** (`app/src/harness.ts:1421`, `void register(...)`). A duplicate namespace becomes an unhandled rejection instead of a construction error. Fix: await the registrations inside `appReady`.

## Low

- **"Harness" leaks into public names:** `ResourcesHarness`, `*HarnessProtocol` (required by `buildSessionElicit({ harness })`), `runXHarnessConformance`. Test helpers are inconsistent: `fakeCredentialsHarness` / `stubSkillsHarness` vs `fakeResources` / `fakeTasks`. The rename is planned for the v2.0 cut; until then docs should say "library" or "registry".
- **Mislabelled test doubles:** `stubSkillsHarness` is actually a fake — a real implementation on an in-memory substrate (`skills/src/testing/index.ts:22`). The credentials testing comment names a nonexistent `fakeCredentialsStore`; the export is `fakeCredentialProvider` (`credentials/src/testing/index.ts:31`).
- **Extension-name exports aren't uniform:** `EXTENSION_NAME` (resources, bare) vs `TASKS_EXTENSION_NAME` vs `LIVE_EXTENSION_NAME`.
- **Required vs optional bridges:** `HookBridges.elicitation` / `.tasks` are required; `.resources` and others are optional. The skills/completions tool-ctx slots expose the raw registry type; `session.*` exposes a handle type.
- **Test double on the production barrel:** `stubStoreCtx` is exported from `@agentick/store`'s main entry (`store/src/index.ts:61`), contrary to its own docblock at `:30`.
- **Release config gap:** `@agentick/completions` is missing from `pnpm-workspace.yaml`'s versioning group and lane map (checklist drift; `set-version.mjs` walks every directory, so it still versions). Its README lists only `/testing` among subpaths, omitting `/client`.
- **Dead code:** no-op `useOnUnmount(() => {})` in `subscriptions/src/react/components.tsx`; two `useSubscriptionBridge` implementations (a private one that throws, an exported one that returns `undefined`).
- **Missing React surface for a React-first site:** no `useElicitations` / `useTasks` / `usePrompts` / `<Prompt>`. `useHandle(session.x)` from `@agentick/client-react` covers the client side generically — the docs must say so.

---

## Harness package convention: how consistent it is

| pkg           | harness | augment | extension     | conformance                | react/               | testing/             | harness.spec |
| ------------- | ------- | ------- | ------------- | -------------------------- | -------------------- | -------------------- | ------------ |
| resources     | Y       | Y       | Y             | Y                          | Y                    | Y                    | Y            |
| elicitation   | Y       | Y       | Y (no-op)     | Y                          | -                    | Y                    | Y            |
| tasks         | Y       | Y       | Y             | Y                          | -                    | Y                    | Y            |
| prompts       | Y       | Y       | Y             | - (store-conformance only) | - (separate package) | Y (store suite only) | Y            |
| skills        | Y       | Y       | Y             | Y                          | -                    | Y                    | Y            |
| subscriptions | Y       | Y       | Y (app-level) | -                          | Y                    | -                    | -            |
| live          | Y       | Y       | Y             | -                          | -                    | Y (media only)       | Y            |
| credentials   | Y       | Y       | - (no withX)  | Y                          | -                    | Y                    | -            |
| completions   | Y       | Y       | Y             | Y                          | -                    | Y                    | Y            |

None of these packages has `integration-with-compiler.spec.tsx` (only timeline/knobs/state do). The convention is loosely followed; the real invariant is `augment.ts` + `harness.ts`.

**How an author plugs a harness in (as the code actually works):**

1. Subclass `BaseHarness` (`runtime/src/substrate/base-harness.ts`). It claims the inbox address `${surface}:${scopeId}` (`:1131`).
2. Augment `HookBridges` (render-time `useBridges()`), `SessionHarnessProtocol` (typed `session.x`), and optionally `NamespaceSlots` + `registerNamespaceSlot(name, { toExtension })` so `createApp({ x })` works.
3. Ship a `SessionExtension` / `AppExtension` whose `install(installer)` calls `registerNamespace`, `registerExtensionTool`, `registerToolHandler`, `onClose`.
   - `session.x` then appears automatically.
   - `ctx.x` does not: it needs the hand-edited list in `@agentick/app` (H6).

## "A harness" in one sentence, for a React developer

A harness is a small per-session service object — think a store-backed context provider that lives on the server rather than in the render tree — reachable at render time (`useBridges().x`), from tool handlers (`ctx.x`), from your code (`session.x`), and from the browser (`client.session(id).x`), where every write is a journaled operation that `guard` / `use` / `hook` can intercept.
