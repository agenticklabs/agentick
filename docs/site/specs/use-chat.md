# Spec: `useChat` and the client React surface

Status: proposal, 2026-09-28, `feat/v2` @ `db029c01c`. Covers DX-LEDGER F-03, F-06, B-05, B-06, A-14, D-10, N-25 and client ledger L1, L2, L3, L4, L5, L8, L9, L10, L14, L15, L16, L18. The server route (`/api/agentick`) is specced separately and assumed to exist.

Method: read the code, write the page as a user reads it, then derive the design from the page. Every "today" claim cites a file. "Unknown" means not verified.

---

## 0. Findings from the code that shape this spec

These change parts of the brief. Each is a fact from source, not a preference.

| #   | Fact                                                                                                                                                                                                                                                                                     | Evidence                                                                                                                                       | Consequence                                                                                                                                                                                                                |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | A run-scoped abort already exists on the wire. `session/send` registers `ctx.wire.registerCancel(() => handle.abort(...))`; a client `request(method, params, signal)` whose signal fires sends `notifications/cancelled`, which aborts exactly the execution handle that send received. | `gateway/src/wire/session-extension.ts:150-152`; `client-core/src/client.ts:782-818`; `transport-websocket/src/__tests__/cancellation.spec.ts` | B-06 needs no client-minted execution id. `run.abort()` becomes "cancel my request". See §5.2 and Q2.                                                                                                                      |
| C2  | Execution events never reach the bus. They travel only on the `_meta.progressToken` stream of the `session/send` RPC that started the turn.                                                                                                                                              | `gateway/src/wire/session-extension.ts:172-190`; `rg "session:execution:event"` has one producer                                               | A second tab, or the same tab after a reconnect, cannot see tokens of a running turn. It sees committed entries, one per tick.                                                                                             |
| C3  | On a wire drop, the in-flight `session/send` rejects and its progress stream ends with the failure. "No verb re-attaches to it."                                                                                                                                                         | `transport/src/client/base-transport.ts:764-784`                                                                                               | Reconnect mid-stream resumes at tick granularity, not token granularity (§4.6). Token resume needs a new verb (Q6).                                                                                                        |
| C4  | `SubscribeParams.fromCursor` is accepted and ignored by the server; a resubscribe after reconnect opens at the head.                                                                                                                                                                     | `gateway/src/wire/subscriptions-extension.ts:431-452` (`TODO(wire-resume)`)                                                                    | The timeline handle must re-read history after every reconnect to fill the gap (§4.3).                                                                                                                                     |
| C5  | The server never honours a client-supplied message `id`; it always mints `m_<ulid>`. It does carry `SendMessageInput.metadata` onto the entry verbatim.                                                                                                                                  | `session/src/harness.ts:4417` (id), `:4368` (`{ ...m.metadata, executionId }`)                                                                 | Optimistic reconciliation keys on `metadata.clientId`, as the ledger says.                                                                                                                                                 |
| C6  | Committed assistant and tool entries carry `metadata.executionId` and `metadata.tickIndex`; every `StreamEvent` except `progress` carries `executionId`, `tick` and a per-session monotonic `sequence`.                                                                                  | `session/src/harness.ts:4207,4302-4306`; `spec/src/data/streaming.ts:247-263`                                                                  | The overlay key is `(executionId, tick)`, and it matches the commit key `(metadata.executionId, metadata.tickIndex)`. Pinned by a test (T-S3), because I verified the fields, not that both counters are the same counter. |
| C7  | A steer send returns the in-flight handle. The gateway then drains `handle.events()` of the joined execution onto the new token.                                                                                                                                                         | `session/src/harness.ts:3343-3380`; gateway handler above                                                                                      | Two runs can stream the same execution. The store dedups by `(executionId, sequence)`. Whether the joined stream replays from its start is unknown; dedup makes it irrelevant.                                             |
| C8  | Undrained steers are re-dispatched as a fresh send on a successful end and dropped on abort or error. The client is told neither.                                                                                                                                                        | `session/src/harness.ts:3849-3852,3990-3994`                                                                                                   | An optimistic message can end `dropped`. That state is revocable: a later commit with the same `clientId` wins (§4.4).                                                                                                     |
| C9  | `session/send` creates the session when it does not exist ("sends never 404"), given `appId`. The client session handle never sends `appId`.                                                                                                                                             | `gateway/src/wire/session-extension.ts:95-116`; `client-core/src/handles.ts:498-516`                                                           | `useSession` needs no create round-trip if the handle carries `appId` (§5.4).                                                                                                                                              |
| C10 | `client-core` declares no session slots; `timeline`, `elicitations` and `clientToolCalls` come from harness `/client` packages. `@agentick/client` is the bundle that imports all of them.                                                                                               | `spec/src/client/handles.ts` (`SessionHandleExtensions` doc); `client/src/index.ts:34-47`                                                      | The chat store cannot live in `client-core` without a leafward edge. It lives in `@agentick/client` (Q1).                                                                                                                  |

---

## 1. Usage: the docs page as it will read

> ### Chat
>
> `useChat` renders a session for a person: messages, streaming text, tool calls, approvals, stop, errors. It is a UI hook for the browser. The transport comes from `<AgentickProvider>`.
>
> Agent components (server) decide what the model sees. UI hooks (browser) render the same session. They are two separate React trees that talk over one wire.

### 1.1 The provider

```tsx
// app/providers.tsx
"use client";
import { AgentickProvider } from "@agentick/client-react";
import { http } from "@agentick/transport-http/client";

export function Providers({ children }: { children: React.ReactNode }) {
  return <AgentickProvider transport={http({ url: "/api/agentick" })}>{children}</AgentickProvider>;
}
```

`transport` is read once, on first render, like a `useState` initial value. The provider creates one client, connects it, and closes it when it unmounts.

### 1.2 A chat, complete (30 lines)

```tsx
// app/chat/page.tsx
"use client";
import { useState } from "react";
import { useChat } from "@agentick/client-react";

export default function ChatPage() {
  const { messages, status, error, send, stop } = useChat({ app: "travel" });
  const [draft, setDraft] = useState("");
  const running = status === "submitted" || status === "streaming";

  return (
    <main>
      {messages.map((m) => (
        <p key={m.key} data-pending={m.status === "pending"}>
          <b>{m.role}:</b> {m.text}
        </p>
      ))}
      {error && <p role="alert">{error.message}</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          send(draft);
          setDraft("");
        }}
      >
        <input value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button type="submit">Send</button>
        {running && (
          <button type="button" onClick={stop}>
            Stop
          </button>
        )}
      </form>
    </main>
  );
}
```

