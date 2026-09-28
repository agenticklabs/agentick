# Spec: the chat store in `@agentick/client`, with React and Angular bindings

Status: proposal, 2026-09-28, `feat/site-launch` @ `5fcf0aa04`. Supersedes the scope of [`use-chat.md`](use-chat.md). Where this spec is silent, `use-chat.md` still holds; where they differ, this spec wins, and §0 lists every difference.

Source of the design: Knowify's production client, `@knowify/ernesto-client` (nx-knowify `master` @ `fb6bca2df0`, on agentick `1.0.0-next.218`), read file by file. This is the absorption rule applied: the framework takes what one application has proven in production, minus that application's specifics. Research notes: [`../research/knowify-client.md`](../research/knowify-client.md). Knowify paths below are relative to nx-knowify; `ec/` is `libs/ernesto-client/src/`, and `svc` is `apps/knowify-app/app/src/ui/components/k-assistant-v3/conversation.service.ts`.

"Unknown" means not verified. LOC figures are estimates at moderate confidence unless stated.

---

## 0. What changes relative to `use-chat.md`

Kept as decided (DECISIONS.md): the store lives in `@agentick/client` (Q1); no client-minted execution ids (Q2); `streaming` stays (Q3); `steer` is the default (Q4); `retry()` ships only if the no-new-message rerun test passes (Q5); `session/attach` comes after v1 (Q6); the React surface ships in `@agentick/client-react` (Q9); `session.close` → `session.end` (Q8). Also kept: C1–C10, request-scoped abort (§5.2), `ClientSendInput` narrowing (§5.1), `Snapshottable` (§5.3), `appId` on app-scoped handles and `retain` (§5.4), the self-hydrating timeline (§5.5), `SubscriptionStream.opened` (§5.6), and `holdBeforeDelta` (§5.9).

Changed, because Knowify's code proved otherwise:

| #   | `use-chat.md`                                                      | This spec                                                                                                                       | Evidence                                                                                                                                                                                                    |
| --- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | One assistant message per tick (key `executionId#tick`)            | One assistant message per **run**: the ticks of one execution between two user or event messages. Key `executionId#firstTick`.  | `ec/conversation.ts:422-434`: per-tick rows "changed shape at every tick boundary … That swap was the stutter." Knowify groups per execution; a steer splits a run (its own fold keys collide there, §2.4). |
| D2  | Tool-call states `denied`, `aborted`                               | `tool-dispatch-end.outcome` verbatim: `vetoed`, `aborted`, plus `pending`                                                       | `ec/tool-calls.ts:16-24`                                                                                                                                                                                    |
| D3  | `throttleMs`                                                       | `schedule` seam; `animationFrame` shipped                                                                                       | `ec/angular/index.ts:75-106`: per-frame coalescing is what production runs                                                                                                                                  |
| D4  | A refused send leaves a `dropped` message                          | A refused send **withdraws** its pending message and hands the draft back on the error                                          | `svc:1863` `TODO(refused-send-echo)`; `svc:1646-1651` "never swallow the send"                                                                                                                              |
| D5  | Lazy session: the first send creates it                            | Open-or-create, not eager, on first subscribe and on every handshake (Q1)                                                       | `svc:1357-1362`; client-tool declarations refuse a session that isn't live (`gateway/src/wire/session-extension.ts:381-392`)                                                                                |
| D6  | `submitted` until the first stream event                           | `submitted` until the run has its first part                                                                                    | `svc:805-815`: the "thinking" gap lasts until the first block, not the first event                                                                                                                          |
| D7  | The store owns `events()` because the stream has a single consumer | `handle.events()` is multicast (G4); the store is one consumer among several                                                    | `svc:713-726`, `ec/execution-graph.ts:7-13`                                                                                                                                                                 |
| D8  | Boundaries are hidden                                              | A boundary becomes the run's `end`; a turn that failed before its first tick is an assistant message with no parts and an `end` | `ec/conversation.ts:136-175`, `:298-331`                                                                                                                                                                    |

---

## 1. Usage

### 1.1 Next.js / React (`@agentick/client-react`)

```tsx
// app/providers.tsx
"use client";
import { AgentickProvider } from "@agentick/client-react";
import { http } from "@agentick/transport-http/client";

export function Providers({ children }: { children: React.ReactNode }) {
  return <AgentickProvider transport={http({ url: "/api/agentick" })}>{children}</AgentickProvider>;
}
```

```tsx
// app/chat/[id]/chat.tsx
"use client";
import { useState } from "react";
import { useChat } from "@agentick/client-react";

export function Chat({ threadId }: { threadId?: string }) {
  const chat = useChat({
    app: "travel",
    sessionId: threadId,
  });
  const [draft, setDraft] = useState("");
  const running = chat.status === "submitted" || chat.status === "streaming";

  return (
    <main>
      {chat.messages.map((message) => (
        <article key={message.key} data-status={message.status}>
          <b>{message.role}</b> {message.text}
          {message.parts.map((part) =>
            part.type === "tool-call" ? (
              <p key={part.callId}>
                {part.label ?? part.name}: {part.state}
                {part.approval && <button onClick={() => part.approval!.approve()}>Allow</button>}
              </p>
            ) : null,
          )}
        </article>
      ))}
      {chat.error && <p role="alert">{chat.error.message}</p>}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          chat.send(draft);
          setDraft("");
        }}
      >
        <input value={draft} onChange={(event) => setDraft(event.target.value)} />
        {running ? (
          <button type="button" onClick={chat.stop}>
            Stop
          </button>
        ) : (
          <button type="submit">Send</button>
        )}
      </form>
    </main>
  );
}
```

### 1.2 Angular (`@agentick/client-angular`)

```ts
// app.config.ts
import { provideAgentick } from "@agentick/client-angular";
import { websocket } from "@agentick/transport-websocket/client";

export const appConfig = {
  providers: [
    provideAgentick({
      transport: () =>
        websocket({
          url: () => `wss://example.com/api/gateway/ws?token=${readToken()}`,
        }),
    }),
  ],
};
```

```ts
// chat.component.ts
import { Component, input, signal } from "@angular/core";
import { injectChat } from "@agentick/client-angular";

@Component({
  selector: "app-chat",
  template: `
    @for (message of chat.messages(); track message.key) {
      <article [attr.data-status]="message.status">
        <b>{{ message.role }}</b> {{ message.text }}
        @for (part of message.parts; track $index) {
          @if (part.type === "tool-call") {
            <p>
              {{ part.label ?? part.name }}: {{ part.state }}
              @if (part.approval; as approval) {
                <button (click)="approval.approve()">Allow</button>
              }
            </p>
          }
        }
      </article>
    }
    @if (chat.error(); as error) {
      <p role="alert">{{ error.message }}</p>
    }
    <form (submit)="submit($event)">
      <input [value]="draft()" (input)="draft.set($any($event.target).value)" />
      <button type="submit">Send</button>
      <button type="button" (click)="chat.stop()">Stop</button>
    </form>
  `,
})
export class ChatComponent {
  readonly threadId = input<string>();
  readonly draft = signal("");
  readonly chat = injectChat(() => ({
    app: "travel",
    sessionId: this.threadId(),
  }));

