# Inventory: MCP, sandbox, code, spec-conformance, and the example apps

I didn't edit anything in the repo. Every code example below typechecks against the current workspace sources. I ran them from a scratch project whose `node_modules` symlinks to `packages/*`, using strict tsc. A positive control (a deliberate typo) did produce errors, so the check is real. The typecheck files are in `scratchpad/showcase/src/` (`showcase.tsx`, `inventory.tsx`, `factory.ts`); run `tsc -p tsconfig.json` in `scratchpad/showcase` to re-check them.

Test run: `npx vitest run` across mcp, sandbox, sandbox-local, sandbox-docker, sandbox-lambda, code, code-host and code-secure-exec gave **921 passed, 16 skipped, 1 failed**.

- **The failure:** `code-secure-exec` "an abort mid-flight stops the PROGRAM" timed out at 30s under parallel load. It passes when that package runs alone (51/51), so it looks flaky rather than broken.
- **The skips:** the Lambda conformance suite needs real AWS, and the Linux-jail cases need a Linux host with `bwrap`. The Docker conformance suite ran against a live daemon here and passed.
- Both `example/v2-otto` and `example/v2-coding-agent` typecheck with 0 errors.

## Headline facts the docs site must not get wrong

1. **There is no `<MCP>` component.** CLAUDE.md lists `<MCP>` with "progressive resource discovery"; neither exists (`git grep -i progressive` finds nothing in mcp/tool/resources/compiler-react).
   - The lowercase `<mcp>` intrinsic typechecks and compiles to `RenderedTree.declarations.mcp`, but nothing reads it at runtime. It is marked `[PLACEHOLDER]` at `packages/spec/src/data/declarations.ts:750`.
   - The only consumer outside tests is `computeFeatures` in `packages/compiler/src/collect/collect.ts:610`.
   - The real way to connect a server is `withMCP(...)`, an extension passed to `createApp`.
2. **There is no `agentick` metapackage.** `packages/agentick/` contains only `.turbo`, `node_modules` and a tsbuildinfo, and none of it is tracked by git. So these claims are false:
   - `mcp/src/index.ts:12`: "Private workspace package. Bundled into the `agentick` metapackage."
   - the `mcp/package.json` description ("not published independently").
   - In fact every package in my scope except spec-conformance is non-private and in the release lane (`pnpm-workspace.yaml`).
3. **`packages/sandbox-secure-exec` doesn't exist either.** It is an untracked leftover directory (`.turbo` and `node_modules` only). The real isolate package is `@agentick/code-secure-exec`.
4. **MCP protocol version:** it speaks 2025-11-25 on the wire, and nothing newer.
   - Wire protocol is whatever `@modelcontextprotocol/sdk@1.29.0` negotiates: latest `2025-11-25`, and it accepts versions back to `2024-10-07`.
   - The "era codec" is a passthrough labelled `"2026-07-28"` (`client/era-codec.ts:59`). `selectCodec` returns that same passthrough for every version, so no translation happens.
   - The README, index docblock and package.json all say "targets `draft`, supports `2025-11-25`". Treat that as intent.
5. **No framework package ships an `execute_code` tool.** The code README says so itself (`code/README.md:490`). The pattern is shown in docs only.
6. **The coding-agent example is not sandboxed.** `example/v2-coding-agent/src/tools.tsx:21` runs `node:child_process` `exec` directly. It does not depend on `@agentick/sandbox` or `@agentick/code`.

---

## A) INVENTORY

### MCP client (`@agentick/mcp`)

**1. `withMCP` — connect a session to N MCP servers, with tools auto-registered**

- **What it does:** each server's tools become ordinary session tools named `<serverId>__<tool>`, visible to the model and to `dispatch`, with no JSX needed.
- **Implementation:** `packages/mcp/src/integration/with-mcp.ts:792`; declaration mapping at `:372`
- **Tests:** `packages/mcp/src/__tests__/with-mcp-e2e.spec.ts` — `:195` paginated discovery, `:225` dispatch through the session, `:254` `structuredContent`/`isError` preserved, `:354` `toolPrefix`, `:404` close cascade
- **Status: SHIPPED.** Caveats:
  - Servers connect **one after another inside session install**, so each server adds its connect-and-discover time to `createSession`.
  - A server that fails to connect is silently skipped (`continue`, `:856`). You only see it on `client.status`.