What you get without writing it:

- **History on mount.** The last 50 entries load before the first render that shows messages; `loadOlder()` pages further back.
- **One list.** Streaming text is part of `messages`. When the turn commits, the streamed message is replaced in place, under the same `key`. It does not render twice and does not blink.
- **Your message shows immediately.** It carries `status: "pending"` until the server's copy arrives, then becomes `"committed"` under the same `key`.
- **Sending while the agent is working steers it.** The message joins the running turn at the next step boundary. Pass `onBusy: "queue"` to run it as the next turn instead.
- **Stop stops this conversation's turn.** Not the whole session tree, and never a turn that started after you pressed it.
- **Reloads and reconnects.** Status comes from the server, so a reload mid-turn shows `streaming`. Committed steps resume after a reconnect (see "Limits").

Session identity: without `sessionId`, the hook mints one, and the first `send` creates the session. Put `chat.sessionId` in the URL to resume it on reload:

```tsx
const chat = useChat({ app: "travel", sessionId: params.id }); // resumes, or creates on first send
```

### 1.3 Tool calls, approvals and browser tools

```tsx
"use client";
import { useChat, type ChatPart } from "@agentick/client-react";
import { createTool } from "@agentick/tool-executor/client";
import { z } from "zod";

const openTab = createTool({
  name: "open_tab",
  description: "Open a URL in a new tab",
  inputSchema: z.object({ url: z.string().url() }),
  handler: ({ url }) => {
    window.open(url, "_blank");
    return [{ type: "text", text: `opened ${url}` }];
  },
});

export function Chat() {
  const { messages, send } = useChat({ app: "travel", tools: [openTab] });
  return messages.map((m) => (
    <article key={m.key}>
      {m.parts.map((part, i) => (
        <Part key={i} part={part} />
      ))}
    </article>
  ));
}

function Part({ part }: { part: ChatPart }) {
  switch (part.type) {
    case "text":
      return <p>{part.text}</p>;
    case "reasoning":
      return (
        <details>
          <summary>Thinking</summary>
          {part.text}
        </details>
      );
    case "tool-call":
      return (
        <div>
          <code>{part.name}</code> {part.state}
          {part.approval && (
            <>
              <p>{part.approval.message}</p>
              <button onClick={() => part.approval!.approve()}>Allow</button>
              <button onClick={() => part.approval!.deny()}>Deny</button>
            </>
          )}
          {part.result && <pre>{part.result.text}</pre>}
        </div>
      );
    default:
      return null;
  }
}
```

- The model runs on the server; `open_tab` runs in this tab. The hook registers it when the component mounts and removes it on unmount.
- A tool that requires confirmation shows up as `part.approval` on its own tool-call part. There is no separate dialog to correlate. Every pending ask, including ones that are not tool confirmations, is also on `chat.asks`.
- `confirm: (req) => req.toolName !== "delete_repo"` answers confirmations by policy instead of rendering them.

### 1.4 Without React

`useChat` is a React wrapper over `createChat` from `@agentick/client`. Any UI framework binds it with its own reactivity primitive. Vue, in 20 lines:

```ts
// useChat.ts (Vue 3)
import { shallowRef, onScopeDispose, type ShallowRef } from "vue";
import { createClient, createChat, type ChatState, type ChatOptions } from "@agentick/client";
import { http } from "@agentick/transport-http/client";

const client = createClient({ transport: http({ url: "/api/agentick" }) }).then(async (c) => {
  await c.connect();
  return c;
});

export function useChat(opts: { app: string; sessionId?: string } & ChatOptions) {
  const chat = createChat(client, opts);
  const state: ShallowRef<ChatState> = shallowRef(chat.snapshot());
  const off = chat.subscribe(() => (state.value = chat.snapshot()));
  onScopeDispose(() => {
    off();
    chat.release();
  });
  return { state, send: chat.send, stop: chat.stop, loadOlder: chat.loadOlder };
}
```

Svelte 5 is `createSubscriber(chat.subscribe)` plus a getter over `chat.snapshot()`; Solid is `from((set) => chat.subscribe(() => set(chat.snapshot())))`. None of them reimplement streaming, dedup, optimistic sends or hydration: that is the proof that the capability sits below React.

### 1.5 Limits (stated on the page)

- **Token streaming belongs to the tab that sent.** Other tabs, and this tab after a reconnect, see each step when it commits rather than token by token (C2, C3).
- **History needs the `timeline:history` grant.** With the server's default authorizer, history is denied and the chat starts empty but otherwise works (ledger L6 / F-05, owned by the route spec).
- **Browser only.** React Native is planned; it needs a WebSocket smoke test first.

---

## 2. Comparison with the AI SDK's `useChat`

Baseline: AI SDK 5 `@ai-sdk/react` (high confidence on the v5 shape). AI SDK 6 tool-approval details are moderate confidence. The research doc's comparison used the v4 shape (`input`, `handleSubmit`); v5 dropped managed input, and so does this spec.

