import { isReservedChannel } from "@agentick/runtime";
import { ChannelReservedError, type SessionExtension } from "@agentick/spec";

/** Publishes on the session channel `channel`: the frame `session.channel(channel)` subscribers and wire clients receive. */
export type ChannelEmit = <T>(
  channel: string,
  payload: T,
  metadata?: Readonly<Record<string, unknown>>,
) => Promise<void>;

declare module "@agentick/spec" {
  interface ToolHandlerCtxExtensions {
    /**
     * Publish on a session channel. Absent where no session backs the dispatch (the MCP server).
     * @throws {ChannelReservedError} on a channel a framework harness reserved.
     */
    readonly emit?: ChannelEmit;
  }
}

/** Provides `ctx.emit` in every session. */
export function withChannelEmit(): SessionExtension {
  return {
    name: "@agentick/session:emit",
    target: "session",
    install(installer) {
      // TODO(emit-causality): stamp the emitting operation (parentOpId, executionId) on the frame.
      const emit: ChannelEmit = async (channel, payload, metadata) => {
        if (isReservedChannel(channel)) throw new ChannelReservedError({ channel });
        const session = installer.app.getSession?.(installer.sessionId);
        if (session === undefined) throw new Error("ctx.emit: the session is no longer resolvable");
        await session.channel(channel).publish(payload, metadata);
      };
      installer.provideToolCtx("emit", () => emit);
    },
  };
}