- **Example:**

```tsx
import { StdioClientTransport, withMCP } from "@agentick/mcp";
const app = await createApp(<Agent />, {
  model,
  extensions: [
    withMCP({
      servers: [
        {
          serverId: "fs",
          transport: () =>
            new StdioClientTransport({
              command: "npx",
              args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
            }),
        },
      ],
    }),
  ],
});
const session = await app.createSession();
await session.tools.dispatch("fs__list_directory", { path: "." });
```

The factory form `() => new StdioClientTransport(...)` typechecks and is the multi-session-safe form. See ledger item M2.

**2. Streamable HTTP transport, with optional OAuth**

- **What it does:** `streamableHttpTransport({ url, requestInit?, oauth? })` returns a factory that builds one connection per session. `oauth: true` wires a `DefaultOAuthProvider` whose authorize step arrives at the client as a URL-mode elicitation.
- **Implementation:** `packages/mcp/src/integration/http-transport.ts:109`
- **Tests:** `transport-factory.spec.tsx:115,154,184`; `oauth-elicit.spec.ts:31-226`
- **Status: PARTIAL.** The OAuth flow is unit-tested only; it has never run against a real identity provider (README gap list). WebSocket transport is not implemented.
- **Example:** `transport: streamableHttpTransport({ url: "https://example.com/mcp", oauth: true })`

**3. Remote resources surfaced as `mcp://<alias>/<uri>`**

- **What it does:** a server's resources and resource templates are proxy-registered into the session's resources. The model reads them with `resource_read`; your code reads them with `session.resources`. They update on `list_changed`.
- **Implementation:** `integration/resource-surface.ts:92`
- **Tests:** `with-mcp-resources-e2e.spec.ts:94,120,147,180`; `integration/__tests__/resource-surface.spec.ts` (includes an alias-spoofing adversarial case)
- **Status: SHIPPED.**
- **Example:** automatic from item 1; then `session.resources.read("mcp://fs/…")`.

**4. Remote prompts folded into the session's prompts, with forwarded argument completion**

- **Implementation:** `integration/prompt-surface.ts:128`
- **Tests:** `integration/__tests__/prompt-surface.spec.ts`, `prompt-surface-completion.spec.ts`
- **Status: PARTIAL.** The fold is skipped unless a prompts namespace was installed **before** `withMCP` (a silent ordering dependency). A forwarded completion drops `ctx.signal` (`TODO(mcp-complete-abort)`).

**5. Re-discovery on `list_changed` (tools, prompts, resources)**

- **Implementation:** `with-mcp.ts:892-936`
- **Tests:** `list-changed.spec.ts:120,174`
- **Status: SHIPPED.**

**6. Server-to-client elicitation routed to the session's elicitation harness**

- **Implementation:** `client/elicit-bridge.ts`
- **Tests:** `elicit-bridge.spec.ts`
- **Status: SHIPPED.**

**7. MCP task wire (tools advertising `taskSupport`)**

- **What it does:** mirrors a remote task into the local tasks harness, so the model drives it with the same `task_*` tools as a local task.
- **Implementation:** `integration/task-bridge.ts`
- **Tests:** `task-bridge.spec.ts`, `task-codec.spec.ts`; used end to end in `example/v2-otto`
- **Status: SHIPPED.**

**8. Connection status and lifecycle through the `mcp` bridge**

- **What it does:** `useBridges().mcp?.client(id)` gives `status`, `onStatusChange`, `reconnect`, `reauthenticate`.
- **Implementation:** `client/harness.ts:340`, `client/connection-status.ts`
- **Tests:** `connection-status.spec.ts:18,30`, `connection-lifecycle.spec.ts`, `with-mcp-connection-lifecycle.spec.ts`
- **Status: SHIPPED.** Reading `status` in render is a snapshot; a status change does not trigger a re-render.

**9. `<McpServers />` — connected-server summary in model context**

- **What it does:** exported from `@agentick/compiler-react` (`src/index.ts:115`). It renders by default (the `mcpServerInfo` projection), keyed by the alias you assigned, and includes each server's own `instructions`. It also has a render-prop form, used with `<McpServerLine>`.
- **Implementation:** `packages/compiler-react/src/harness/default-projections.ts:324-365`; `react/components/surfacing.tsx:133`
- **Tests:** `compiler-react/src/__tests__/explicit-surfacing.spec.tsx`, `default-projections.spec.tsx`
- **Status: SHIPPED.** The mcp README only mentions `<Project projectionKey="mcpServerInfo">`, not `<McpServers>`.

