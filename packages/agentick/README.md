# agentick

**agentick in one install.** Applications for models, written as functions or as React: the app, both compilers, Timeline, knobs, state, gates, tools, the gateway, the wire transports and the client, re-exported from one package. It holds no code of its own; every name is an explicit re-export of the package that owns it.

## Install

```bash
npm i agentick@next @agentick/model-openai@next
npm i react   # only for agentick/react
```

> [!IMPORTANT]
> Keep `@next` on every install line. `npm i agentick` without a tag resolves `latest`, which is the unrelated 0.15 line.

`react` is an optional peer: the `agentick` root never imports it. Model providers stay separate installs because each one pulls in its provider's SDK.

## Quick start

An agent is a function from its context to nodes:

```ts
import { createApp, system, timeline } from "agentick";
import { openai } from "@agentick/model-openai";

const app = await createApp(() => [system("You are a helpful assistant."), timeline()], {
  model: openai("gpt-4o-mini"),
});

const session = await app.createSession();
const handle = await session.send({ messages: [{ role: "user", content: "Hi" }] });
console.log((await handle.result).response);

await app.closeApp();
```

The same agent in React, from `agentick/react`:

```tsx
import { createApp, System, Timeline } from "agentick/react";
import { openai } from "@agentick/model-openai";

const app = await createApp(
  <>
    <System>You are a helpful assistant.</System>
    <Timeline />
  </>,
  { model: openai("gpt-4o-mini") },
);
```

The same agent in JSX without React: set `jsxImportSource` to `agentick` (tsconfig, or `/** @jsxImportSource agentick */` per file) and use the components from `agentick`:

```tsx
/** @jsxImportSource agentick */
import { createApp, System, Timeline } from "agentick";

const app = await createApp(
  () => (
    <>
      <System>You are a helpful assistant.</System>
      <Timeline />
    </>
  ),
  { model: openai("gpt-4o-mini") },
);
```

The component names match `agentick/react`; the entry decides which runtime they belong to, and mixing the two is a type error. Agent intrinsics (`<message>`, `<tool>`) exist only in files on the `agentick` or `agentick/react` JSX source; React agents that use only components need no JSX setting. See `docs/site/specs/jsx-runtime.md` §8 for the TypeScript setups.

Each entry types its root: `createApp` from `agentick` takes a function, from `agentick/react` an element. A tool defined once with `createTool` mounts in either form, `tool(Weather)` or `<Tool definition={Weather} />`.

## Entry points

Each entry targets one environment. Server entries never reach a browser bundle, and browser entries never import Node modules.