| AI SDK 5                                                                      | agentick                                                                            | Verdict                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `useChat({ id })`                                                             | `useChat({ app, sessionId })`                                                       | Equivalent. `app` is required because one gateway hosts many apps.                                                                                                                                       |
| `transport: new DefaultChatTransport({ api })`                                | `<AgentickProvider transport={http({ url })}>`                                      | Different on purpose: one client and one connection per provider, shared by every hook, rather than a transport per chat.                                                                                |
| `messages: UIMessage[]` with `parts`                                          | `messages: ChatMessage[]` with `parts`                                              | Equivalent shape. Ours adds `key`, `status` (`pending`/`streaming`/`committed`/`dropped`) and `executionId`.                                                                                             |
| `messages` passed in for initial state; persistence is yours                  | History hydrates from the server's durable timeline                                 | Stronger. There is no client-side persistence to write.                                                                                                                                                  |
| `sendMessage({ text })`                                                       | `send("text")` or `send({ content, metadata, onBusy })`                             | Equivalent. Ours returns a `ChatTurn` with its own `stop()`.                                                                                                                                             |
| `status: "submitted" \| "streaming" \| "ready" \| "error"`                    | the same four, plus `"connecting"` and `"awaiting-input"`                           | Superset. The status is the server's, so a reload or a second tab reads it correctly; the AI SDK's is local to the tab that sent.                                                                        |
| `stop()`                                                                      | `stop()`                                                                            | Stronger. Ours aborts the execution on the server, scoped by execution id. The AI SDK's `stop()` aborts the HTTP stream; whether the server run stops depends on how the route handles the abort signal. |
| `error`, `clearError()`                                                       | `error`, `clearError()`                                                             | Equivalent. Ours is typed (`kind: "turn" \| "transport" \| "history" \| "send"`); turn failures carry the server's cause from the boundary entry.                                                        |
| `regenerate()`                                                                | `retry()` (Q5)                                                                      | Pending a test that a message-less send re-runs the turn.                                                                                                                                                |
| `onToolCall` + `addToolResult`                                                | `tools: [createTool(...)]`, plus `part.respond(result)` for a human-supplied result | Stronger. Browser tools are declared to the server and validated against their schema; the model sees them as ordinary tools.                                                                            |
| Tool approval (AI SDK 6: `needsApproval`, `addToolApprovalResponse`)          | `part.approval.approve()` / `deny()`, `confirm` policy, `chat.asks`                 | Stronger. Asks are server-owned and survive a reload: a pending approval is still pending in a fresh tab. Approval is an interceptable server command (blueprint 114), not a UI convention.              |
| `resume: true` / `resumeStream()` (needs a server stream store such as Redis) | Status and committed steps survive reconnect; tokens do not                         | Weaker at token level (C3). Q6 proposes the verb that closes it.                                                                                                                                         |
| `experimental_throttle`                                                       | `throttleMs`                                                                        | Equivalent.                                                                                                                                                                                              |
| `setMessages`                                                                 | none                                                                                | Intentional. The timeline is server truth. Local edits would diverge from what the model sees; edit through `fork`/`branch` instead.                                                                     |
| `onFinish`, `onError`, `onData`                                               | `chat.onTurnEnd`, `error`, custom channels (`useValue(session.channelView(...))`)   | Equivalent via different doors.                                                                                                                                                                          |
| data parts (`data-*`)                                                         | custom channels, and `custom` parts from adapter-extracted blocks                   | Different. Streaming app state is a channel, not a message part.                                                                                                                                         |
| none                                                                          | `awaiting-input` status, `chat.asks`, background `session.tasks`                    | Stronger. There is no AI SDK equivalent for server-held human-in-the-loop state.                                                                                                                         |

---

## 3. Layering

```
@agentick/spec              ClientSendInput (narrowed), Snapshottable, SessionAbortParams.executionId
@agentick/transport         SubscriptionStream.opened
@agentick/client-core       send/abort fixes, appId on session handles, retain/release, useValue contract
@agentick/timeline/client   self-hydrating, key-deduplicated window
@agentick/client            createChat: the chat state model  ← all capability lives here
@agentick/client-react      AgentickProvider, useClient, useSession, useChat, useValue  ← wrappers only
```

The review test from D-16 applies: a Vue or Solid binding must need nothing from `client-react`. §1.4 is that binding.

---

## 4. The chat store (`@agentick/client`, `src/chat/`)

### 4.1 Types

```ts
export interface ChatOptions {
  /** History entries loaded on first subscribe. Default 50. `0` skips hydration. */
  readonly initial?: number;
  /** Default busy-send behaviour for `send`. Default `"steer"` (the server default). */
  readonly onBusy?: OnBusy;
  /** Coalesce notifications for this long. Default 0: one notify per microtask. */
  readonly throttleMs?: number;
}

export interface Chat extends ClientHandle, Snapshottable<ChatState> {
  readonly sessionId: string;
  send(input: string | ChatSendInput): ChatTurn;
  /** Cancel every turn this chat started, then abort the session's current execution if it is running. */
  stop(): Promise<void>;
  /** Run the turn again without a new user message. Pending Q5. */
  retry(): ChatTurn;
  loadOlder(limit?: number): Promise<void>;
  clearError(): void;
  /** Register browser tools for this session; returns their unregister. Composes across callers. */
  useTools(tools: readonly Tool[]): Unsubscribe;
  /** Answer tool confirmations by policy; returns its removal. */
  confirm(policy: ConfirmPolicy): Unsubscribe;
  /** Fires once per turn end this chat observed, with the boundary outcome. */
  onTurnEnd(listener: (end: ChatTurnEnd) => void): Unsubscribe;
  /** Drop this caller's reference; the store stops when the last one is released. */
  release(): void;
}

export type ChatSendInput = Pick<
  ClientSendInput,
  "props" | "metadata" | "maxTicks" | "onBusy" | "signal"
> & {
  readonly content: string | readonly ContentBlock[];
};

export interface ChatTurn {
  readonly clientId: string;
  /** Known from the first stream event; `undefined` before it. */
  readonly executionId: string | undefined;
  readonly result: Promise<SendResult>;
  /** Cancels this turn's request, which aborts the execution it started or joined. */
  stop(): Promise<void>;
}

export interface ChatState {
  readonly sessionId: string;
  readonly messages: readonly ChatMessage[];
  /** The in-flight assistant message: the same object as the last streaming entry of `messages`. */
  readonly streaming: ChatMessage | undefined;
  readonly status: ChatStatus;
  readonly error: ChatError | undefined;
  /** Every pending ask on the session, tool confirmations included. */
  readonly asks: readonly ClientElicitationHandle[];
  readonly history: { readonly loading: boolean; readonly done: boolean };
}

export type ChatStatus =
  | "connecting"
  | "ready"
  | "submitted"
  | "streaming"
  | "awaiting-input"
  | "error";

export interface ChatMessage {
  /** Render key, stable across optimistic → committed and overlay → committed. */
  readonly key: string;
  /** Server message id; `undefined` until committed. */
  readonly id: string | undefined;
  readonly role: "user" | "assistant" | "system" | "event" | (string & {});
  readonly status: "pending" | "streaming" | "committed" | "dropped";
  /** Concatenated text parts: `extractText` over the content. */
  readonly text: string;
  readonly parts: readonly ChatPart[];
  readonly executionId: string | undefined;
  readonly clientId: string | undefined;
  /** The committed timeline entry, for anything the parts do not surface. */
  readonly entry: MessageTimelineEntry | undefined;
}

export type ChatPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly text: string }
  | ToolCallPart
  | {
      readonly type: "custom";
      readonly tag: string;
      readonly content: string;
      readonly attrs: Readonly<Record<string, string>>;
    }
  | { readonly type: "block"; readonly block: ContentBlock }; // image, document, audio, video, code, json

export interface ToolCallPart {
  readonly type: "tool-call";
  readonly callId: string;
  readonly name: string;
  /** Partial JSON text while streaming, parsed input once complete. */
  readonly input: Readonly<Record<string, unknown>> | string;
  readonly state:
    | "input-streaming"
    | "awaiting-approval"
    | "running"
    | "succeeded"
    | "failed"
    | "denied"
    | "aborted";
  readonly presentation: ToolPresentation | undefined; // from tool-dispatch-end
  readonly result:
    | {
        readonly content: readonly ContentBlock[];
        readonly text: string;
        readonly isError: boolean;
      }
    | undefined;
  readonly approval: ToolApproval | undefined;
  /** Present while a browser-relayed call with no registered handler is pending. */
  readonly respond: ((result: ToolResultInput) => Promise<void>) | undefined;
}

export interface ToolApproval {
  readonly message: string | undefined;
  readonly arguments: unknown;
  readonly preview: unknown;
  approve(): Promise<void>;
  deny(reason?: string): Promise<void>;
}

export interface ChatError {
  readonly kind: "turn" | "transport" | "history" | "send";
  readonly message: string;
  readonly executionId?: string;
  readonly cause: unknown;
}

export function createChat(
  source: SessionHandle | Client | PromiseLike<SessionHandle | Client>,
  options?: ChatOptions & { readonly app?: string; readonly sessionId?: string },
): Chat;

export function toChatMessages(
  entries: readonly TimelineEntry[],
  overlay?: ChatOverlay,
): readonly ChatMessage[];
```

