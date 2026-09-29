# @agentick/client-angular

Angular signals over the `@agentick/client` chat store. The store (`createChat`)
owns every rule: the run fold, optimistic send, stop, history, notification
scheduling. This package adapts `subscribe` + read to signals and ties each
lifetime to a `DestroyRef`. If behavior ever needs to live here, it belongs in the
store instead, so a React, Angular and plain-DOM chat can never disagree.

## Install

```bash
npm install @agentick/client-angular @agentick/client @angular/core
```

`@angular/core` `^20` is a peer dependency. Lower majors are untested.

## Quick start

```ts
// app.config.ts
import { provideAgentick } from "@agentick/client-angular";
import { websocket } from "@agentick/transport-websocket/client";

export const appConfig = {
  providers: [
    provideAgentick({
      transport: () =>
        websocket({ url: () => `wss://example.com/api/gateway/ws?token=${readToken()}` }),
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
      <p [attr.data-status]="message.status">
        <b>{{ message.role }}</b> {{ message.text }}
      </p>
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

## API

### `provideAgentick(options): Provider[]`

- `{ transport: () => ClientTransport, options? }`: each injector that instantiates
  the providers creates one client, starts `connect()` without awaiting it, and
  closes the client when that injector is destroyed. Works in `bootstrapApplication`
  providers and in a component's `providers` (one connection per panel).
- `{ client }`: a `Client` (or its promise) the caller owns; never closed here.

`AGENTICK_CLIENT` is an `InjectionToken<Promise<Client>>` that resolves once the
client is constructed, not once it is connected. A failed first dial does not
reject it; usability is `client.readiness`, which `injectConnection()` exposes.

### `injectChat(options: () => ChatOptions): ChatRef`

Injection context only. Returns signals over one `createChat` store:
`state`, `messages`, `status`, `error`, `asks`, `history`, and `chat` (the store
itself, for `useTools`, `confirm`, `session`). Methods: `send`, `stop`, `loadOlder`,
`clearError`. `history()` carries `status`, `loadingOlder`, `done` and `anchor` for
scroll-back, paged by the `pageSize` option (see [`@agentick/client`](../client#scroll-back)).

- Notifications are coalesced to one per animation frame (`schedule: animationFrame`,
  microtask where there is no frame). Pass `schedule` to override.
- The thunk is read in an effect, so it may read required inputs. When `app` or
  `sessionId` changes, the old store is released and a new one bound; the signals
  keep their identity. Other option changes apply at the next rebind.
- Until the first effect run, `chat()` is `undefined` and `state()` is an empty
  `connecting` state.
- The store is released when the injector is destroyed.

### `injectValue(source): Signal<T>`

Injection context only. A signal over anything with `get()` and `subscribe`, which
is every `ChannelView` (`session.status`, …). Released with the injector.

```ts
readonly status = injectValue(this.session.status); // Signal<SessionStatus | undefined>
```

### `fromHandle(read, subscribe): { value, release }`

The adapter the others use, for bindings whose owner is not an injector (one per
opened thread, say). The caller owns `release`.

### `injectConnection(): Signal<{ state, readiness }>`

The provided client's connection state and handshake readiness.

## Patterns

- **One store per session.** `createChat` reference-counts by `(client, sessionId)`,
  so two components bound to the same thread share one store and one set of wire
  subscriptions.
- **Tools and confirmations** go through the store: `chat.chat()?.useTools([...])`,
  released by the returned `Unsubscribe`.

## Roadmap & known gaps

- Tested with `TestBed` (zoneless) and the in-process transport; no component
  rendering test, since the binding holds no templates.
- `injectChat` without a provided `AGENTICK_CLIENT` throws Angular's missing-provider
  error; there is no source override for a `SessionHandle` yet (use `createChat`
  with `fromHandle`).