  submit(event: Event): void {
    event.preventDefault();
    this.chat.send(this.draft());
    this.draft.set("");
  }
}
```

`injectChat` takes a thunk. When `app` or `sessionId` changes (a thread switch), the binding releases the old store and binds the new one; the signals keep their identity.

### 1.3 Without a framework

```ts
import { createChat, createClient } from "@agentick/client";
import { http } from "@agentick/transport-http/client";

const client = createClient({ transport: http({ url: "/api/agentick" }) }).then((c) => {
  void c.connect().catch(() => undefined); // a failed first dial keeps retrying; readiness reports it
  return c;
});
const chat = createChat(client, {
  app: "travel",
});
const list = document.querySelector("#messages")!;
const form = document.querySelector("form")!;
const off = chat.subscribe(() => {
  list.replaceChildren(
    ...chat.snapshot().messages.map((message) => {
      const row = document.createElement("p");
      row.textContent = `${message.role}: ${message.text}`;
      return row;
    }),
  );
});
form.addEventListener("submit", (event) => {
  event.preventDefault();
  const input = form.elements.namedItem("text") as HTMLInputElement;
  chat.send(input.value);
  input.value = "";
});
addEventListener("pagehide", () => (off(), chat.release()));
```

---

## 2. The store: `@agentick/client`, `src/chat/`

### 2.1 Types

```ts
export interface ChatOptions {
  readonly app?: string;
  readonly sessionId?: string;
  /** History entries loaded on first subscribe. Default 50. `0` skips hydration. */
  readonly initial?: number;
  /** Default `"steer"`. */
  readonly onBusy?: OnBusy;
  /** Widen each send's progress fan to its spawn tree (`ClientSendInput.fanIn`). Default false. */
  readonly fanIn?: boolean;
  /** When a batch of changes notifies subscribers. Default `microtask`. */
  readonly schedule?: NotifySchedule;
  /** Which committed entries become messages. Default `defaultInclude`. */
  readonly include?: (entry: MessageTimelineEntry) => boolean;
}

/** Book `flush` to run later; return its cancel. */
export type NotifySchedule = (flush: () => void) => () => void;
export const microtask: NotifySchedule;
/** `requestAnimationFrame`, and `microtask` where there is no frame (SSR, workers). */
export const animationFrame: NotifySchedule;

/** Hides `role: "tool"` (folded into calls), `role: "system"` and `visibility: "log"` entries. */
export function defaultInclude(entry: MessageTimelineEntry): boolean;

export interface Chat extends ClientHandle, Snapshottable<ChatState> {
  readonly sessionId: string;
  /** Resolves with the handle once the client exists. */
  readonly session: Promise<SessionHandle>;
  send(input: string | ChatSendInput): ChatTurn;
  stop(): Promise<void>;
  /** Pending the rerun test (DECISIONS use-chat Q5). */
  retry(): ChatTurn;
  loadOlder(limit?: number): Promise<void>;
  clearError(): void;
  useTools(tools: readonly Tool[]): Unsubscribe;
  confirm(policy: ConfirmPolicy): Unsubscribe;
  release(): void;
}

export type ChatSendInput = Pick<
  ClientSendInput,
  "props" | "metadata" | "maxTicks" | "onBusy" | "signal" | "fanIn"
> & {
  readonly content: string | readonly ContentBlock[];
};

export interface ChatTurn {
  readonly clientId: string;
  readonly executionId: string | undefined;
  readonly result: Promise<SendResult>;
  stop(): Promise<void>;
}

export interface ChatState {
  readonly sessionId: string;
  readonly messages: readonly ChatMessage[];
  /** The streaming assistant message, when one is: the same object as its entry in `messages`. */
  readonly streaming: ChatMessage | undefined;
  readonly status: ChatStatus;
  readonly error: ChatError | undefined;
  /** Every pending ask, tool confirmations included. */
  readonly asks: readonly ClientElicitationHandle[];
  /** Executions with entries or a live run and no boundary yet. */
  readonly openExecutions: ReadonlySet<string>;
  readonly history: {
    readonly status: "idle" | "loading" | "live" | "failed";
    /** The log's beginning has been reached. A failed page never sets it. */
    readonly done: boolean;
    readonly loadingOlder: boolean;
  };
}

export type ChatStatus =
  | "connecting"
  | "ready"
  | "submitted"
  | "streaming"
  | "awaiting-input"
  | "error";

export interface ChatMessage {
  /** Stable across pending → committed and streaming → committed. See §2.4. */
  readonly key: string;
  readonly role: "user" | "assistant" | "event" | (string & {});
  readonly status: "pending" | "streaming" | "committed" | "dropped";
  readonly parts: readonly ChatPart[];
  /** Text parts joined. */
  readonly text: string;
  readonly executionId: string | undefined;
  readonly clientId: string | undefined;
  /** The committed entries this message folds, in order. A run spans one per tick. */
  readonly entries: readonly MessageTimelineEntry[];
  readonly ts: number | undefined;
  /** Assistant runs only. */
  readonly run: ChatRun | undefined;
}

export interface ChatRun {
  readonly ticks: readonly TurnTick[];
  /** Every call, host dispatches (`via: "dispatch"`, no `tool_use` block) included; internal calls excluded. */
  readonly toolCalls: readonly ToolCallPart[];
  readonly children: readonly SpawnedChild[];
  /** Folded with `foldCost`; the boundary's `cost` once committed. Absent means unpriced, never zero. */
  readonly cost: CostRollup | undefined;
  /** Present once the execution's boundary is on the timeline, or its local stream ended. */
  readonly end: RunEnd | undefined;
}

export interface RunEnd {
  readonly outcome: "succeeded" | "failed" | "vetoed" | "aborted";
  /** Loop stop reason (`max_ticks`, …). From the boundary once S3 lands; from the local stream before. */
  readonly stopReason: string | undefined;
  readonly cause:
    | {
        readonly message: string | undefined;
        /** `ProviderRejected`, `ProviderTimeout`, …; absent on a veto. */
        readonly tag: string | undefined;
        /** Provider HTTP status, when the error carried one. */
        readonly status: number | undefined;
      }
    | undefined;
}

export type ChatPart =
  | {
      readonly type: "text";
      readonly text: string;
    }
  | {
      readonly type: "reasoning";
      readonly text: string;
    }
  | ToolCallPart
  | {
      readonly type: "custom";
      readonly tag: string;
      readonly content: string;
      readonly attrs: Readonly<Record<string, string>>;
    }
  | {
      readonly type: "block";
      readonly block: ContentBlock;
    };