`createChat` takes a session handle, or a client plus `app`/`sessionId`, synchronously or as a promise, so a binding never awaits before rendering: the store reports `connecting` until the source resolves. One store per session handle (a `WeakMap` keyed by handle, reference-counted by `release()`), so two components on one session share the overlay; options apply from the first creation, and `useTools`/`confirm` compose across callers.

### 4.2 State and the fold

The store holds four things. Everything in `ChatState` is derived from them.

1. **Committed region**: `session.timeline.list()`, which after §5.5 is hydrated and has at most one entry per key.
2. **Overlay**: `Map<"<executionId>#<tick>", OverlayMessage>`, built from `StreamEvent`s of the runs this store started.
3. **Pending region**: optimistic user messages, `Map<clientId, PendingMessage>`, plus a local insertion counter.
4. **Session facts**: `session.status` (frame + `executionId`), `session.elicitations.list()`, `session.clientToolCalls.list()`.

Folding `StreamEvent`s into the overlay:

| Event                                                         | Effect                                                                                       |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `message-start`                                               | create overlay `(executionId, tick)` if absent and not tombstoned                            |
| `content-start` / `content-delta` / `content-end` / `content` | text part per `blockIndex`                                                                   |
| `reasoning-*`                                                 | reasoning part per `blockIndex`                                                              |
| `tool-call-start` / `tool-call-delta` / `tool-call`           | tool-call part by `callId`, `state: "input-streaming"` then parsed input                     |
| `tool-confirmation-required`                                  | tool-call part `awaiting-approval` (the ask itself comes from `session.elicitations`)        |
| `tool-dispatch-start` / `tool-dispatch-end`                   | `running`, then `succeeded`/`failed`/`denied` (from `vetoed`)/`aborted`, plus `presentation` |
| `custom-block-*`                                              | custom part                                                                                  |
| `execution-end`                                               | if `error`, set `error: { kind: "turn" }`                                                    |
| `progress`                                                    | ignored by the chat; exposed through `session.onProgress`                                    |
| any other                                                     | ignored                                                                                      |

Messages are ordered as: committed region in timeline order, then the overlay and the pending region interleaved by local insertion counter. A fresh send yields pending user (n), then overlay (n+1). A steer mid-stream yields overlay (n), then pending user (n+1).

`toChatMessages` is the pure selector. It hides `role: "tool"` entries and folds each `tool_result` into the tool-call part with the same `toolUseId`; hides `boundary` entries and `visibility: "log"`; and keys messages deterministically:

- assistant entry with `metadata.executionId` and `metadata.tickIndex` → `"<executionId>#<tickIndex>"`
- entry with `metadata.clientId` → `clientId`
- otherwise → `message.id`

The same entry gets the same key whether it arrived from history, from the live tail or from an overlay handoff.

### 4.3 Invariants (each has a test in §7)

- **I1, no duplicate:** for any key, `messages` contains at most one message.
- **I2, no flicker:** when the commit for `(e, t)` arrives, the overlay message at that key is replaced by the committed message at the same index in one notification. No intermediate snapshot has zero copies or two.
- **I3, tombstone:** once `(e, t)` has committed, later stream events for `(e, t)` are dropped. The two channels (progress token, timeline subscription) have no ordering relation, so a late `content-delta` can arrive after the commit.
- **I4, sequence dedup:** a `StreamEvent` whose `sequence` is at or below the highest seen for its `executionId` is dropped. This covers two runs streaming one execution (C7).
- **I5, optimistic reconcile:** a committed user entry whose `metadata.clientId` matches a pending message replaces it at the pending message's key.
- **I6, revocable drop:** a pending message is marked `dropped` when its turn ends with an outcome other than `succeeded`, or when status returns to `idle` with no commit for its `clientId`. A later commit for that `clientId` still wins (C8).
- **I7, snapshot stability:** `snapshot()` returns the same object until a notification; unchanged messages keep their object identity across snapshots, so memoized rows do not re-render.
- **I8, lazy lifecycle:** construction opens nothing. The first `subscribe` starts hydration and subscriptions; the last unsubscribe schedules teardown on a macrotask and cancels it on re-subscribe. This makes React StrictMode's mount → unmount → mount cycle cost one subscription.

### 4.4 `send`

1. Mint `clientId = "c_" + ulid`. Insert the pending message (role `user`, status `pending`, key `clientId`).
2. `session.send({ messages: [{ role: "user", content, metadata: { ...metadata, clientId } }], onBusy: input.onBusy ?? options.onBusy, signal })`. The store owns `events()` of the returned handle. That is why `send` returns `ChatTurn`, not the execution handle: the handle's stream is single-consumer.
3. Status becomes `submitted` until the first event, then follows §4.5.
4. Drain events into the overlay (I3, I4).
5. Settle:
   - resolved → nothing further (commits come from the timeline);
   - rejected with transport `kind: "cancelled"` → a stop, not an error;
   - rejected with `connection`/`closed` → the run is detached; the overlay freezes; §4.6 applies;
   - any other rejection → `error: { kind: "send" }`, and the pending message becomes `dropped`.

