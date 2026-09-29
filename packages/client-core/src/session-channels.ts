import {
  channelEventQuery,
  type ChannelEventMeta,
  type ChannelsClientHandle,
  type ClientProtocol,
  type Unsubscribe,
} from "@agentick/spec";
import { omitUndefined } from "@agentick/utils";

interface ChannelsClient {
  request: ClientProtocol["request"];
  readonly transport: Pick<ClientProtocol["transport"], "subscribe">;
}

/** `session.channels` on the client, plus the teardown the session handle's `close()` runs. */
export function sessionChannels(
  client: ChannelsClient,
  sessionId: string,
): ChannelsClientHandle & { close(): void } {
  const open = new Set<Unsubscribe>();
  return {
    async publish(name, payload) {
      await client.request("session/publish", { sessionId, channel: name, payload });
    },
    subscribe(name, listener) {
      const sub = client.transport.subscribe(
        { kind: "session", id: sessionId },
        channelEventQuery(name),
      );
      let active = true;
      void (async () => {
        for await (const { envelope } of sub) {
          if (!active) break;
          const frame = envelope as typeof envelope & {
            readonly metadata?: Readonly<Record<string, unknown>>;
            readonly channelSequence?: number;
            readonly correlationId?: string;
          };
          if (frame.metadata?.requestType === "request") continue;
          const meta: ChannelEventMeta = {
            id: envelope.id,
            timestamp: envelope.timestamp,
            ...omitUndefined({
              metadata: frame.metadata,
              correlationId: frame.correlationId,
              parentOpId: envelope.parentOpId,
              executionId: envelope.scope.executionId,
              channelSequence: frame.channelSequence,
            }),
          };
          try {
            listener(envelope.payload as never, meta);
          } catch {
            // One listener fault must not end the subscription.
          }
        }
      })().catch(() => {
        // TODO(dead-feed-notify): a refused or unresurrected subscription ends silently here.
        active = false;
      });
      const unsubscribe = (): void => {
        if (!open.delete(unsubscribe)) return;
        active = false;
        void sub.close();
      };
      open.add(unsubscribe);
      return unsubscribe;
    },
    close() {
      for (const unsubscribe of [...open]) unsubscribe();
    },
  };
}