export interface ToolCallPart {
  readonly type: "tool-call";
  readonly callId: string;
  readonly name: string;
  readonly state:
    | "input-streaming"
    | "pending"
    | "awaiting-approval"
    | "running"
    | "succeeded"
    | "failed"
    | "vetoed"
    | "aborted";
  readonly via: "model" | "dispatch" | undefined;
  /** Parsed arguments with the narration field removed; `{ raw }` when the JSON never parsed. */
  readonly input: Readonly<Record<string, unknown>> | undefined;
  /** Argument JSON as streamed, until it parses. */
  readonly inputText: string | undefined;
  /** `presentation.narration ?? presentation.summary ?? narration ?? deriveLabel(input)`. */
  readonly label: string | undefined;
  /** The model's `TOOL_NARRATION_FIELD` value from the announced input; present only when the server enabled narration. */
  readonly narration: string | undefined;
  readonly presentation: ToolPresentation | undefined;
  readonly result:
    | {
        readonly content: readonly ContentBlock[];
        readonly text: string;
        readonly isError: boolean;
      }
    | undefined;
  /** Server-measured. */
  readonly durationMs: number | undefined;
  /** The result's metadata bag, forwarded verbatim (MCP `_meta` arrives under `metadata.mcp.meta`). */
  readonly metadata: Readonly<Record<string, unknown>> | undefined;
  /** Keyed by the call id, folded with `foldProgress`. */
  readonly progress: ProgressState | undefined;
  readonly spawnSessionId: string | undefined;
  readonly children: readonly ToolCallPart[] | undefined;
  readonly approval: ToolApproval | undefined;
  /** A browser-relayed call with no registered handler. */
  readonly respond: ((result: ToolResultInput) => Promise<void>) | undefined;
}

export interface ToolApproval {
  readonly message: string | undefined;
  readonly arguments: unknown;
  readonly preview: unknown;
  /** Takes the rest of `ToolConfirmationReply`: `always`, `modifiedArguments`. */
  approve(reply?: Omit<ToolConfirmationReply, "approved">): Promise<void>;
  deny(reason?: string): Promise<void>;
}

export interface ChatError {
  readonly kind: "refused" | "turn" | "history" | "connection";
  readonly message: string;
  readonly executionId: string | undefined;
  /** `refused` only: what the withdrawn message held, for the composer to restore. */
  readonly draft:
    | {
        readonly content: readonly ContentBlock[];
        readonly metadata: Readonly<Record<string, unknown>> | undefined;
      }
    | undefined;
  readonly cause: unknown;
}

export function createChat(
  source: SessionHandle | Client | PromiseLike<SessionHandle | Client>,
  options?: ChatOptions,
): Chat;

// Pure selectors, exported for adopters whose own model is the truth (Posture B) and for tests.
export function toChatMessages(
  entries: readonly TimelineEntry[],
  overlay?: ChatOverlay,
  options?: Pick<ChatOptions, "include">,
): readonly ChatMessage[];
export function segments(
  message: ChatMessage,
  classify?: (part: ChatPart) => SegmentKind,
): readonly ChatSegment[];
export function executionGraph(message: ChatMessage): ExecutionGraph | undefined;
export function openExecutionsOf(entries: readonly TimelineEntry[]): ReadonlySet<string>;
export function deriveLabel(
  input: Readonly<Record<string, unknown>> | undefined,
): string | undefined;

export type SegmentKind = "response" | "internal" | "action" | (string & {});
export interface ChatSegment {
  /** `${message.key}:${index}` */
  readonly key: string;
  readonly kind: SegmentKind;
  readonly parts: readonly ChatPart[];
}
```

`TurnTick`, `SpawnedChild`, `ExecutionGraph` and `GraphPhase` are Knowify's types unchanged (`ec/streaming-turn.ts:89-150`, `ec/execution-graph.ts:45-94`), with `toolCalls` typed as `ToolCallPart`.

`createChat` resolves one store per `(client, sessionId)`, reference-counted by `release()` (use-chat §4.1). Options apply from the first creation.

### 2.2 State

Four regions; `ChatState` is derived from them.

1. **Committed**: `session.timeline.list()`, key-deduplicated and self-hydrating (G10, use-chat §5.5).
2. **Runs**: `Map<executionId, RunFold>`, one per execution this store streamed. `RunFold` is Knowify's `foldStreamingTurn` state (`ec/streaming-turn.ts:329-937`) as a reducer over `StreamEvent` rather than a consumer of an iterable, so the store can feed it from any `events()` iterator (G4).
3. **Pending**: `Map<clientId, PendingMessage>` plus a local insertion counter.
4. **Session facts**: `session.status`, `session.elicitations.list()`, `session.clientToolCalls.list()`, client readiness.

### 2.3 The run fold (from `ec/streaming-turn.ts`)

Every rule below is Knowify's, kept with its test (§6.1).

| Rule                                                                                                                                                                                  | Knowify                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| Blocks are addressed by `(tick, blockIndex)`; tool calls by `callId`. A `content`/`reasoning` summary replaces the deltas at its address.                                             | `:17-24`, `:399-413`   |
| A delta that arrives after its block's summary is dropped.                                                                                                                            | `:392-398`             |
| `content-start` opens a buffer for any block type; an empty buffer contributes nothing.                                                                                               | `:570-579`, `:941-950` |
| The canonical `message` event fills a tick only if that tick streamed nothing.                                                                                                        | `:539-565`             |
| Unparseable argument JSON becomes `{ raw }`; an empty `tool-call.input` over a non-empty buffer is recovered from the buffer; buffers left open are materialized at `execution-end`.  | `:428-448`, `:484-498` |
| `tool-dispatch-end.outcome` outranks the boolean on `tool-dispatch`.                                                                                                                  | `:508-532`             |
| The first terminal wins; a second `execution-end` changes nothing. A stream that ends or dies without a terminal settles the run (no ghost turn).                                     | `:760-769`, `:848-875` |
| Events from a descendant session (by `sessionId`, not `spawnPath`) route to the child's call bucket; content, lifecycle, ticks and children are the root's alone.                     | `:283-298`, `:900-926` |
| `tick-end` and `tick` merge into one record per tick index, never counted twice.                                                                                                      | `:80-88`, `:663-710`   |
| `progress` frames fold with `foldProgress` keyed by token (= call id); under `fanIn`, a descendant's frames attach to its `SpawnedChild`. An illegal frame is a no-op with no notify. | `:342-365`, `:879-899` |
| A call stamped `internal` (dispatch event, or `metadata.internal` on its `tool_use` block) is dropped, block and all.                                                                 | `:986-987`, `:250-255` |
| Unknown event types change nothing and never throw.                                                                                                                                   | `:316-321`             |
| The run is not cleared on settle; the committed fold decides when it stops rendering (§2.4 R3).                                                                                       | `:26-27`               |
| Added by the framework: an event whose `sequence` is at or below the highest seen for its execution is dropped (two runs streaming one execution after a steer, use-chat I4).         | —                      |

Generalized away:

- **`_summary`** (`ec/tool-calls.ts:116`): the store reads `input[TOOL_NARRATION_FIELD]` (`@agentick/spec`) and strips it from `input`. The field is present only when the server enabled narration (`narrate`, `app/src/harness.ts:698-704`), so narration is opt-in with no client flag.
- **`deriveLabel`** keeps Knowify's key order (`topic`, `title`, `description`, `command`, `path`, `query`, `name`) and length bounds, exported so an app can replace the label from `part.input` in its own mapping.
- **The execution id** comes from the handle (`client-core/src/handles.ts:601` learns it from the first event since next.218); the fold's own copy (`ec/streaming-turn.ts:183-197`) is deleted.

### 2.4 The committed fold (from `ec/conversation.ts`): three rules

**R1. Results fold onto calls.** A `role: "tool"` entry never becomes a message; its `tool_result` settles the part with the same `toolUseId`. A committed call with no result reads `aborted` only once its execution has a boundary; while the execution is open it reads `pending` or the live run's state. (Knowify marks it `aborted` unconditionally, `ec/conversation.ts:363-371`, which is correct only because its rule 3 hides the live execution's entries; per-tick handoff makes the condition necessary.)

**R2. Optimistic messages dedupe by `clientId`.** A committed user entry whose `metadata.clientId` matches a pending message replaces it at the pending message's key, in one notification. Position is the committed entry's: a steered message lands between the runs it interrupted (`ec/conversation.ts:396-402`, `:478-484`). The pending region is the store's, not the timeline window's; `timeline.append` is not used for optimistic messages.

**R3. The stream yields to the timeline per tick.** For execution `e`, committed ticks render from their entries and later ticks render from the run fold. When the commit for `(e, t)` lands, it replaces the run's tick `t` in place (use-chat I2), and later stream events for `(e, t)` are dropped (I3). A boundary for `e` settles the handoff by itself, including for a run that failed before its first tick (`ec/conversation.ts:601-607`). Once the boundary is committed and the local stream has settled, the run fold for `e` is discarded. The user's own message is never suppressed (`:608-611`).

**Keys and grouping.**

- A user message: its `clientId` when present, otherwise `message.id`.
- An event message: `message.id`.
- An assistant **run**: the maximal sequence of ticks of one execution with no user or event message between them. Key: `"<executionId>#<first tick>"`, and `message.id` for an entry with no `executionId` (which merges with nothing). A boundary ends a run.
- The key is computed from the same `(executionId, tick)` whether the tick came from the stream or the timeline, so it survives the handoff (use-chat T-S3 pins that `metadata.tickIndex` and the stream's `tick` are the same counter).

Knowify keys a run by `executionId` alone and numbers its segments from 0 (`ec/conversation.ts:444-462`), so a steer that splits one execution into two runs produces duplicate row ids. The `#<first tick>` suffix fixes it; test T-K4.