### 4.5 Status mapping

| Condition, first match wins                                                                        | `status`         |
| -------------------------------------------------------------------------------------------------- | ---------------- |
| source not yet resolved, or client not `open`                                                      | `connecting`     |
| `error` set, and no send since                                                                     | `error`          |
| `session.status` is `input_required`                                                               | `awaiting-input` |
| a send from this store has had no event yet                                                        | `submitted`      |
| `session.status` is `running`, or an overlay is open                                               | `streaming`      |
| otherwise (`idle`, `undefined` for a not-yet-created session, `completed`, `hibernated`, `paused`) | `ready`          |

`failed` and `closed` session statuses set `error` (`kind: "turn"`), with the cause from the boundary entry's `StopCause` when present.

### 4.6 `stop`, reconnect and other tabs

`stop()`:

1. `turn.stop()` for every unsettled turn this store started (request cancellation, C1).
2. If `session.status` reports `running` with `executionId = e`, and no local turn covered `e`: `session.abort("stopped", { executionId: e })`. The server no-ops if the current execution is no longer `e`.

Reconnect mid-stream:

1. The transport rejects the run's RPC with `connection`; the store marks the run detached and keeps the partial overlay visible, frozen.
2. The status channel resubscribes and its snapshot frame reports `running` and `e`, so `status` stays `streaming`.
3. The timeline handle re-reads history (§5.5) and delivers the commits missed during the gap. Each commit replaces its overlay (I2). Ticks after the drop arrive as whole committed messages.
4. When the status goes `idle`, overlays for `e` that never committed are removed: that tick produced no assistant entry.

A tab that did not send sees steps as they commit, with `status` from the server. Its `stop()` uses path 2.

### 4.7 Asks, approvals, browser tools

- `asks` = `session.elicitations.list()`, unchanged.
- For each ask where `toolConfirmation(ask)` is defined and its `toolUseId` matches a tool-call part, the part gets `approval`: `approve()` → `ask.accept({ approved: true })`; `deny(reason)` → `ask.decline(reason)`.
- `confirm(policy)` delegates to `session.clientToolCalls.confirm(policy)`.
- `useTools(tools)` adds to a per-store union and calls `session.clientToolCalls.use(union)` on each change. Unknown: whether `use` replaces or composes across calls. `set` is documented as a whole-slice replace (`tool-executor/src/client/client-tool-calls.ts:168`), so the store holds the union either way.
- A pending `ClientToolCallHandle` whose `toolCallId` matches a part, with no registered handler, sets `part.respond`. That is the AI SDK `addToolResult` case.

---

## 5. Framework fixes `useChat` depends on

### 5.1 B-05 / L3: `ClientSendInput` carries only what the wire carries

```ts
// spec/src/client/handles.ts
export interface ClientSendInput<P = unknown> extends Pick<
  SendInput<P>,
  | "messages"
  | "props"
  | "metadata"
  | "maxTicks"
  | "stream"
  | "target"
  | "onBusy"
  | "telemetry"
  | "responseFormat"
> {
  /** Cancels this send's request; the server aborts the execution the send started or joined. */
  readonly signal?: AbortSignal;
  readonly fanIn?: boolean;
}
```

- `output`, `timeoutMs`, `tools`, `allowedTools`, `toolConcurrency`, `internal`, `modelExecutor` become compile errors on the client. `identity`, `connectionId` and `clientId` are server-stamped and were never meaningful from a client.
- `signal` is passed as the third argument of `client.request("session/send", …, signal)`, combined with the handle's own controller (§5.2). On a steer send, the signal aborts the joined execution: that is what the server's cancel seam does (C7), and the doc says so.
- L21: `ClientProtocol.send(sessionId, input)` is typed `ClientSendInput`.
- `timeoutMs` is the one dropped field with a client analogue: `AbortSignal.timeout(ms)` as `signal`. The docs show it.

### 5.2 B-06 / L4 / L5: run-scoped abort, and an execution id that does not depend on a consumer

- `run.abort()` fires an internal `AbortController` passed to the `session/send` request. The transport emits `notifications/cancelled`, and the gateway aborts exactly this send's handle (C1). `session/abort` is no longer called from the run handle. `run.result` rejects with the transport's `cancelled` error. That is standard request-cancellation semantics, and the chat store treats it as a stop.
- `executionId` without a consumer: the handle starts draining its progress stream into a buffer at `send()`. `events()` reads the buffer. `executionId` is learned from the first event (`execution-start` is emitted before the first tick), whether or not anyone iterates. That deletes `TODO(execution-id-at-send)` without changing who mints ids. The buffer is bounded by the turn ("iterate bounded"), and closes with the stream.
- `SessionAbortParams.executionId?` and `SessionAbortOptions.executionId?` add compare-and-abort: abort only if the session's current execution is `executionId`, and otherwise no-op. This is for a caller holding no request: after a reconnect, or in another tab.

Pushback on the brief: a client-minted execution id is not needed for "stop aborts this run", and it moves id authority to the client. The non-`fanIn` progress-signal filter matches on `scope.executionId` gateway-wide (`session-extension.ts:226-230`), so a client that can choose an execution id can choose a victim's. Q2 records the decision.

### 5.3 A-14 / L8: one store contract

```ts
// client-core/src/handle-contract.ts
/** The handle exposes one current value. `subscribe` fires with no arguments; read with `snapshot()`. */
export interface Snapshottable<T> {
  snapshot(): T;
}
```

- `ChannelView.get()` is renamed `snapshot()`. `get` then means only "look up by id" (`Enumerable.get`).
- `ChannelView.subscribe(listener: (state: T) => void)` already accepts a zero-argument callback, so `ChannelView` satisfies `ClientHandle & Snapshottable<T>` with no other change.
- `useValue(source: ClientHandle & Snapshottable<T>): T` works over `session.status`, any `channelView`, and `Chat`.
- Blast radius: `ChannelView` appears in 14 files. The call sites of `.get()` on views number an estimated 60 across `client-core`, `timeline`, `knobs`, `tasks` and tests. The rename is mechanical, and a workspace typecheck proves it.

### 5.4 L9 / L18 / C9: session handles for UI lifetimes