**10. Sampling handler, roots, logging level on the raw client**

- **Implementation:** `client/types.ts:186` (`samplingHandler`), `:201` (`roots`)
- **Tests:** `wave2-client.spec.ts`
- **Status: PARTIAL.** Only reachable by constructing `McpClientHarness` yourself. `McpServerConfig` has no sampling or roots fields, so `withMCP` users can't reach them. No default routes sampling to agentick's own model.

**11. `<mcp>` JSX intrinsic**

- **Implementation:** `compiler/src/collect/contributors/mcp.ts:32`; typed at `compiler-react/src/react/jsx-intrinsics.ts:213`
- **Tests:** `compiler-react/src/__tests__/collect.spec.tsx:191` (IR only)
- **Status: ASPIRATIONAL.** Nothing at runtime consumes it. Its transport union includes `"sse"` and `"http"`, which the client doesn't implement. `<mcp serverName="fs" transport="stdio" config={{command:"npx"}}/>` compiles and does nothing.

**12. Typed `mcp/*` wire methods**

- **Where:** declared in `mcp/src/augment.ts` (`mcp/list_tools`, `mcp/get_task`, `mcp/commands`, …)
- **Status: ASPIRATIONAL.** No implementation anywhere; `git grep` across packages finds no handler.

### MCP server (`@agentick/mcp/server`)

**13. `spawnStandaloneMcpServer` — expose `createTool` tools as an MCP server**

- **What it does:** serves your tools over stdio or Streamable HTTP. Handlers receive `ctx.mcp.{user, clientInfo, …}`.
- **Implementation:** `server/spawn.ts`; `McpServerHarness` at `server/harness.ts:231`; `stdioTransport` at `server/transports/stdio.ts:16`; `httpTransport` at `transports/http.ts:705`; `httpMiddlewareTransport` at `:954`
- **Tests:** `server/__tests__/end-to-end.spec.ts`, `spawn.spec.ts`, 20+ projection specs; `runMcpConformance` loopback plus the SDK reference-client peer
- **Status: SHIPPED.**
- **Example:**

```ts
import { createTool } from "@agentick/compiler-react";
import { spawnStandaloneMcpServer, httpTransport } from "@agentick/mcp/server";
import { z } from "zod";
const Echo = createTool({
  name: "echo",
  description: "Echo",
  inputSchema: z.object({ text: z.string() }),
  handler: async ({ text }) => text,
});
const server = await spawnStandaloneMcpServer({
  name: "echo",
  transports: [httpTransport({ port: 3000 })],
  tools: [Echo],
});
```

**14. Server capabilities beyond tools**

- **Covers:** per-connection tool `filter`/`transforms`, prompts, resources, completions, elicitation, logging/progress, tasks, and a security pipeline with RFC 9728 metadata and `WWW-Authenticate`.
- **Evidence:** `server/projection/*`, `server/security/*`, matching specs in `server/__tests__/`
- **Status: SHIPPED.** Gaps from the server README: prompt renders can't elicit; no `_meta` on `prompts/get`; no sampling capability.

**15. Gateway-hosted MCP servers (`createGateway({ mcpServers })`, "Mode B")**

- **Where:** `server/augment.ts:22` declares the type. Nothing populates it.
- **Status: ASPIRATIONAL.** The server README itself says "(preview)".

**16. `McpServerHarness.asClient()` (the `mcp://gateway/<name>` direct form)**

- **Where:** `server/harness.ts:542-548`
- **Status: ASPIRATIONAL.** It throws "not yet implemented".

**17. `agentick-mcp-server` CLI**

- **Where:** `server/bin.ts`
- **Status: PARTIAL.** No test of the bin itself found, and its docblock example is wrong (ledger M7).

**18. `runMcpConformance` (`@agentick/mcp/testing`)**

- **Implementation:** `testing/conformance.ts:934`
- **Status: SHIPPED.** Its parameter type `McpConformanceFactories` is not exported (README admits this).

### Sandbox (`@agentick/sandbox` plus providers)