**Boundaries.** A boundary never renders as its own message. It becomes `run.end` on the run it closes. A boundary for an execution with no assistant entry yields an assistant message with no parts and an `end`; that is Knowify's failure row (`ec/conversation.ts:136-175`), rendered by the adopter from `end.outcome`. A `visibility: "log"` boundary is still consumed (`:385-388`).

Generalized away: feedback snapshots (`ec/conversation.ts:53-63`, `:203-235`) and `MessageSource` pass-through (`:102-114`). Both read from `message.entries`, which the store carries; Knowify passes an `include` that drops `metadata.feedbackSnapshot` entries and folds them in its own mapping.

### 2.5 Invariants

use-chat I1–I8 hold, with I6 rescoped: `dropped` applies to a steer voided by stop or error (C8), never to a refused send (§2.6). Added:

- **I9, withdraw on refusal:** a send the door refuses removes its pending message and sets `error.kind: "refused"` with the draft, in one notification.
- **I10, no aborted call in an open execution:** R1's `pending → aborted` conclusion is drawn only after the boundary.
- **I11, a failed page claims nothing:** a `loadOlder` or hydration page that rejects leaves `history.done` unchanged (`svc:2038-2066`).
- **I12, the stream's death is not the turn's failure:** a run whose stream ends with a transport `connection`/`closed` error is settled locally and stays `streaming` in `status` while the session reports `running` (`ec/streaming-turn.ts:848-866`, `svc:1846-1858`).

### 2.6 `send`

1. `clientId = "c_" + ulid`. Insert the pending message.
2. If the client is not ready, wait for `client.whenReady()`; the pending message shows meanwhile.
3. `session.send({ messages: [{ role: "user", content, metadata: { ...metadata, clientId } }], onBusy, fanIn, signal })`.
4. Feed `handle.events()` into the run fold for the execution the first event names.
5. Classify the outcome:

| Outcome                                                                     | Effect                                                            | Knowify         |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------- | --------------- |
| resolved                                                                    | nothing more; commits arrive on the timeline                      | `svc:1837-1844` |
| rejected, transport `cancelled`                                             | a stop; no error                                                  | —               |
| rejected, transport `connection` or `closed`                                | run detached (I12); reconnect path §2.8; no error                 | `svc:1858`      |
| rejected before any event (`InvalidMediaSource`, a guard, a missing app, …) | I9: pending withdrawn, `error: { kind: "refused", draft, cause }` | `svc:1859-1870` |
| rejected after events, boundary for the execution present or arriving       | no error; `run.end` carries the outcome and cause                 | `svc:1871-1884` |
| rejected after events, no boundary                                          | `error: { kind: "turn", executionId }`                            | `svc:1885-1886` |

The message on `error` is the rejection's own words. Copy ("The assistant could not answer", "#ATTACHMENT_CANNOT_BE_SENT") is the adopter's, mapped from `kind` and `cause`.

### 2.7 Status and busy

| Condition, first match wins                                       | `status`         |
| ----------------------------------------------------------------- | ---------------- |
| source unresolved, or client readiness not `ready`                | `connecting`     |
| `error` set with `kind` `turn` or `connection`, and no send since | `error`          |
| `session.status` is `input_required`                              | `awaiting-input` |
| a local send whose run has no part yet                            | `submitted`      |
| `session.status` is `running`, or a run is unsettled              | `streaming`      |
| otherwise                                                         | `ready`          |

Readiness, not transport state, decides `connecting` (`svc:511-530`: an open socket whose handshake has not landed answers every call with "capability missing").