- `client.app(appId).session(id)` records `appId` on the handle, and `send` includes it in `SessionSendParams.appId`, so the first send creates the session. `client.session(id)` without an app stays as it is (it addresses an existing session).
- `session.retain(): () => void` counts references, and the release at zero closes the handle's subscriptions without `session/close`. `session.close()` keeps its meaning (end the conversation). `useChat` and `createChat` use `retain`, never `close`. Without this, switching threads in an SPA leaks every visited session's subscriptions for the client's lifetime.

### 5.5 F-06 / L2: the timeline handle hydrates itself

Contract, on `session.timeline`:

- **First subscribe:** open the live subscription → `await stream.opened` (§5.6) → `history({ limit: initial })` → merge the page under the live tail. Opening the live stream first and reading second leaves no gap. The overlap, meaning entries both in the page and on the tail, is absorbed by key dedup.
- **Key dedup everywhere:** the window holds at most one entry per key. For messages the key is `message.id`; for boundaries it is `boundary:<executionId>`. `prepend`, `append`, the live fold and hydration all go through one `merge(entries, at: "head" | "tail")`. A key already present is replaced in place. It is not reordered.
- **Reconnect:** on every client transition to `open` after `reconnecting`, read `history({ limit })` backwards from the tail until a page contains a key already in the window, then merge. The gap is bounded by entries committed while offline. `fromCursor` resume is unimplemented server-side (C4), so this is the gap filler.
- **Not-yet-created session:** `SessionNotFound` from `history` is treated as an empty page. The live subscription on a speculative id is admitted by the server (`subscriptions-extension.ts:365-372`). Unknown: whether it delivers the first append of the session that the send then creates. Test T-T4 decides it; if it fails, the handle re-subscribes when the first `send` resolves.
- **State:** `timeline.hydration: { status: "idle" | "loading" | "live" | "failed"; error?: unknown }`. A denied history read (L6) sets `failed`, and the live tail still runs.
- **Options:** `TimelineViewOptions.initial` is replaced by `hydrate?: number | false` (default 50). The `seed` verb stays, for server-rendered history.
- The module doc's "NO framework-level dedup … reconciling the duplicate is the APP's job" is deleted. Optimistic messages move to the chat store; `timeline.append` stays as a raw splice for manual inserts.

### 5.6 `SubscriptionStream.opened`

`opened: Promise<void>` resolves when the server acknowledges `sub/subscribe` (the server opens the bus iterator before it responds: `subscriptions-extension.ts:464`), and rejects on the existing failure path. It is roughly 10 lines in `BaseClientTransport.dispatchSubscribeFrame`, which already has the success/failure split.

### 5.7 L10: re-exports and the selector

- `@agentick/client-core` re-exports the types `SessionHandle`, `TimelineEntry`, `MessageTimelineEntry`, `StreamEvent`, `ContentBlock`, `SendResult` and `OnBusy`, and the value `extractText`, from `@agentick/spec`. `@agentick/client` gets them through its `export *`.
- `toChatMessages` (§4.2) is exported from `@agentick/client` for Posture B adopters, whose own message model is the truth.

### 5.8 L14: sending during a running turn

- **Default `steer`**, matching the server. The pending message renders after the streaming message; when the step boundary drains it, the committed user entry lands and the next step's overlay follows it.
- `onBusy: "queue"` per send or per chat: the pending message waits, and its turn starts when the current one ends.
- The UI is never forced to disable input. `status` tells it whether a turn is running, if it wants to.
- `dropped` (I6) is how a steer voided by `stop()` shows up.

### 5.9 Test double: mid-stream hold in the fake executor

`MockScriptedRun.holdBeforeDelta?: { readonly index: number; readonly until: Promise<void> }`. The existing `holdUntil` applies only to the non-streaming path (`fake-language-model-executor.ts:638`); the reconnect and stop tests need a turn paused between deltas.

---

## 6. React surface (`@agentick/client-react`)

```ts
export interface AgentickProviderProps {
  /** Read once, on first render. */
  readonly transport: ClientTransport;
  /** Everything `createClient` takes except the transport (extensions, telemetry). */
  readonly options?: Omit<CreateClientOptions, "transport">;
  readonly children?: ReactNode;
}
export function AgentickProvider(props: AgentickProviderProps): ReactElement;

/** The provider's client, or `undefined` until `createClient` resolves. */
export function useClient(): Client | undefined;

/** The connection state, for a banner. */
export function useConnection(): ClientState;

export interface UseSessionOptions {
  readonly app: string;
  /** Resume this id; omitted → a fresh id minted once per component instance. */
  readonly sessionId?: string;
}
/** A retained session handle, or `undefined` until the client exists. No RPC: the first send creates. */
export function useSession(options: UseSessionOptions): SessionHandle | undefined;

export interface UseChatOptions extends ChatOptions {
  readonly app?: string;
  readonly sessionId?: string;
  /** Use an existing handle instead of `app`/`sessionId`. */
  readonly session?: SessionHandle;
  /** Browser tools registered while mounted. Compared by identity: hoist them. */
  readonly tools?: readonly Tool[];
  readonly confirm?: ConfirmPolicy;
}
export interface UseChatResult extends ChatState {
  send: Chat["send"];
  stop: Chat["stop"];
  retry: Chat["retry"];
  loadOlder: Chat["loadOlder"];
  clearError: Chat["clearError"];
  readonly session: SessionHandle | undefined;
}
export function useChat(options: UseChatOptions): UseChatResult;

export function useValue<T>(source: ClientHandle & Snapshottable<T>): T;
// useHandle and useView stay as they are.
```

Implementation notes (these define behaviour, so they are part of the spec):

- **Provider.** `useState(() => ({ transport: props.transport, client: createClient(...) }))` creates one client per provider. Connect in `useEffect`. Cleanup schedules `client.close()` on `setTimeout(0)`, and a re-run of the effect cancels it. StrictMode's dev double effect therefore neither closes nor reconnects. The initializer's second dev invocation creates a client that never connects and holds no socket (`createClient` does not auto-connect: `client-core/src/client.ts:180-192`). Unknown: whether `createClient`'s async setup allocates anything that needs closing; test T-R1 checks it.
- **`useChat`** = `useMemo(() => createChat(clientPromise, { app, sessionId, ...options }), [clientPromise, app, sessionId])` + `useSyncExternalStore(chat.subscribe, chat.snapshot, chat.snapshot)` + `useEffect(() => () => chat.release(), [chat])` + an effect for `tools` and one for `confirm`. About 40 lines.
- **`useValue`** = `useSyncExternalStore(source.subscribe, source.snapshot, source.snapshot)`.
- **SSR.** A `"use client"` component renders on the server with no provider client; `getServerSnapshot` returns the `connecting` snapshot with empty messages. Seeding from a server read is the `seed` verb, out of scope here.
- **Naming (N-25).** The package README and the docs say "UI hooks". `@agentick/timeline/react`'s `useTimeline` is an agent-component hook; the Chat page warns about it, pending L13.

