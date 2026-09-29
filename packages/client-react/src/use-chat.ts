import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import {
  animationFrame,
  createChat,
  type Chat,
  type ChatOptions,
  type ChatState,
} from "@agentick/client";

import { useProvidedClient } from "./provider.js";
import { useSessionId } from "./use-session.js";

export interface UseChatOptions extends Omit<ChatOptions, "schedule"> {
  /** Browser tools registered while mounted. Compared by identity: hoist them. */
  readonly tools?: Parameters<Chat["useTools"]>[0];
  readonly confirm?: Parameters<Chat["confirm"]>[0];
}

export interface UseChatResult extends ChatState {
  readonly send: Chat["send"];
  readonly stop: Chat["stop"];
  readonly loadOlder: Chat["loadOlder"];
  readonly clearError: Chat["clearError"];
}

/** The chat store for one session, held while mounted and released on unmount. */
export function useChat(options: UseChatOptions): UseChatResult {
  const { tools, confirm, ...chatOptions } = options;
  const { pending } = useProvidedClient();
  const sessionId = useSessionId(options.sessionId);
  const [held, setHeld] = useState<Chat>();
  const current = useRef<Chat>(undefined);

  useEffect(() => {
    const chat = createChat(pending, {
      ...chatOptions,
      sessionId,
      schedule: animationFrame,
    });
    current.current = chat;
    setHeld(chat);
    return () => void setTimeout(() => chat.release(), 0);
  }, [pending, options.app, sessionId]);

  const chat = held?.sessionId === sessionId ? held : undefined;
  useEffect(() => (tools === undefined ? undefined : chat?.useTools(tools)), [chat, tools]);
  useEffect(() => (confirm === undefined ? undefined : chat?.confirm(confirm)), [chat, confirm]);

  const opening = useMemo(() => openingState(sessionId), [sessionId]);
  const state = useSyncExternalStore(
    chat?.subscribe ?? subscribeNothing,
    chat?.snapshot ?? (() => opening),
    chat?.snapshot ?? (() => opening),
  );
  const actions = useMemo(() => {
    const mounted = (): Chat => {
      if (current.current === undefined) throw new Error("useChat: the chat is not mounted yet");
      return current.current;
    };
    return {
      send: (input: Parameters<Chat["send"]>[0]) => mounted().send(input),
      stop: () => mounted().stop(),
      loadOlder: (limit?: number) => mounted().loadOlder(limit),
      clearError: () => mounted().clearError(),
    };
  }, []);
  return useMemo(
    () => ({
      ...state,
      ...actions,
    }),
    [state, actions],
  );
}

const subscribeNothing = () => () => {};

function openingState(sessionId: string): ChatState {
  return {
    sessionId,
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
}