`openExecutions` is `openExecutionsOf(committed)` (Knowify's derivation, `ec/conversation.ts:256-289`) united with unsettled local runs. The `session.status` tiebreak that prunes orphans (`svc:249-262`) is not carried: S2 makes the server write the boundary it compensates for.

### 2.8 Stop, reconnect, other tabs

`stop()` is use-chat §4.6: cancel every unsettled local turn's request, then compare-and-abort the running execution by id when no local turn covered it.

On every readiness transition to `ready` after the first (one per completed handshake, `svc:538-575`):

1. `client.app(app).createSession({ sessionId })` without `eager`: open-or-rehydrate for a known id (`app/src/harness.ts:2693-2697`), which also runs crash reconciliation (`:2115-2182`). Skipped for a store built from a bare `SessionHandle`.
2. Client-scoped declarations replay (G1): client tools, and anything an adopter registered.
3. The timeline re-reads the tail until it overlaps the window (use-chat §5.5), filling the gap the missing cursor resume leaves (`TODO(wire-resume)`, `transport/src/client/base-transport.ts:1034-1039`).
4. Subscriptions need nothing: the transport resubscribes every open subscription under its original id (`base-transport.ts:988-1003`, shipped before next.218), retrying "not found" for `resubscribeGraceMs`.

A detached run's partial parts stay until its ticks commit (R3). Ticks after the drop arrive whole. When the boundary lands, the run is discarded.

Knowify's convergence loop (`svc:1247-1283`) re-runs its whole open on each handshake because it believed subscriptions die with the wire (`svc:538-545`). At next.218 the transport already resubscribes. What does die is the server-side session on a gateway restart, the client-tool declarations stored on it, and the continuity of events during the gap. Steps 1–3 cover exactly those.

### 2.9 Asks, approvals, browser tools

use-chat §4.7, with `approve(reply)` passing Knowify's full reply (`svc:1946-1959`: narrowing to `{ approved, reason }` made `always` and `modifiedArguments` unreachable). Declining pending confirmations when a new message is sent (`svc:1623-1631`) stays Knowify policy (Q3).

### 2.10 What the store does not hold

- **Tasks.** A task outlives its turn and belongs to the session tree, not to a chat. G5 fixes `session.tasks`; `taskBoard` moves to `@agentick/tasks/client`.
- **The runnable palette** (`ec/runnables.ts`, `ec/palette.ts`, 562 LOC). One consumer; its shape carries app policy (`LocalCommand`, `exposure: "suggest"`, `permissions`, icon classes); tools are nullary only because their schemas don't cross the wire. It stays in Knowify until a second app needs it (absorption rule).
- **Compaction progress.** Ten lines over `session.onProgress(handler, { surface: "timeline", op: "timeline:command:compact" })`. The client-side send hold goes away with S1.
- **Cost formatting.** `costLabel` (`ec/execution-graph.ts:152-185`) is locale copy. The store exposes `CostRollup` whose `kind` and `pricedTicks` already say "partial" and "unpriced".

---

## 3. What moves from `@knowify/ernesto-client`

| Knowify file                                                                                                                           | LOC           | Destination                                                                 | Change                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `streaming-turn.ts`                                                                                                                    | 998           | `client/src/chat/run-fold.ts`                                               | Reducer instead of iterable consumer; `sequence` dedup; execution id from the handle; `Segment` output replaced by parts (segments become a selector) |
| `conversation.ts`                                                                                                                      | 632           | `client/src/chat/committed-fold.ts`, `messages.ts`                          | Per-tick handoff (R3); run keys `e#tick`; boundaries become `run.end`; feedback and `source` dropped (carried as `entries`); `include` seam           |
| `tool-calls.ts`                                                                                                                        | 259           | `client/src/chat/tool-call-part.ts`                                         | `TOOL_NARRATION_FIELD` instead of `_summary`; states verbatim; `approval`, `respond` added                                                            |
| `execution-graph.ts`                                                                                                                   | 185           | `client/src/chat/execution-graph.ts`                                        | `executionGraph(message)`; `costLabel` stays in Knowify                                                                                               |
| `tasks.ts`                                                                                                                             | 282           | `tasks/src/client/` (G5)                                                    | Tree scope and progress fold move into `session.tasks`; `taskBoard` moves as a selector; `taskStatusView`/`taskProgressView` deleted                  |
| `angular/index.ts` (`fromHandle`, `bindCoalesced`)                                                                                     | 106           | `client-angular` (`injectValue`); coalescing becomes the store's `schedule` | —                                                                                                                                                     |
| `angular/client.ts` (`provideErnestoClient`)                                                                                           | 86            | `client-angular` (`provideAgentick`)                                        | Fire-and-forget `connect()`, close on destroy, kept                                                                                                   |
| `connection.ts` `stampCreationApp`                                                                                                     | ~20           | deleted                                                                     | G3                                                                                                                                                    |
| `connection.ts` `ernestoSocketUrl`                                                                                                     | ~15           | stays                                                                       | Passed as the `url` function (G2)                                                                                                                     |
| service: busy, open executions, optimistic send, error classification, loading settle, paging, abort, readiness mirror, reconnect loop | ~900 of `svc` | `create-chat.ts`                                                            | §2.5–§2.8                                                                                                                                             |

Stays in Knowify: `runnables.ts`, `palette.ts`, `notice.ts`, `reflection.ts`, `sitemap.ts`, `feedback.ts`, `seen.ts`, `register.ts` (reduced to the Knowify rows and `completions/client`, which `@agentick/client` does not bundle, `client/src/index.ts:32-43`), `ids.ts`, `tools/*`, `costLabel`, and the AngularJS `$state` glue.

---

## 4. Framework gaps Knowify worked around

Each row is in scope for this change.

| #   | Gap                                                                                                                                        | Knowify workaround                                                                  | Fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Owner                                               | Test                                                                                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1  | Client-tool declarations (and Knowify's sitemap) are stored on the live server session and lost when it is rebuilt; nothing re-states them | Re-declare per handshake epoch (`client-tool-routing.ts:37-46`, `svc:1321-1329`)    | `client.declarations`: `declare(key: string, send: () => Promise<void>): Unsubscribe`. Runs `send` now if ready and after every handshake; a key replaces its previous entry. `session.clientToolCalls.use` registers through it. Subscriptions already resubscribe (§2.8 step 4).                                                                                                                                                                                                                         | client-core; tool-executor `/client`                | client-core `declarations replay after every handshake and stop after unsubscribe`; e2e E13                                                                                         |
| G2  | WS URL (and its token) is fixed at construction; a reconnect replays a stale token                                                         | "Re-connecting is the only refresh today" (`ec/connection.ts:36-39`)                | `websocket({ url: string \| (() => string \| Promise<string>) })`, called on every dial. A rejection counts as a failed dial and re-arms the backoff.                                                                                                                                                                                                                                                                                                                                                      | transport-websocket                                 | `each dial reads the url anew`; `a url function that throws re-arms the backoff`                                                                                                    |
| G3  | `ClientSendInput` has no `appId`; a multi-app gateway throws `AppAmbiguousError` on the creating send                                      | `stampCreationApp` middleware (`ec/connection.ts:47-68`)                            | use-chat §5.4: `client.app(id).session(sid)` stamps `appId` on the memoized handle and every `session/send` carries it. The same memoized handle is returned by `client.session(sid)`; a second app for one id throws `SessionAppMismatch`.                                                                                                                                                                                                                                                                | client-core                                         | use-chat T-C5; `a handle bound to one app refuses another`                                                                                                                          |
| G4  | `handle.events()` splits frames between concurrent consumers (`MultiplexedStream`, one buffer)                                             | Graph derived from the one fold (`svc:713-726`)                                     | The handle drains its progress stream into a per-handle buffer from `send()` (use-chat §5.2). Each `events()` call returns an independent iterator that replays the buffer from the start, then follows it. The buffer is released when the stream has ended and every iterator has finished or returned.                                                                                                                                                                                                  | client-core                                         | `two events() iterators each see every frame in order`; `an iterator opened after the end replays the whole run`                                                                    |
| G5  | `session.tasks` is pinned to `{ kind: "session" }`; nothing folds `task-progress`; a task's owning session is dropped                      | `taskStatusView`/`taskProgressView` on `session-tree` (`ec/tasks.ts:85-186`)        | `session.tasks` subscribes `{ kind: "session-tree" }`; snapshot frames merge (one per member, `ec/tasks.ts:150-160`); list items become `TaskView { ...TaskInfo, sessionId, progress: ProgressState \| undefined }` with `sessionId` from `envelope.scope`; `taskBoard(tasks)` exported.                                                                                                                                                                                                                   | tasks `/client`                                     | Port `ec/__tests__/tasks.spec.ts`; e2e `a sub-agent's task is on the root session's list with its session id`                                                                       |
| G6  | No withdraw for an optimistic `timeline.append` when the door refuses                                                                      | None; the echo survives until reload (`svc:1863-1866`)                              | The store owns the pending region (R2, I9). `timeline.append` stays a raw splice.                                                                                                                                                                                                                                                                                                                                                                                                                          | client (chat)                                       | E12                                                                                                                                                                                 |
| G7  | A subscribe does not fire until something changes; "loaded and empty" is indistinguishable from "not loaded"                               | 300 ms timer (`svc:1553-1569`)                                                      | `SubscriptionStream.opened` resolves after the server has enqueued the opening snapshot frames (use-chat §5.6). `liveStore`/`channelView` notify once when the stream opens, even with no frame. `session.timeline.hydration` reports `live` after the first page merges. The status channel on a session that isn't live opens with the durable record's status.                                                                                                                                          | transport; client-core; timeline `/client`; gateway | use-chat T-C7; `channelView notifies once on open with no snapshot frame`; `hydration goes live on an empty session`; `status on an evicted session opens with the record's status` |
| G8  | Gateway event payloads are `unknown`; the persist payload arrives as `{ result? }` or a bare record                                        | Casts (`thread-list-source.ts:241-244`, `conversation-branches.ts:277`, `:299-302`) | `EventQuery<T>` gains a phantom payload type; `gateway().events<T>(query: EventQuery<T>): SubscriptionStream<EventFrame<T>>`; `sessionStatusEventQuery(): EventQuery<SessionStatusFrame>`, `sessionPersistEventQuery(): EventQuery<SessionEntry>`, and the gateway emits one persist shape. Already typed and needing only Knowify cleanup: `session/get` (`spec/src/wire/params.ts:927`) and `handle.result` (`SendResult` has `stopReason` and `ticks`, `spec/src/protocol/session-harness.ts:514-532`). | spec; client-core; gateway                          | Type test with `@ts-expect-error` on a wrong payload field; e2e `a persist frame's payload is a SessionEntry`                                                                       |
| G9  | No `op` filter on signals                                                                                                                  | Structural `op` read (`svc:1443-1454`)                                              | **Already shipped** in next.218: `OnSignalOptions.op` (`spec/src/client/signals.ts:49-55`, `client-core/src/signals.ts:96`, commit `b5408cee6`). Knowify deletes its guard. Framework work: add the test if absent.                                                                                                                                                                                                                                                                                        | client-core                                         | `onProgress({ op }) drops a frame from another op and a frame with no op`                                                                                                           |
| G10 | The timeline window can hold one entry id twice                                                                                            | `clientId` dedup masks it for user rows (`ec/conversation.ts:403-407`)              | use-chat §5.5 keyed merge: one `merge(entries, at)` for live append, `prepend`, hydration and reconnect re-read; a present key is replaced in place.                                                                                                                                                                                                                                                                                                                                                       | timeline `/client`                                  | use-chat T-T1; `a loadOlder page overlapping the live tail yields each id once`                                                                                                     |
| G11 | No client→session channel publish                                                                                                          | MCP-App bridge disabled (`k-assistant-v3.component.ts:257-266`)                     | Wire verb `session/publish { sessionId, channel, payload }` emits `session:channel:<channel>` on the session's scope with `origin: { kind: "client", clientId }`. Admission is the adopter's authorizer (scope `session:publish`); no default policy (Authorization stance). Client: `session.publish(channel, payload)`.                                                                                                                                                                                  | spec; gateway; client-core                          | e2e `a published payload reaches a subscriber on another connection with its origin`; `an authorizer refusal rejects the publish`                                                   |
| —   | `handle.executionId` is `""` until the send resolves                                                                                       | Read from the fold (`ec/streaming-turn.ts:183-197`)                                 | **Already shipped** in next.218 (`client-core/src/handles.ts:601`). Knowify deletes the workaround.                                                                                                                                                                                                                                                                                                                                                                                                        | —                                                   | `execution-handle-id.spec.ts` exists                                                                                                                                                |

Test-infrastructure gap: the in-process client transport is not reconnectable (`transport-in-process/src/transport.ts:190`). The reconnect e2e tests need `@agentick/transport-in-process/testing`'s `droppableInProcessTransport({ gateway })` with `drop()`, which ends the connection the way a socket close does and re-dials through `BaseClientTransport`'s reconnect path.

## 5. Server-side gaps

| #   | Gap                                                                                                                                                                                                     | Fix                                                                                                                                                                                                                                                                                                                                                                                                                                     | Owner                        | Test                                                                                                                                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| S1  | `onBusy` does not cover compaction: a fold is a timeline operation and leaves the session `idle`, so a send can run against a projection mid-rewrite (`svc:1632-1644`, `TODO(session-busy-compaction)`) | A fold (manual `timeline.compact` and the threshold fold) holds the session's quiescence reservation (`_settled`, `session/src/harness.ts:983-988`). A send that arrives during it waits, under either `onBusy` mode, since there is no execution to steer into. Status is unchanged.                                                                                                                                                   | session (+ timeline harness) | `a send during a manual compact runs after the summary lands and its request carries the compacted projection`; same for the threshold fold      |
| S2  | An execution interrupted by a server kill has no boundary, so every client derives it as open forever (`svc:249-262`)                                                                                   | `reconcileInterruption` (`app/src/harness.ts:2130-2182`) appends `boundary { executionId, outcome: "aborted", stopCause: { kind: "interrupted" } }` when the policy leaves the execution as history (absent callback or `"drop"`), and for a record whose `interruptedExecutionId` has no boundary. `StopCause` gains `{ kind: "interrupted" }`. A `"resume"` decision writes nothing; the re-driven execution writes its own boundary. | app; spec; timeline          | `a crashed execution reopened with the default policy gets an aborted boundary with an interrupted cause`; `reopening twice writes one boundary` |
| S3  | The boundary carries no loop `stopReason`, so a reloaded client cannot say a turn stopped at `max_ticks` (Knowify reads it from `handle.result`, local only, `svc:1837-1843`)                           | `TurnBoundaryEntry.boundary.stopReason?: LoopStopReason`, set at `endTurn`.                                                                                                                                                                                                                                                                                                                                                             | spec; session                | `a run capped by maxTicks records stopReason on its boundary`                                                                                    |

---

## 6. Tests

### 6.1 Ported from Knowify (`@agentick/client`, `src/chat/__tests__/`)

- `run-fold.spec.ts` from `ec/__tests__/streaming-turn.spec.ts`: all 64 cases, rewritten against the reducer. Cases asserting `segments` assert `parts`, plus `segments()` where the grouping is the claim. The spawnPath-heuristic case (`:1194`) is deleted with the heuristic: the store always knows its session id.
- `committed-fold.spec.ts` from `ec/__tests__/conversation.spec.ts`: every case except `feedback snapshots` (`:898-957`) and `materialization provenance` (`:792-838`), which become one case, `the committed entries a message folds are carried on it`. The failure-row cases assert `run.end`. The `conversationItems` hand-off cases (`:520-613`) are rewritten for per-tick handoff, and gain T-K1–T-K4 below.
- `tool-call-part.spec.ts` from `tool-calls.spec.ts` and `tool-calls-narration.spec.ts`, with `TOOL_NARRATION_FIELD`, plus `a call announced without narration has no narration and its label comes from its arguments`.
- `execution-graph.spec.ts` from `ec/__tests__/execution-graph.spec.ts`, without the `costLabel` cases (they stay in Knowify).
- `open-executions.spec.ts` from `apps/.../open-turn.spec.ts` (6 cases).
- `tasks/src/client/__tests__/tasks-tree.spec.ts` from `ec/__tests__/tasks.spec.ts` (13 cases).

New unit cases:

- T-K1 `a committed tick replaces the streamed tick in place, and later ticks keep streaming inside the same message` (R3, I2).
- T-K2 `a committed call with no result is pending while its execution is open and aborted after the boundary` (I10).
- T-K3 `a boundary for an execution with no assistant entry yields a part-less message with its end`.
- T-K4 `a steer splits one execution into two runs with distinct keys`.
- T-K5 `a refused send withdraws its pending message and returns the draft in one notification` (I9).
- T-K6 `a failed history page leaves done unchanged` (I11).
- T-K7 `status is submitted until the run's first part` (D6).
- T-K8 `the animationFrame schedule delivers one notification per frame for 50 deltas`.

### 6.2 End to end over the in-process transport (`client/src/chat/__tests__/chat-e2e.spec.ts`)

Real `createGateway` and app, `FakeLanguageModelExecutor` with scripted deltas and `holdBeforeDelta`, `droppableInProcessTransport`, `createClient` from `@agentick/client`, `createChat`. Every snapshot is recorded. use-chat E1–E10 carry over, E6 now over `drop()`. Added:

- E11 `reconnect mid-stream resubscribes and the turn completes`: hold before delta 3 of tick 1; `drop()`; release; after the handshake, ticks 1 and 2 commit under the run's key, `status` passes through `streaming` to `ready`, `error` stays undefined, and a later send streams normally (the status and timeline subscriptions survived).
- E12 `a refused send withdraws its optimistic message`: send a data-URI image (`InvalidMediaSource`); no recorded snapshot after the refusal contains the pending key; `error.kind === "refused"` and `error.draft.content` equals what was sent; a fresh client on the same session sees no such message.
- E13 `a gateway restart keeps client tools answerable`: `useTools([probe])`; replace the gateway with a new one over the same stores; the next turn's model call includes `probe`, and a scripted call to it is answered by the browser handler.
- E14 `optimistic dedupe survives hydration overlap`: send, then `loadOlder` a page containing the committed user entry; each key appears once in every snapshot.
- E15 `stop aborts only its own run` (use-chat E3, kept by name because the brief asks for it): two sessions held mid-stream; `chatA.stop()`; A ends `aborted`, B ends `succeeded`.
- E16 `a crashed execution closes on reopen` (S2): kill mid-turn (dispose the gateway without drain), start a new gateway, open the chat; `openExecutions` is empty and the run's `end.outcome` is `aborted`.
- E17 `a send during compaction waits for the fold` (S1).

### 6.3 Bindings

React (`client-react/src/__tests__/`): use-chat T-R1–T-R5.

Angular (`client-angular/src/__tests__/`, `TestBed` zoneless):

- `provideAgentick creates one client, connects it, and closes it when the injector is destroyed`.
- `injectChat signals follow the store and release it on destroy`.
- `changing the sessionId in the thunk releases the old store and keeps the signals' identity`.
- `injectValue(session.status) reflects the opening snapshot`.

---

## 7. Bindings

### 7.1 `@agentick/client-react` (≈100 LOC)

use-chat §6 unchanged, except: `useChat` passes `schedule: animationFrame`; `UseChatOptions` loses `throttleMs`; `useConnection()` returns `{ state, readiness }`, because readiness is what decides usability (`svc:511-530`).

### 7.2 `@agentick/client-angular` (new, ≈90 LOC)

Name by the naming law, `{layer}-{framework}`, the twin of `client-react`. Peer `@angular/core ^20` (the version Knowify runs; a lower floor is untested). Depends on `@agentick/client`.

```ts
export interface ProvideAgentickOptions {
  /** Called once per injector. */
  readonly transport: () => ClientTransport;
  readonly options?: Omit<CreateClientOptions, "transport">;
}
export function provideAgentick(options: ProvideAgentickOptions): Provider[];

/** The client, resolved once constructed; not once connected. */
export const AGENTICK_CLIENT: InjectionToken<Promise<Client>>;

export function injectConnection(): Signal<{
  readonly state: ClientState;
  readonly readiness: ClientReadiness;
}>;

export interface ChatRef {
  readonly state: Signal<ChatState>;
  readonly messages: Signal<readonly ChatMessage[]>;
  readonly status: Signal<ChatStatus>;
  readonly error: Signal<ChatError | undefined>;
  readonly asks: Signal<readonly ClientElicitationHandle[]>;
  readonly history: Signal<ChatState["history"]>;
  /** The current store, for `useTools`, `confirm` and `session`. */
  readonly chat: Signal<Chat | undefined>;
  send(input: string | ChatSendInput): ChatTurn | undefined;
  stop(): Promise<void>;
  loadOlder(limit?: number): Promise<void>;
  clearError(): void;
}
/** Injection context only. `app` and `sessionId` changes rebind; other option changes apply at the next rebind. */
export function injectChat(options: () => ChatOptions): ChatRef;

/** Injection context only; released with the injector. */
export function injectValue<T>(source: ClientHandle & Snapshottable<T>): Signal<T>;
/** For bindings whose owner is not an injector (one per opened thread, say). */
export function fromSource<T>(source: ClientHandle & Snapshottable<T>): {
  readonly value: Signal<T>;
  release(): void;
};
```

Implementation notes:

- `provideAgentick` is Knowify's `provideErnestoClient` without Ernesto: `createClient`, then `void connect().catch(() => undefined)` (a rejected first dial keeps redialing; awaiting it poisoned the promise for the panel's life, `ec/angular/client.ts:64-74`), and `client.close()` on `DestroyRef`, including mid-connect.
- `injectChat` holds one `WritableSignal<ChatState>` and derives the others with `computed`. An `effect` reads the thunk; when `(app, sessionId)` changes it releases the previous store and subscribes the new one with `schedule: animationFrame`. `send` before the client resolves returns `undefined` and sets nothing; the store is not constructed until the client exists.
- `fromSource` is Knowify's `fromHandle` over `snapshot()`.