**19. `sandbox:` slot and the four built-in tools (`bash`, `read_file`, `write_file`, `edit_file`)**

- **Implementation:** `sandbox/src/extension.ts`; `augment.ts:74` (`registerNamespaceSlot`); `react/tools.tsx:34,62,81,109`
- **Tests:** `app/src/__tests__/sandbox-namespace.spec.tsx:36,57,100`; `sandbox/src/react/__tests__/tools-ctx-sandbox.spec.ts:74-123`; `react/__tests__/tools.spec.ts`
- **Status: SHIPPED.**
- **Example:**

```tsx
import { defineSandbox } from "@agentick/sandbox-local";
import { Bash, ReadFile, WriteFile, EditFile } from "@agentick/sandbox/react";
const Coder = () => (
  <>
    <Bash.Tool />
    <ReadFile.Tool />
    <WriteFile.Tool />
    <EditFile.Tool />
  </>
);
const app = await createApp(<Coder />, {
  model,
  sandbox: defineSandbox({
    allow: { read: ["/workspace/**"], exec: { allow: ["git *", "npm test"] } },
  }),
});
```

**20. Approval gate: static ACL, then an elicitation prompt, then a remembered session grant**

- **Implementation:** `sandbox/src/harness.ts:158` (timeout default `:204` = 30s, then deny); `acl.ts:30`
- **Tests:** `sandbox/src/__tests__/harness.spec.ts`
- **Status: SHIPPED.** No static deny list for read/write (README gap).

**21. `<Sandbox>` component (second or tree-scoped sandbox), plus `useSandbox()`**

- **Implementation:** `react/component.tsx`
- **Tests:** `react/__tests__/component.spec.tsx:74,117`
- **Status: PARTIAL.** `mountAllow` and `setup` can't be set from JSX. Registering a duplicate id silently overwrites (ledger S3).
- **Example:**

```tsx
import { dockerProvider } from "@agentick/sandbox-docker";
import { Sandbox, Bash } from "@agentick/sandbox/react";
import { withSandbox } from "@agentick/sandbox";
const Agent = () => (
  <Sandbox
    id="docker"
    provider={dockerProvider({ image: "node:22-slim" })}
    allow={{ exec: { deny: ["rm -rf *"] } }}
  >
    <Bash.Tool />
  </Sandbox>
);
await createApp(<Agent />, { model, extensions: [withSandbox()] });
```

**22. `ctx.sandbox` inside custom tools**

- **Implementation:** `sandbox/src/augment.ts` (type); `app/src/harness.ts:2990` (value)
- **Tests:** `sandbox-namespace.spec.tsx:57`; `tool-executor/src/__tests__/ctx-extensions.spec.ts`
- **Status: SHIPPED.**
- **Example:**

```ts
export const Typecheck = createTool({
  name: "typecheck",
  description: "Run tsc",
  inputSchema: z.object({}),
  async handler(_input, { ctx }) {
    const sb = ctx.sandbox?.get("primary");
    if (!sb) return "no sandbox";
    const { stdout, exitCode } = await sb.exec({ command: "npx tsc --noEmit" });
    return exitCode === 0 ? "clean" : stdout;
  },
});
```

**23. `applyEdits`, the pure edit transform**

- **What it does:** exact, then whitespace-normalized, then indent-adjusted matching; range edits; rejects overlapping edits.
- **Implementation:** `sandbox/src/edit.ts:589`
- **Tests:** `__tests__/edit.spec.ts`
- **Status: SHIPPED.**
- **Example:** `applyEdits(src, [{ old: "const x = 1;", new: "const x = 2;" }])`

**24. Streaming exec output as events**

- **What it does:** `app.events({ surface: "sandbox", phase: "delta" })`
- **Tests:** `harness.spec.ts`
- **Status: SHIPPED.**

**25. Runtime mounts, `spawn` with a control channel, borrowing a session's sandbox**

- **Evidence:** `harness.spec.ts`; `sandbox-local/src/__tests__/isolation.spec.ts` (jailed spawn, macOS)
- **Status: SHIPPED** on local/macOS. Docker and Lambda: mounts are unsupported and throw a typed error.

**26. `/files` — `file://` resources over a sandbox or a directory**

- **Implementation:** `files/file-resolver.ts:58,87,111`
- **Tests:** `files/__tests__`
- **Status: PARTIAL.** `sandboxFileResolver` is text-only.

