import {
  animationFrame,
  createChat,
  type Chat,
  type ChatError,
  type ChatMessage,
  type ChatOptions,
  type ChatSendInput,
  type ChatState,
  type ChatStatus,
  type ChatTurn,
} from "@agentick/client";
import type { ClientElicitationHandle } from "@agentick/spec";
import {
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
  type Signal,
} from "@angular/core";

import { AGENTICK_CLIENT } from "./provide-agentick.js";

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

const UNBOUND: ChatState = {
  sessionId: "",
  messages: [],
  streaming: undefined,
  status: "connecting",
  error: undefined,
  asks: [],
  openExecutions: new Set(),
  history: {
    status: "idle",
    done: false,
    loadingOlder: false,
    anchor: undefined,
  },
};

/**
 * Injection context only. Notifies once per animation frame unless `schedule` says otherwise.
 * `app` and `sessionId` changes rebind; other option changes apply at the next rebind.
 */
export function injectChat(options: () => ChatOptions): ChatRef {
  const client = inject(AGENTICK_CLIENT);
  const chat = signal<Chat | undefined>(undefined);
  const state = signal(UNBOUND);
  let boundTo: string | undefined;
  let unbind: (() => void) | undefined;

  const bind = (next: ChatOptions): void => {
    unbind?.();
    const store = createChat(client, {
      schedule: animationFrame,
      ...next,
    });
    const unsubscribe = store.subscribe(() => state.set(store.snapshot()));
    unbind = () => {
      unsubscribe();
      store.release();
    };
    chat.set(store);
    state.set(store.snapshot());
  };

  effect(() => {
    const next = options();
    const key = JSON.stringify([next.app, next.sessionId]);
    if (key === boundTo) return;
    boundTo = key;
    untracked(() => bind(next));
  });
  inject(DestroyRef).onDestroy(() => unbind?.());

  return {
    state: state.asReadonly(),
    messages: computed(() => state().messages),
    status: computed(() => state().status),
    error: computed(() => state().error),
    asks: computed(() => state().asks),
    history: computed(() => state().history),
    chat: chat.asReadonly(),
    send: (input) => chat()?.send(input),
    stop: async () => chat()?.stop(),
    loadOlder: async (limit) => chat()?.loadOlder(limit),
    clearError: () => chat()?.clearError(),
  };
}
