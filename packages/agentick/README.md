# agentick

**agentick in one install.** Applications for models, built with React: the app, the JSX compiler, Timeline, knobs, state, gates, tools, the gateway, the wire transports and the client, re-exported from one package. It holds no code of its own; every name is an explicit re-export of the package that owns it.

## Install

```bash
npm i agentick@next @agentick/model-openai@next react
```

> [!IMPORTANT]
> Keep `@next` on every install line. `npm i agentick` without a tag resolves `latest`, which is the unrelated 0.15 line.

Model providers stay separate installs because each one pulls in its provider's SDK.

## Quick start

```tsx
import { createApp, System } from "agentick";
import { openai } from "@agentick/model-openai";

const app = await createApp(<System>You are a helpful assistant.</System>, {
  model: openai("gpt-4o-mini"),
});

const session = await app.createSession();
const handle = await session.send({ messages: [{ role: "user", content: "Hi" }] });
console.log((await handle.result).response);

await app.closeApp();
```

## Entry points

Each entry targets one environment. Server entries never reach a browser bundle, and browser entries never import Node modules.

| Entry                   | Environment | Re-exports from                                                                                                                                                                                                                     |
| ----------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentick`              | server      | [app](../app) (`/react`), [compiler-react](../compiler-react), [timeline](../timeline), [knobs](../knobs), [state](../state), [gates](../gates), [tool](../tool), [session](../session), [model](../model), [spec](../spec) (types) |
| `agentick/server`       | Node        | [gateway](../gateway), [transport-websocket](../transport-websocket), [transport-http](../transport-http), [transport-in-process](../transport-in-process)                                                                          |
| `agentick/client`       | browser     | [client](../client), the WebSocket and HTTP client transports                                                                                                                                                                       |
| `agentick/client/react` | browser     | [client-react](../client-react)                                                                                                                                                                                                     |
| `agentick/stores`       | server      | the in-memory store defaults and store protocol types of timeline, session, tasks, knobs, state, resources and [store](../store)                                                                                                    |
| `agentick/testing`      | test runner | `scriptedAdapter`, `flush`/`waitFor`, and the store conformance suites (these import vitest)                                                                                                                                        |

### Serve an agent

```tsx
import { createGateway, webSocketServerTransport } from "agentick/server";
import { reactCompiler } from "agentick";
import { openai } from "@agentick/model-openai";

const gateway = await createGateway({ transports: [webSocketServerTransport({ port: 8080 })] });
await gateway.listen();
await gateway.createApp(<Support />, {
  appId: "support",
  options: { compiler: reactCompiler(), model: openai("gpt-4o-mini") },
});
```

### Read a session from the browser

```tsx
import { createClient, websocket } from "agentick/client";
import { useHandle } from "agentick/client/react";

const client = await createClient({ transport: websocket({ url: "wss://example.com/agentick" }) });
await client.connect();
const session = client.session("sess-123");

export function Transcript() {
  const entries = useHandle(session.timeline);
  return (
    <ul>
      {entries.map((e) => (
        <li key={e.id}>{JSON.stringify(e.content)}</li>
      ))}
    </ul>
  );
}
```

### Test without a provider

```tsx
import { createApp, System } from "agentick";
import { scriptedAdapter } from "agentick/testing";

const app = await createApp(<System>x</System>, { model: scriptedAdapter("ok") });
```

## Installed separately

These carry drivers, SDKs or optional capability, so they are not bundled: model providers (`@agentick/model-openai`, `-anthropic`, `-google`, `-ai-sdk`, `-typesafe`, `-chatjimmy`), `@agentick/mcp`, `@agentick/sandbox` and its providers, `@agentick/code`, `@agentick/skills`, `@agentick/prompts`, `@agentick/live`, `@agentick/subscriptions`, `@agentick/connector`, `@agentick/eval`, `@agentick/credentials`, `@agentick/telemetry-otlp`, the durable stores (`@agentick/timeline-postgres`, `@agentick/timeline-fs`, `@agentick/tasks-store-postgres`, `@agentick/session-store-postgres`), and `@agentick/cluster`.

> [!WARNING]
> Install `agentick` and every `@agentick/*` package at one version. `agentick` pins its bundled packages exactly, so mixing versions loads two copies of `@agentick/runtime`; the second copy throws `DuplicateRuntimeError` at load.

## Roadmap & known gaps

- `<Model>` (declaring the model in the tree), `useChat` in `agentick/client/react`, and a string form of `session.send("Hi")` land here when their packages ship them.
- A Next.js entry is not planned as a subpath yet; serving from a route handler uses `fetchServerTransport` from `agentick/server`.
- `agentick/testing` re-exports vitest-based conformance suites, so importing it needs vitest installed even when you only want `scriptedAdapter`. Import `@agentick/model/testing` directly to avoid that.
