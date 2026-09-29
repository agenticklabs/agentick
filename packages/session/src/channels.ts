import { Effect, Fiber, Stream } from "effect";

import { generateId, isReservedChannel, runDetached } from "@agentick/runtime";
import {
  channelEventQuery,
  ChannelReservedError,
  type ChannelEventMeta,
  type ChannelHandle,
  type ChannelsHandle,
  type EventBus,
  type EventScope,
  type MessageInbox,
  type ProtocolEvent,
  type RequestContext,
  type RuntimeContext,
  type Unsubscribe,
} from "@agentick/spec";
import { omitUndefined, pick } from "@agentick/utils";

declare module "@agentick/spec" {
  interface ToolHandlerCtxExtensions {
    /**
     * The session's channels, publishing as the calling operation. Absent where
     * no session backs the dispatch (the MCP server).
     */
    readonly channels?: ChannelsHandle;
  }
}

export interface ChannelsPort {
  readonly bus: EventBus;
  readonly inbox: MessageInbox;
  readonly scope: EventScope;
  request(
    name: string,
    payload: unknown,
    opts: { timeoutMs?: number; signal?: AbortSignal; scope: EventScope },
  ): Promise<unknown>;
}

interface ChannelFrame {
  readonly channelSequence?: number;
  readonly parentOpId?: string;
  readonly correlationId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * The session's {@link ChannelsHandle}. With `caller`, it is the handle a tool
 * or tree handler gets: frames carry the calling operation and reserved
 * channels reject.
 */
export function createChannels(port: ChannelsPort, caller?: RuntimeContext): ChannelsHandle {
  const scope: EventScope = {
    ...port.scope,
    ...(caller !== undefined ? pick(caller, ["executionId", "tickId"]) : {}),
  };
  const parentOpId = caller?.opId;

  const forEachFrame = (name: string, onFrame: (ev: ProtocolEvent) => void): Unsubscribe => {
    const fiber = Effect.runFork(
      Stream.runForEach(port.bus.subscribe(channelEventQuery(name)), (ev) =>
        Effect.sync(() => onFrame(ev)),
      ),
    );
    return () => runDetached(Fiber.interrupt(fiber));
  };

  return {
    async publish(name, payload, metadata) {
      if (caller !== undefined && isReservedChannel(name)) {
        throw new ChannelReservedError({ channel: name });
      }
      const event = {
        id: generateId(),
        surface: "session",
        name: `session:channel:${name}`,
        phase: "delta",
        timestamp: Date.now(),
        scope,
        payload,
        ...omitUndefined({ parentOpId, metadata }),
      } as ProtocolEvent;
      await Effect.runPromise(port.bus.append(event));
    },
    subscribe(name, listener) {
      return forEachFrame(name, (ev) => {
        const frame = ev as ProtocolEvent & ChannelFrame;
        if (frame.metadata?.requestType === "request") return;
        const meta: ChannelEventMeta = {
          id: ev.id,
          timestamp: ev.timestamp,
          ...omitUndefined({
            metadata: frame.metadata,
            correlationId: frame.correlationId,
            parentOpId: frame.parentOpId,
            executionId: ev.scope.executionId,
            channelSequence: frame.channelSequence,
          }),
        };
        listener(ev.payload as never, meta);
      });
    },
    async request(name, payload, opts) {
      return (await port.request(name, payload, { ...opts, scope })) as never;
    },
    onRequest<TResp>(
      name: string,
      listener: (payload: never, ctx: RequestContext<TResp>) => void,
    ): Unsubscribe {
      return forEachFrame(name, (ev) => {
        const metadata = (ev as ProtocolEvent & ChannelFrame).metadata;
        if (metadata?.requestType !== "request") return;
        const correlationId = metadata.correlationId as string | undefined;
        const replyTo = metadata.replyTo as string | undefined;
        if (!correlationId || !replyTo) return;
        listener(ev.payload as never, {
          correlationId,
          replyTo,
          metadata,
          respond: async (response) => {
            await Effect.runPromise(
              port.inbox.send(replyTo, {
                type: "request-response",
                messageId: `m_${correlationId}`,
                payload: { correlationId, response },
              }),
            );
          },
        });
      });
    },
  };
}

/** One channel of `channels`, bound by name. */
export function channelOf<T>(channels: ChannelsHandle, name: string): ChannelHandle<T> {
  return {
    name,
    publish: (payload, metadata) => channels.publish(name, payload as never, metadata),
    subscribe: (listener) =>
      channels.subscribe(name, (payload, meta) => listener(payload as T, meta)),
    request: <TReq, TResp>(payload: TReq, opts?: { timeoutMs?: number; signal?: AbortSignal }) =>
      channels.request<TResp>(name, payload, opts),
    onRequest: (listener) => channels.onRequest(name, listener as never),
  };
}