---

## 7. Changes by package

LOC is source, excluding tests and docs. Estimates, moderate confidence.

| Package                                              | File                                                                                                                  | Change                                                                                             | LOC       |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------- |
| spec                                                 | `src/client/handles.ts`                                                                                               | narrow `ClientSendInput`; `signal`; `retain()`; `abort` options gain `executionId`                 | +25 / −10 |
| spec                                                 | `src/client/channel.ts`                                                                                               | `get` → `snapshot`                                                                                 | ±4        |
| spec                                                 | `src/client/client-protocol.ts`                                                                                       | `send` takes `ClientSendInput` (L21)                                                               | ±2        |
| spec                                                 | `src/client/transport.ts`                                                                                             | `SubscriptionStream.opened`                                                                        | +6        |
| spec                                                 | `src/wire/params.ts`                                                                                                  | `SessionAbortParams.executionId?`                                                                  | +6        |
| spec                                                 | `src/protocol/session-harness.ts`                                                                                     | `SessionAbortOptions.executionId?`                                                                 | +6        |
| session                                              | `src/harness.ts`                                                                                                      | compare-and-abort in `abort`                                                                       | +10       |
| gateway                                              | `src/wire/session-extension.ts`                                                                                       | thread `executionId` into `session/abort`                                                          | +3        |
| transport                                            | `src/client/base-transport.ts`                                                                                        | resolve/reject `opened`                                                                            | +12       |
| client-core                                          | `src/handles.ts`                                                                                                      | request-signal abort; eager event buffer; `appId` on app-scoped session handles; `retain` refcount | +70 / −25 |
| client-core                                          | `src/handle-contract.ts`                                                                                              | `Snapshottable` + `isSnapshottable`                                                                | +12       |
| client-core                                          | `channel-view.ts`, `live-store.ts`, `session-status-view.ts`, `progress-view.ts`, `polled-view.ts`                    | rename                                                                                             | ±25       |
| client-core                                          | `src/index.ts`                                                                                                        | re-exports (L10)                                                                                   | +10       |
| timeline                                             | `src/client/timeline-view.ts`                                                                                         | keyed merge; delete the no-dedup doc                                                               | +45 / −30 |
| timeline                                             | `src/client/timeline-handle.ts`                                                                                       | hydrate-on-subscribe, reconnect re-read, `hydration` state                                         | +80       |
| timeline                                             | `src/client/register.ts`                                                                                              | pass `hydrate` and the state-change feed                                                           | +6        |
| knobs, tasks, elicitation, tool-executor (`/client`) | view call sites                                                                                                       | rename                                                                                             | ±20       |
| client                                               | `src/chat/create-chat.ts`                                                                                             | the store (§4)                                                                                     | ~320      |
| client                                               | `src/chat/messages.ts`                                                                                                | `toChatMessages`, key rules, tool-result fold                                                      | ~130      |
| client                                               | `src/chat/types.ts`                                                                                                   | §4.1 types                                                                                         | ~110      |
| client                                               | `src/index.ts`                                                                                                        | export chat                                                                                        | +4        |
| client-react                                         | `src/provider.tsx`, `use-client.ts`, `use-connection.ts`, `use-session.ts`, `use-chat.ts`, `use-value.ts`, `index.ts` | §6                                                                                                 | ~170      |
| client-react                                         | `package.json`                                                                                                        | dependency `@agentick/client`; devDeps `gateway`, `transport-in-process`, `model-executor`         | —         |
| client                                               | `package.json`                                                                                                        | devDeps `gateway`, `transport-in-process`, `model-executor`, `compiler` (testing)                  | —         |
| model-executor                                       | `src/fake-language-model-executor.ts`                                                                                 | `holdBeforeDelta`                                                                                  | +15       |
| docs                                                 | `client/README.md`, `client-react/README.md`, `timeline/README.md`, site Chat page                                    | §1                                                                                                 | prose     |

Total source: about 1,100 added and 110 removed, with about 60% in the new chat store and React files.

Edges: `client-react → client` is a new dependency edge (specific → bundle); it is not leafward. The e2e tests live in `@agentick/client` (the package that owns the store), which dev-depends on the gateway and transports: tests live where their dependencies live.

---

## 8. Tests

### Unit, `@agentick/client` `src/chat/__tests__/` (spy transport + real handles)

- T-S1 `overlay and its commit never coexist in one snapshot` (I1, I2): script commit-after-deltas, then deltas-after-commit, then commit-before-first-delta; record every snapshot.
- T-S2 `a stream event for a committed tick is dropped` (I3).
- T-S3 `the overlay key equals the commit key for every tick of a multi-tick run` (C6), against the real session harness via the in-process e2e below.
- T-S4 `two runs streaming one execution fold each event once` (I4, C7).
- T-S5 `optimistic user message is replaced by its commit under the same key` (I5).
- T-S6 `a steer voided by stop is marked dropped, and a later commit revives it` (I6).
- T-S7 `snapshot is referentially stable between notifications and unchanged messages keep identity` (I7).
- T-S8 `StrictMode mount-unmount-mount opens one subscription` (I8).
- T-S9 `cancelled rejection is a stop, not an error`; `connection rejection detaches the run and keeps the overlay`.
- T-S10 `tool confirmation ask surfaces as approval on its tool-call part`; `approve() accepts the ask`.
- T-S11 `tool_result entries fold into the matching tool-call part and are hidden as messages`.
- T-S12 `status mapping`: one case per row of §4.5.
- T-S13 `pending message and overlay order by local insertion` (fresh send and steer).

### Timeline, `timeline/src/client/__tests__/`

- T-T1 `live append of a key already in the window replaces in place`.
- T-T2 `hydration subscribes before reading history and dedups the overlap`.
- T-T3 `after reconnect the handle re-reads until overlap and fills the gap`.
- T-T4 (e2e, in-process) `a subscription opened on a not-yet-created session receives the first send's user entry`.
- T-T5 `denied history marks hydration failed and the live tail still folds`.

### Core and wire