**27. Hibernate/restore (`SandboxSnapshot`, `provider.restore`)**

- **Status: ASPIRATIONAL.** Types declared, not wired; no provider implements them.

**28. Provider: `@agentick/sandbox-local`**

- **What it does:** real OS jail — macOS Seatbelt, Linux bwrap/unshare — plus an egress proxy. Where no jail exists it reports `isolation: "none"`.
- **Tests:** `provider-conformance.spec.ts`; proven containment on macOS `isolation.spec.ts:285`; Linux cases skipped here `:379`
- **Status: PARTIAL.** Linux jail never run by this suite; Windows has no jail; per-domain egress bypassable (proxy env vars).

**29. Provider: `@agentick/sandbox-docker`**

- **What it does:** one container per sandbox, over the Docker Engine API, no third-party dependencies.
- **Tests:** conformance ran live and passed here.
- **Status: PARTIAL.** No per-domain egress (`NetworkRule[]` throws), no per-exec kill, `diskMb` not mapped.

**30. Provider: `@agentick/sandbox-lambda`**

- **What it does:** a Firecracker microVM with an in-VM agent.
- **Tests:** loopback conformance plus an egress-proxy spec. Real-AWS conformance skipped.
- **Status: PARTIAL, bordering on ASPIRATIONAL for production.** The README itself says `network: false` deny-all is unverified and security-critical, and there is no IMDS lock. I can't confirm that the AWS "Lambda MicroVMs" API it targets exists — **unknown**.

### Code execution (`@agentick/code`, `code-host`, `code-secure-exec`)

**31. `code:` slot and `session.code.execute`**

- **What it does:** runs model-written programs as a journaled, guardable, abortable operation with typed outcomes (`returned` / `no-value` / `threw` / `budget-exceeded`).
- **Implementation:** `code/src/harness.ts:151`; `extension.ts:42`; `definition.ts:53`
- **Tests:** `code/src/__tests__/conformance.spec.ts`, `harness.spec.ts`, `readme-examples.type.spec.ts`; `app/src/__tests__/code-namespace.spec.tsx`
- **Status: SHIPPED.**
- **Example:**

```tsx
import { defineCode } from "@agentick/code";
import { hostRuntime } from "@agentick/code-host";
const app = await createApp(<Agent />, {
  model,
  code: defineCode({ runtime: hostRuntime({ language: "typescript" }), budgets: { timeMs: 5000 } }),
});
const session = await app.createSession();
const res = await session.code!.execute({
  source: "return 1 + 1",
  bindings: { tools: { recall: (i: unknown) => session.tools.dispatch("recall", i) } },
});
if (res.outcome === "returned") console.log(res.value);
```

**32. `hostRuntime` (default: subprocess of node/bun) and `sandboxHost` (same, inside a sandbox)**

- **Implementation:** `code-host/src/host-runtime.ts:68`, `sandbox-host.ts:51`
- **Tests:** `provider-conformance.spec.ts`; `sandbox-placement.spec.ts:109-170` (containment on macOS with paired unjailed controls)
- **Status: SHIPPED.** The default runtime is **not** contained; the README says so clearly.
- **Example:** `createApp(<Agent />, { model, sandbox: defineSandbox(), code: defineCode({ runtime: sandboxHost() }) })`

**33. `secureExec` — isolated-vm V8 isolate**

- **What it does:** no fs, no network, no `require`.
- **Implementation:** `code-secure-exec/src/runtime.ts:25`
- **Tests:** `containment.spec.ts` (21), `provider-conformance.spec.ts` (30)
- **Status: SHIPPED**, caveats: native dependency, Node >= 24; `outputBytes` uncapped; one abort test flaky under load.
- **Example:** `code: defineCode({ runtime: secureExec({ language: "typescript" }) })`

**34. An `execute_code` tool that the model can call**

- **Status: ASPIRATIONAL.** Documented pattern only, and the code README's version doesn't compile (ledger C1). A working version:

```ts
export const ExecuteCode = createTool({
  name: "execute_code",
  description: "Run a TypeScript program; tools.* are in scope",
  inputSchema: z.object({ source: z.string() }),
  async handler({ source }, { ctx }) {
    const result = await ctx.code?.execute({
      source,
      bindings: { tools: { search: (i: unknown) => ctx.tools!.dispatch("search", i) } },
    });
    return JSON.stringify(result);
  },
});
```