---

## 8. Knowify migration

### 8.1 `ErnestoConversation` after

It keeps what is Knowify's and delegates the rest:

```ts
@Injectable()
export class ErnestoConversation {
  private readonly appId = inject(ERNESTO_APP_ID);
  readonly sessionId = signal<string | undefined>(undefined);
  readonly chat = injectChat(() => ({
    app: this.appId,
    sessionId: this.sessionId(),
    fanIn: true,
    include: (entry) =>
      defaultInclude(entry) && entry.message.metadata?.["feedbackSnapshot"] === undefined,
  }));
  readonly items = computed(() => toConversationRows(this.chat.messages(), this.feedback()));
  readonly graph = computed(() => {
    const streaming = this.chat.state().streaming;
    return streaming === undefined ? undefined : executionGraph(streaming);
  });
  // …
}
```

| Stays (Knowify-specific)                                                                                                                                    | Deleted (the store or a framework fix owns it)                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| thread identity: `open`, `openNew`, `openFork`, `openReply`, the listed-but-missing replacement (`svc:1375-1388`, now keyed off the store's `open` refusal) | convergence loop, `desired`/`attempted`/`draining` (`svc:538-575`, `:1247-1283`)                                         |
| `destroyConversation`, branches and origin chip                                                                                                             | readiness and state mirrors, `handshakes` (`:511-530`, `:971-1008`); the dot reads `injectConnection()`                  |
| sitemap declaration (through `client.declarations`, G1) and client-metadata stamping in its `send` wrapper (`:1774-1788`)                                   | live-turn binding and `bindCoalesced` (`:1809-1821`)                                                                     |
| feedback, seen receipts, notices, reflection, model-info gauge, app title                                                                                   | `committed`, `items`, rule 3, `liveExecutionId` (`:676-697`, `:234`)                                                     |
| palette and `run` (`:1970-2007`)                                                                                                                            | optimistic append (`:1653-1663`, `:1745-1753`), refused-echo TODO                                                        |
| confirmation card and decline-on-send (`:853-879`, `:1623-1631`)                                                                                            | `serverBusy`, `openExecutions` tiebreak, `isExecuting`, `isStreaming` (`:249-272`, `:706-711`, `:812-815`, `:902-915`)   |
| compaction strip over `onProgress` with `op` (≈15 lines)                                                                                                    | send-error classification (`:1845-1887`); the error-copy mapping over `kind` stays (≈15 lines)                           |
| `retry` as a resend of the user message above a failed run (`:1901-1940`), until `chat.retry()` passes its test                                             | loading settle and the 300 ms timer (`:1543-1569`), `pageBack`, `hydrate`, `isHydrating`, `atHistoryHead` (`:2016-2066`) |
| `incompleteNotice` copy over `run.end.stopReason`                                                                                                           | `held` sends (after S1), the TEMPORARY instance counter and logs (`:186-187`, `:882-886`, `:946-950`)                    |

Estimate: 650–850 lines including its doc comments, against 2,066 (moderate confidence on the range; the file is roughly half comments today, and the estimate assumes the same density). `chat-mapping.ts` grows by ≈80 lines for `toConversationRows` (segments, feedback, `source`, failure rows from `run.end`).

### 8.2 `@knowify/ernesto-client` after

Deleted: `streaming-turn.ts`, `conversation.ts`, `tool-calls.ts`, `execution-graph.ts` except `costLabel`, `tasks.ts`, `angular/*`, `stampCreationApp`, and their specs (the specs move into the framework, §6.1). About 2,500 source lines. Kept: the files listed in §3.

### 8.3 Order

1. Framework: G2, G3, G9 cleanup, G10, G7 (no store yet). Knowify deletes `stampCreationApp`, the `op` guard, the `executionId` workaround and the casts G8 already covers.
2. Framework: G4, G1, G5, G6/store, S1–S3, `client-angular`. Publish.
3. Knowify: swap `provideErnestoClient` for `provideAgentick`; `ErnestoConversation` onto `injectChat`; move `taskBoard` consumers to `session.tasks`; delete the lib files. Knowify's own specs (`conversation.service.spec.ts`, `conversation.reconnect.spec.ts`) are the acceptance suite: every behaviour they name either passes unchanged or is listed as deleted with its framework test.

The v1 leftovers (`assistant-session.service.ts` and the three services that import `@agentick/angular`, research §1) are deleted in step 3; the unscoped `agentick` catalog entry stays v1 until the metapackage alias lands (research §6).

---

## 9. Changes by package

| Package                 | Change                                                                                                      | LOC (src)  |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- | ---------- |
| spec                    | use-chat §7 rows; `EventQuery<T>`; `session/publish` params; `StopCause.interrupted`; boundary `stopReason` | +90 / −10  |
| transport               | `opened`                                                                                                    | +12        |
| transport-websocket     | `url` function per dial                                                                                     | +20        |
| transport-in-process    | `/testing` `droppableInProcessTransport`                                                                    | +60        |
| client-core             | use-chat §7 rows; multicast `events()`; `declarations`; typed `gateway().events`; `session.publish`         | +200 / −40 |
| timeline `/client`      | use-chat §7 rows (keyed merge, hydration)                                                                   | +125 / −30 |
| tasks `/client`         | tree scope, merge fold, progress, `sessionId`, `taskBoard`                                                  | +90 / −20  |
| tool-executor `/client` | `use` through `declarations`                                                                                | +15        |
| gateway                 | `session/publish`; status snapshot from the record; one persist payload shape                               | +70        |
| session                 | S1 reservation for folds; S3                                                                                | +40        |
| app                     | S2 boundary                                                                                                 | +30        |
| client                  | `src/chat/*`                                                                                                | ≈1,400     |
| client-react            | use-chat §6 with the §7.1 changes                                                                           | ≈170       |
| client-angular (new)    | §7.2; package setup per the new-package checklist (workspace groups, typedoc, `PACKAGE_GROUPS`, README)     | ≈90        |

`client-angular → client` and `client-react → client` point from binding to bundle; neither is leafward. The e2e tests live in `@agentick/client`, which dev-depends on `gateway`, `transport-in-process` and `model-executor`.

---

## 10. Open questions for Ryan

**Q1. Session existence: open-or-create on subscribe, or lazy on first send?** DECISIONS use-chat Q7 chose lazy. Knowify runs "create early, persist late" in production (`svc:1357-1362`): a non-eager `createSession` makes the session live, writes no durable record until the first turn, and gives the panel per-principal tools, prompts and completions before anything is typed. Lazy also breaks browser tools: `session/set_client_tools` is live-or-remount and throws on a session that doesn't exist (`gateway/src/wire/session-extension.ts:381-392`), so `useTools` on a fresh chat would fail or race the first turn. **Recommend open-or-create, non-eager, on first subscribe and on each handshake** (§2.8 step 1), reversing Q7. The cost is one RPC per open and a live session per open tab, reaped by eviction. Confidence: moderate-high.

**Q2. Dispatched palette results on the timeline.** A client `tools.dispatch` returns content to the caller and records nothing, so Knowify splices a local-only assistant row that vanishes on reload (`svc:1961-1996`). Options: (a) leave it local; (b) the dispatch door takes `record: true` and appends an `event`-role entry with a `user_action` block (`action: "dispatch"`, `target: <tool>`, `details: { content }`), so the result is durable, reloads, and the model reads what the user did. **Recommend (b), opt-in per dispatch**: `<UserAction>` is already the event record for "the user did something", and a result the model never sees is a result the next turn contradicts. Confidence: moderate.

**Q3. A message sent while a tool confirmation is pending.** Knowify declines every pending confirmation on send (`svc:1623-1631`), because a steer into an execution parked on an ask otherwise waits behind a question nobody will answer. Unknown: whether a `steer` send drains into an execution that is `input_required`, or waits. **Recommend** a test that answers it first; if the steer waits, the server should decline the parked confirmation when a steer arrives, as the default of an interceptable `tool:confirm` answer (the seam exists, blueprint 114), and Knowify's five lines go. If the steer drains, nothing changes and the policy stays Knowify's. Confidence: low until the test runs.