- T-C1 `run.abort() cancels the send request and aborts only that execution` (`client-core`, spy transport asserts `notifications/cancelled` and no `session/abort`).
- T-C2 `executionId is known after the first event without iterating events()`.
- T-C3 `ClientSendInput rejects output, tools and timeoutMs` (a type test with `@ts-expect-error`).
- T-C4 `session.abort with a stale executionId is a no-op` (`session`, harness level).
- T-C5 `app-scoped session handle sends appId, and the first send creates the session` (in-process e2e).
- T-C6 `retain/release closes subscriptions at zero without session/close`.
- T-C7 `SubscriptionStream.opened resolves on acknowledgement and rejects on refusal` (transport conformance, so every transport inherits it).
- T-C8 `ChannelView satisfies ClientHandle & Snapshottable` (a type test).

### End to end over the in-process transport: `client/src/chat/__tests__/chat-e2e.spec.ts`

Real `createGateway` + app + `FakeLanguageModelExecutor` with scripted `deltas` and `holdBeforeDelta`, `inProcessTransport`, `@agentick/client` `createClient`, and `createChat`. Every snapshot is recorded.

- E1 `streams then commits with no duplicate and no gap`: a 2-tick run (text → tool call → text). Across all recorded snapshots, each key appears at most once, the streamed key survives into the committed snapshot, and no snapshot between the first delta and the final commit lacks the assistant message.
- E2 `optimistic user message reconciles by clientId`: the pending message is present in the first snapshot after `send`, with status `pending`; the same key becomes `committed`, with `id` equal to the server's `m_` id.
- E3 `stop aborts only its own run`: sessions A and B on one gateway; a turn held mid-stream on each; `chatA.stop()`; A ends `aborted`, and B's held turn completes after release with `succeeded`.
- E4 `stop from a second client aborts the current execution by id`: client 2 (no local run) calls `stop()`; the boundary is `aborted`.
- E5 `stop does not abort a turn that started after it was pressed`: `session.abort` with the previous `executionId` after that turn ended and a new one started; the new one completes.
- E6 `reconnect mid-stream keeps status streaming and delivers the missed commits`: hold before delta 3 of tick 1; force a transport drop (`connection-teardown.spec.ts` shows the mechanism); release; tick 1 and tick 2 commits arrive after reconnect; the frozen overlay is replaced at its key; final `ready`.
- E7 `reload mid-turn hydrates history and shows streaming`: new client, same session id, while a turn is held; the first live snapshot has history and `status: "streaming"`.
- E8 `steer while streaming lands after the current step`: the message order is user1, assistant(tick 1), user2, assistant(tick 2), and no key moves between snapshots.
- E9 `approval renders on the tool-call part and approve() resumes the turn`.
- E10 `browser tool registered via useTools is called and its result folds into the part`.

### React, `client-react/src/__tests__/`

- T-R1 `provider creates one connected client under StrictMode and closes it on unmount`.
- T-R2 `useChat re-renders once per coalesced notification`: a render counter with 50 deltas in one tick.
- T-R3 `useChat with sessionId resumes history` (in-process e2e through the provider, `@testing-library/react`).
- T-R4 `useValue(session.status)` renders the snapshot frame.
- T-R5 `unmounting useChat releases without session/close`.

---

## 9. Open questions for Ryan

**Q1. Where the chat store lives.** The brief says `client-core`. `client-core` declares no session slots (C10), so a store that reads `timeline`, `elicitations` and `clientToolCalls` there needs either a dependency on those packages (a leafward edge) or structural copies of their types (a second source of truth). **Recommend `@agentick/client`**, the bundle that already imports every slot. A lean-core adopter composes the same store by importing the three `/client` subpaths. Confidence: high.

**Q2. Client-minted execution ids (B-06 as written).** **Recommend no.** Request cancellation already scopes the abort (C1); the eager buffer makes `executionId` known without a consumer (§5.2); and `session/abort`'s `executionId` precondition covers callers without a request. Minting would move id authority to the client, and the gateway's progress-signal filter matches on execution id across sessions, so a chosen id is an attack surface. Revisit only if a use case needs the id before the first event (about one round trip). Confidence: high.

**Q3. Keep `streaming` in the return value?** It is the same object as the last streaming entry of `messages`, so it is a second way to read one fact. It exists because the home-page snippet renders `<ChatView streaming>`. **Recommend keep:** it costs one field and serves typing indicators and auto-scroll. Low stakes.

**Q4. Default `onBusy` for `useChat`.** **Recommend `steer`**, matching the server and the ledger. The alternative, `queue`, is what the AI SDK effectively does, and it is less surprising to a user who types two quick messages. Moderate confidence: steer is the better agent behaviour, and queue is the more familiar chat behaviour.

**Q5. `retry()`.** A turn's user message is already committed (user words are a fact on arrival), so retry must run a turn with no new message. Unknown: whether `send({ messages: [] })` renders a turn that re-answers. **Recommend shipping `retry` only if test E-retry (`retry re-runs the turn without appending a user entry`) passes; otherwise omit it from v1** and document fork-from-entry as the regenerate path.

**Q6. Token-level resume and multi-tab streaming (C2, C3).** Two options:

- (a) Publish execution events to the session bus scope, so any subscriber, including `session.treeEvents`, sees tokens.
- (b) Add `session/attach({ sessionId, executionId })`, which opens a progress stream for a running execution, with a bounded per-execution ring for replay.

(a) also fixes other tabs, but it multiplies bus traffic by every delta, which is the 2026-08-18 outage's shape. **Recommend (b) after v1, bundled with `TODO(wire-resume)`**, and state the tick-granularity limit on the page until then. Confidence: moderate.

**Q7. Lazy session creation.** `useSession` makes no RPC; the first send creates. A consequence: `createSession` options (props, metadata at creation) are unavailable from the hook. **Recommend lazy**, with `useSession({ app, sessionId, create: { props, metadata } })` added only when an adopter needs it. Confidence: moderate.

**Q8. `session.close()` semantics (L18).** `retain()`/release plus the existing `close()` gives two verbs with distinct meanings. The alternative is renaming `close()` to `end()` so that no one calls it on unmount by reflex. **Recommend the rename** as part of the launch rename sweep: `close` reads as resource cleanup to a React developer, and here it ends a conversation. Confidence: moderate.

**Q9. Package path.** D-10 names `agentick/client/react`. That subpath needs the metapackage (F-01). **Recommend** that the implementation ship in `@agentick/client-react` now, with the metapackage re-exporting it; the docs show `agentick/client/react` only once F-01 lands.