### `@agentick/spec-conformance`

**35. Protocol conformance suites** (journal, bus, inbox, transport, wire, harness, compiler, executors, …)

- **Evidence:** `packages/spec-conformance/src/index.ts`, used by about 30 packages
- **Status: SHIPPED internally, but `"private": true`** — third-party authors can't install it. Installable conformance suites: `runMcpConformance`, `runSandboxProviderConformance` (`sandbox/src/testing/conformance.ts:59`), `runCodeConformance` (`code/src/conformance.ts:95`, from `@agentick/code/testing`).

### Examples

- **`example/v2-otto`:** typechecks (0 errors), needs `OPENAI_API_KEY`. Shows MCP for real: an in-memory `McpServerHarness`, `withMCP`, and a background task across the MCP wire. Not showcase-quality code:
  - builds the server with 3 hand-built substrate objects (`src/index.ts:74-79`) instead of `spawnStandaloneMcpServer`
  - its app-level tool needs a custom `AppExtension` plus a `handlerRef` string (`:124-137`, `:151-160`)
- **`example/v2-coding-agent`:** typechecks (0 errors). A naive agent built to showcase the client API.
  - `run_shell` is an **unsandboxed** `child_process.exec` (`tools.tsx:21,269`).
  - No sandbox and no code runtime.
  - **We have no real coding agent to showcase.** One that would be real is about 10 lines: slot `defineSandbox` plus `<Bash.Tool/>`, `<ReadFile.Tool/>`, `<WriteFile.Tool/>`, `<EditFile.Tool/>` plus `<Timeline/>` (item 19 already typechecks).

---

## B) DX LEDGER

### MCP

**M1 (high): no MCP JSX surface, while the docs promise `<MCP>`.**

- **Where:** CLAUDE.md primitives table; `<mcp>` intrinsic `jsx-intrinsics.ts:213`
- **Problem:** React developers will write `<mcp …/>`; it typechecks and silently does nothing.
- **Fix:** wire `declarations.mcp` into the session harness, or delete the intrinsic and the `MCPDeclaration` placeholder today. Target:

```tsx
<MCP id="github" transport={streamableHttpTransport({ url, oauth: true })} />
```

Until then, reject `<mcp>` with a diagnostic.

**M2 (high): the README quick start ships the multi-session bug the same README warns about.**

- **Where:** `mcp/README.md:40-55` hands a `new StdioClientTransport(...)` instance to `createApp`; `:118-123` calls that "broken for several" sessions.
- **Fix:** document `transport: () => new StdioClientTransport({...})` (verified to typecheck), or add a client-side `stdioClientTransport({ command, args })` factory matching `streamableHttpTransport`.

**M3 (high): client and server transport names collide conceptually.**

- **Where:** client `StdioClientTransport` (class) and `streamableHttpTransport()`; server `stdioTransport()` and `httpTransport()` (`server/index.ts`).
- **Problem:** `stdioTransport` imported from the wrong subpath is a server transport.
- **Fix:** one scheme: `mcp.stdio({...})` / `mcp.http({...})` on the client; `serveStdio()` / `serveHttp()` on the server.

**M4 (high): every unannotated MCP tool asks the user for confirmation by default.**

- **Where:** `with-mcp-e2e.spec.ts:485`; `tool-executor/src/confirm.ts:76`
- **Problem:** the MCP default for a missing annotation is `destructiveHint: true`. A headless app, or a client that doesn't render elicitations, stalls on the first tool call. `withMCP` has no per-server opt-out; you need an app-level `onToolConfirm` hook.
- **Fix:** `withMCP({ servers: [{ serverId, transport, confirm: "never" | "destructive" | "always" }] })`, and document the behaviour prominently.

**M5 (med): the one-install-many-packages story is false.**

- **Where:** `mcp/src/index.ts:10-13`; `mcp/package.json` description
- **Problem:** both claim the metapackage bundles MCP; there is no metapackage.
- **Fix:** delete the claim, or build `agentick`.

**M6 (med): documented codec export doesn't exist.**

- **Where:** `mcp/README.md` API table lists `DraftPassthroughCodec`
- **Problem:** actual export is `CanonicalPassthroughCodec` (verified: TS2305).
- **Fix:** correct the README.

