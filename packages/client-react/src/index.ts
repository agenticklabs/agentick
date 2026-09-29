/**
 * `@agentick/client-react` — React UI hooks for the agentick wire client.
 *
 * `<AgentickProvider>` owns one client; `useChat` binds the `@agentick/client` chat
 * store; `useHandle`, `useView` and `useValue` bind any client handle. Each hook is a
 * `useSyncExternalStore` over a store that already carries the logic.
 *
 * This is the BROWSER binding, not the server-side JSX surface (`@agentick/compiler-react`).
 */

export { AgentickProvider, useClient, type AgentickProviderProps } from "./provider.js";
export { useChat, type UseChatOptions, type UseChatResult } from "./use-chat.js";
export { useHandle } from "./use-handle.js";
export { useSession, type UseSessionOptions } from "./use-session.js";
export { useValue, type ValueSource } from "./use-value.js";
export { useView, type ViewCapableHandle } from "./use-view.js";
export type {
  ChatDraft,
  ChatError,
  ChatMessage,
  ChatPart,
  ChatRun,
  ChatSendInput,
  ChatState,
  ChatStatus,
  ChatTurn,
  RunEnd,
  SpawnedChild,
  ToolApproval,
  ToolCallPart,
  ToolCallResult,
  ToolCallState,
  TurnTick,
} from "@agentick/client";