| Entry                        | Environment | Exports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agentick`                   | server      | `createApp`, `run`, `createGateway` (function roots); `component` and the builders `system`, `user`, `assistant`, `grounding`, `section`, `messages`, `tag` (application tags), `timeline`, `knobs`, `resources`, `tool`, `model`; their JSX components (`System`, `Section`, `Message`, `Timeline`, `Knobs`, `Resources`, `Tool`, `Model`, …); `createTool`, `defineTimeline`, gates, delegation, model utilities; decision models: the `decisions` question constructors (`decisions.noul`/`choice`/`score`, answered through `ctx.decisions`), `defineDecisionModelAdapter` and the `Decide*`/`Decision*`/answer types; content: the `blocks` namespace, `jsonSchema`/`toJsonSchema`, `extractText`, the `is*Block` guards; event queries for `app.events` (`logEventQuery`, `progressEventQuery`, `timelineEventQuery`, `channelEventQuery`, `sessionStatusEventQuery`); `isAgentickError` and the elicitation errors; types, including the handles `App`, `Session`, `Gateway` and the interceptor bags `CommandHooks`/`CommandGuards`, `Observability` (`ctx.log`/`ctx.trace`/`ctx.metrics` on every handler ctx), and the prompt and skill shapes `PromptDeclaration`, `PromptRenderCtx`, `Skill`. No React |
| `agentick/react`             | server      | `createApp`, `run`, `createGateway` (element roots); `reactCompiler`; the components (`System`, `Section`, `Message`, `Timeline`, `Knobs`, `Resources`, `Model`, `Tool`, …), `createTool`, and the hooks (`useKnob`, `useSessionState`, `useHistory`, `useAgentContext`, `useGate`, …)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `agentick/jsx-runtime`       | any         | the JSX runtime for `jsxImportSource: "agentick"` (and `agentick/jsx-dev-runtime`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `agentick/react/jsx-runtime` | any         | React's JSX runtime with the agent intrinsics, for `jsxImportSource: "agentick/react"` (and `agentick/react/jsx-dev-runtime`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `agentick/server`            | Node        | the server transports ([websocket](../transport-websocket), [http](../transport-http), [in-process](../transport-in-process)); the gateway authorizers `allow`, `staticGrants`, `claims`, `anonymousIdentity` and their types; the ingress-auth errors                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `agentick/client`            | browser     | [client](../client), the WebSocket and HTTP client transports; the content, timeline and stream types; `blocks`, `jsonSchema`, `extractText`, the `is*Block` guards, `foldCost`; `ClientMiddleware`, `forMethod`; `createTool` (a tool the browser runs)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `agentick/client/react`      | browser     | [client-react](../client-react)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `agentick/client/angular`    | browser     | [client-angular](../client-angular)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `agentick/wire`              | any         | `defineWireExtension`, `WireRpcError`, `ErrorCode`; the types `WireMethods`, `WireMethod`, `WireParams`, `WireResult`, `WireNotifications`, `ErrorData`, `WireErrorCode`, `WireErrorData`, `WireExtension`, `WireExtensionContext`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `agentick/stores`            | server      | the in-memory store defaults and store protocol types of timeline, session, tasks, knobs, state, resources and [store](../store); the adapter-author types (`StoreCtx`, `Store`, `LogStore`, `SessionRecord`, `SessionIndex`, `Cursor`, …) and `ReadFailed`/`WriteFailed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `agentick/testing`           | test runner | `scriptedAdapter`, `scriptedDecisions`, `flush`/`waitFor`, and the store conformance suites (these import vitest)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

### Name the handles

```ts
import { createApp, system, type App, type Session } from "agentick";

const app: App = await createApp(() => system("x"));
const session: Session = await app.createSession();
```

`Gateway` names what `createGateway` returns.

### Add a wire method

Declare the row once, in a file both your server and your browser code import:

```ts
// src/wire-contract.ts
declare global {
  namespace Agentick {
    interface WireMethods {
      "orders/status": {
        params: { sessionId: string; id: string };
        result: { status: "pending" | "shipped" };
      };
    }
  }
}
export {};
```

Serve it:

```ts
import "./wire-contract.js";
import { createGateway } from "agentick";
import { defineWireExtension } from "agentick/wire";

const orders = defineWireExtension({
  name: "@acme/orders",
  namespace: "orders",
  methods: {
    "orders/status": async ({ id }) => ({ status: id.startsWith("A") ? "shipped" : "pending" }),
  },
});

const gateway = await createGateway({ wireExtensions: [orders] });
```

Call it. The session handle grows `orders.status`, with no client code:

```ts
import "./wire-contract.js";

const { status } = await session.orders.status({ id: "o1" });
```

The built-in harnesses add their rows with the same block. `declare module "agentick/wire"` or `"@agentick/spec"` is a `TS2300 Duplicate identifier 'WireMethods'`; a `declare module` on any other entry declares an unrelated interface, so the row's first use fails to compile.

> [!WARNING]
> `namespace Agentick { … }` needs the `declare global` around it. Written bare inside a module, it declares a module-local namespace nobody reads, and nothing reports it until you use the row.

`Agentick.WireNotifications`, `Agentick.MessageSource` (the `metadata.source` provenance slots) and `Agentick.ErrorData` widen the same way. A key in `ErrorData` is a legal `WireRpcError` code with typed `data`:

```ts
import { WireRpcError } from "agentick/wire";

declare global {
  namespace Agentick {
    interface ErrorData {
      [-32060]: { orderId: string };
    }
  }
}

throw new WireRpcError(-32060, "order not found", { orderId: id });
```

### Serve an agent

`createGateway` accepts roots, so it comes from the entry whose roots you write; `agentick/server` supplies the transport.