**M7 (med): the bin docblock example throws.**

- **Where:** `server/bin.ts:18-24` nests `config: { name, transports }`
- **Problem:** `validateOptions` requires `name` at top level (`config.ts:532`) → "name must be a non-empty string".
- **Fix:** use the flat shape.

**M8 (med): MCP has no namespace slot, unlike sandbox and code.**

- **Where:** `registerNamespaceSlot` exists for sandbox, code, knobs, state, timeline, prompts, skills, completions — not mcp.
- **Fix:** `createApp(<Agent/>, { mcp: defineMCP({ servers: [...] }) })`

**M9 (med): server connections are serial, on session creation, per session.**

- **Where:** `with-mcp.ts:814-856`
- **Problem:** N×M connections and serial latency.
- **Fix:** `Promise.all` the connects; longer term, the pooled connection the README plans.

**M10 (med): the server README's "Mode B" and `mcp://gateway` read as a deployment mode.**

- **Where:** `server/README.md:39-50, 993-1010`
- **Problem:** both unimplemented; `asClient` throws.
- **Fix:** move them to "Roadmap".

**M11 (low): the mcp README never mentions `<McpServers>`.**

- **Fix:** document `<McpServers>{(s) => …}</McpServers>`.

**M12 (low): `servers` is static at `createApp`.**

- **Problem:** README's per-principal `serverId: \`linear:user-${principal.userId}\`` example has no principal in scope at app construction.
- **Fix:** accept `servers: (session) => McpServerConfig[]`.

**M13 (low): one interface defined twice.**

- **Where:** `McpHookBridge` (`bridge-types.ts`) and `McpHookBridgeImpl` (`with-mcp.ts:341`), same shape.
- **Fix:** delete the Impl copy.

**M14 (low): typed wire methods with no handler.**

- **Where:** `mcp/*` entries in `WireMethods` (`augment.ts`)
- **Problem:** typed but served nowhere; contradicts the README's "not wire-exposed".
- **Fix:** delete until implemented.

### Sandbox

**S1 (high): the headless first run stalls.**

- **Where:** `harness.ts:204`
- **Problem:** `defineSandbox()` with no `allow` list sends every exec/read/write to an elicitation. With no UI it waits 30s, then denies, on every call.
- **Fix:** an explicit, named unattended mode:

```ts
defineSandbox({ allow: { exec: "*" } }); // or: approvals: "none"
```

Also warn once when no elicitation consumer is attached.

**S2 (med): two `defineSandbox`s with different signatures; only one provider has one.**

- **Where:** `sandbox/src/definition.ts` and `sandbox-local/src/define-sandbox.ts`. Docker and Lambda have none.
- **Problem:** Docker users must know to use `defineSandbox({ provider: dockerProvider() })` from the base package.
- **Fix:** each provider exports `defineSandbox`, or the base takes `defineSandbox(dockerProvider(), {...})`.

**S3 (med): duplicate sandbox ids silently overwrite; the first one leaks.**

- **Where:** `bridge.ts:132,137` use `harnesses.set(...)` with no check.
- **Problem:** slot `defineSandbox` plus a default `<Sandbox>` both claim `"primary"`. The first harness leaks (workspace/container never destroyed), and session-close teardown destroys the wrong one.
- **Fix:** throw on a duplicate id.

**S4 (med): `.Tool` is a trap for React developers.**

- **Where:** `<Bash.Tool />`; README needs an `[!IMPORTANT]` box to explain it.
- **Fix:** make the created tool itself the component (`<Bash />`) while keeping it a value, or export `BashTool`.

**S5 (med): two `createTool`s.**

- **Where:** `@agentick/tool` (no `.Tool`) and `@agentick/compiler-react` (with `.Tool`). The MCP server README uses one, the sandbox README the other.
- **Fix:** one export (compiler-react re-exports it), or clearly document which to use.

**S6 (med): `use:` isn't per mount position.**

- **Where:** `compiler-react/src/react/create-tool.tsx:124` shares one mutable cell per created tool.
- **Problem:** mount the same tool under two `<Sandbox>`es and `useSandbox()` becomes last-render-wins, contradicting the sandbox README's "tree-positional" claim.
- **Fix:** key captured deps per fiber, or forbid mounting the same tool twice.

**S7 (low): same method, two call shapes.**

- **Where:** `harness.exec({ command })` vs `handle.exec(command, opts)` (`contract.ts:92`, used in `setup`).
- **Fix:** object form on both.

**S8 (low): two different "network" settings.**

- **Where:** sandbox-local `defineSandbox({ network })` is proxy config; `allow.network` is the policy.
- **Fix:** rename the first to `proxy`.

**S9 (low): stale error message.**

- **Where:** `<Sandbox>` throws "Add `withSandbox()` to `AppHarnessOptions.extensions`".
- **Fix:** point it at the `sandbox:` slot.

### Code

**C1 (high): the code README's `execute_code` example doesn't compile.**

- **Where:** `code/README.md:416-425` uses `input:` (the field is `inputSchema`) and has no `description`.
- **Problem:** verified TS2322 (`unknown` not assignable to `{source}`). `readme-examples.type.spec.ts` doesn't cover this block. CLAUDE.md's "Stateful Tool Pattern" and `ctx.sandbox` examples make the same `input:` mistake.
- **Fix:** use `inputSchema`; add the block to the type-spec.

**C2 (high): the code README is stale about runtimes.**

- **Where:** `code/README.md:487` — "One runtime ships … an in-process isolate is still to come".
- **Problem:** `@agentick/code-secure-exec` ships that isolate.

**C3 (med): three names for one axis — sandbox vs code-host vs code-secure-exec.**

- **Problem:** "sandbox" = place to run shell commands; "code" = place to run programs; `sandboxHost` puts code inside a sandbox. `secureExec` is backed by `isolated-vm`, not anything called secure-exec.
- **Fix:** rename to `code-subprocess` / `code-isolate` (`isolateRuntime()`), and a one-table decision guide (shell access → sandbox; compute over bindings → isolate; full engine, jailed → `sandboxHost`).

**C4 (med): no built-in model-facing tool.**

- **Problem:** every adopter re-writes the same 10-line `execute_code` tool.
- **Fix:** `ExecuteCode` from `@agentick/code/react`, mountable as `<ExecuteCode.Tool bindings={…} />`.

**C5 (low): definition helpers inconsistent.**

- **Problem:** `defineCode` returns a branded definition; `defineSandbox` returns a plain identity object.
- **Fix:** pick one.

### Cross-cutting

**X1 (med): `spec-conformance` is private but presented as how to "conform".**

- **Fix:** publish it, or say "internal".

**X2 (low): leftover directories.**

- **Where:** `packages/agentick`, `packages/sandbox-secure-exec`
- **Fix:** delete them locally.

---

## Showcase snippet

Typechecks today with 0 errors. MCP tools sit next to a local JSX tool, and the connected servers render into context through `<McpServers />`.

```tsx
import { createApp } from "@agentick/app/react";
import { System, McpServers, createTool } from "@agentick/compiler-react";
import { Timeline } from "@agentick/timeline/react";
import { streamableHttpTransport, withMCP } from "@agentick/mcp";
import { aisdk } from "@agentick/model-ai-sdk";
import { openai } from "@ai-sdk/openai";
import { z } from "zod";

const Triage = createTool({
  name: "triage",
  description: "Record an issue's severity",
  inputSchema: z.object({ issue: z.number(), severity: z.enum(["p0", "p1", "p2"]) }),
  handler: async ({ issue, severity }) => `#${issue} marked ${severity}`,
});

const Agent = () => (
  <>
    <System>Triage open issues. Read them with the github__* tools, then call triage.</System>
    <McpServers />
    <Triage.Tool />
    <Timeline />
  </>
);

const app = await createApp(<Agent />, {
  model: aisdk(openai("gpt-4o-mini")),
  extensions: [
    withMCP({
      servers: [
        {
          serverId: "github",
          transport: streamableHttpTransport({
            url: "https://api.githubcopilot.com/mcp/",
            oauth: true,
          }),
        },
      ],
    }),
  ],
});
```

State honestly next to it:

- The MCP server is configured in `createApp`, not in JSX.
- `oauth: true` needs a client that renders URL-mode elicitations, and the flow is unit-tested only.
- Unannotated GitHub tools will ask for confirmation before running (M4).
- The GitHub MCP URL is illustrative; I didn't verify it.