```tsx
import { createGateway } from "agentick/react";
import { webSocketServerTransport } from "agentick/server";
import { openai } from "@agentick/model-openai";

const gateway = await createGateway({ transports: [webSocketServerTransport({ port: 8080 })] });
await gateway.listen();
await gateway.createApp(<Support />, {
  appId: "support",
  model: openai("gpt-4o-mini"),
});
```

### Chat from the browser

```tsx
import { websocket } from "agentick/client";
import { AgentickProvider, useChat } from "agentick/client/react";

export function App() {
  return (
    <AgentickProvider transport={websocket({ url: "wss://example.com/agentick" })}>
      <Chat />
    </AgentickProvider>
  );
}

function Chat() {
  const chat = useChat({ app: "support" });
  return (
    <>
      {chat.messages.map((message) => (
        <p key={message.key}>
          <b>{message.role}</b> {message.text}
        </p>
      ))}
      <button onClick={() => chat.send("Hi")}>Say hi</button>
    </>
  );
}
```

The same chat in Angular (`@angular/core` `^20`, an optional peer):

```ts
import { Component } from "@angular/core";
import { websocket } from "agentick/client";
import { injectChat, provideAgentick } from "agentick/client/angular";

export const appConfig = {
  providers: [
    provideAgentick({ transport: () => websocket({ url: "wss://example.com/agentick" }) }),
  ],
};

@Component({
  selector: "app-chat",
  template: `
    @for (message of chat.messages(); track message.key) {
      <p>
        <b>{{ message.role }}</b> {{ message.text }}
      </p>
    }
    <button (click)="chat.send('Hi')">Say hi</button>
  `,
})
export class ChatComponent {
  readonly chat = injectChat(() => ({ app: "support" }));
}
```

### Test without a provider

```ts
import { createApp, system } from "agentick";
import { scriptedAdapter } from "agentick/testing";

const app = await createApp(() => system("x"), { model: scriptedAdapter("ok") });
```

## Installed separately

These carry drivers, SDKs or optional capability, so they are not bundled: model providers (`@agentick/model-openai`, `-anthropic`, `-google`, `-ai-sdk`, `-typesafe`, `-chatjimmy`), `@agentick/mcp` (`mcpServers()` and `<McpServers>` live there), `@agentick/sandbox` and its providers, `@agentick/code`, `@agentick/skills` and `@agentick/prompts` (`withSkills`, `withPrompts`, `definePrompt`; their data types `Skill` and `PromptDeclaration` come from `agentick`), `@agentick/live`, `@agentick/subscriptions`, `@agentick/connector`, `@agentick/eval`, `@agentick/credentials`, `@agentick/telemetry-otlp`, the durable stores (`@agentick/timeline-postgres`, `@agentick/timeline-fs`, `@agentick/tasks-store-postgres`, `@agentick/session-store-postgres`), and `@agentick/cluster`.

> [!WARNING]
> Install `agentick` and every `@agentick/*` package at one version. `agentick` pins its bundled packages exactly, so mixing versions loads two copies of `@agentick/runtime`; the second copy throws `DuplicateRuntimeError` at load.

## Roadmap & known gaps

- Planned: `defineMCP` and a string form of `session.send("Hi")`; they land here when their packages ship them.
- A Next.js entry is not planned as a subpath yet; serving from a route handler uses `fetchServerTransport` from `agentick/server`.
- `agentick/testing` re-exports vitest-based conformance suites, so importing it needs vitest installed even when you only want `scriptedAdapter`. Import `@agentick/model/testing` directly to avoid that.
- Verified by `src/__tests__/no-react.spec.ts` (the root loads and runs with React unresolvable), `src/__tests__/surface.spec.tsx` (slot augmentations and root typing from both entries, one `createTool` mounted in both forms), `src/__tests__/entries.spec.ts` (every adopter export on its entry, the handle types, typed `app.events` payloads), `src/__tests__/augmentation.spec.ts` (one `Agentick` block types the wire entry, the client handle, `forMethod`, `defineWireExtension`, the gateway hooks, `MessageSource` and `WireRpcError` codes) and `src/__tests__/wire-augmentation-order.spec.ts` (an adopter block listed before or after the built-ins leaves every row typed; `declare module` on the wrong targets fails to compile).
