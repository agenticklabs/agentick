import type { ClientTransport, TransportCapabilities } from "@agentick/spec";
import {
  DEFAULT_KEEPALIVE_POLICY,
  DEFAULT_RECONNECT_POLICY,
  type ReconnectPolicy,
} from "@agentick/transport/client";

import { InProcessTransport, type InProcessTransportOptions } from "../transport.js";

export interface DroppableInProcessTransportOptions extends Omit<
  InProcessTransportOptions,
  "handler" | "onNotification" | "media"
> {
  readonly gateway: NonNullable<InProcessTransportOptions["gateway"]>;
  /** Backoff for the redial after `drop()`. Default 1–10 ms. */
  readonly reconnect?: ReconnectPolicy;
}

/** An in-process transport whose connection a test can kill, as a socket close would. */
export interface DroppableInProcessTransport extends ClientTransport {
  /**
   * End the connection the way a socket close does: the server side releases
   * its subscriptions, pending requests and progress streams fail, and the
   * reconnect loop redials, resubscribing every open subscription.
   */
  drop(): Promise<void>;
}

class Droppable extends InProcessTransport implements DroppableInProcessTransport {
  override readonly capabilities: TransportCapabilities;

  constructor(options: DroppableInProcessTransportOptions) {
    super(options);
    this.capabilities = {
      bidirectional: true,
      streamingRequest: true,
      reconnectable: true,
      binaryFrames: options.wireParity !== true,
      media: false,
    };
    this.reconnectPolicy = {
      ...DEFAULT_RECONNECT_POLICY,
      initialDelayMs: 1,
      maxDelayMs: 10,
      ...options.reconnect,
    };
    this.keepalivePolicy = { ...DEFAULT_KEEPALIVE_POLICY, enabled: false };
  }

  protected override async openConnection(): Promise<void> {
    this.explicitClose = false;
    await super.openConnection();
    this.markWireUp();
    this.resubscribeAfterReconnect();
  }

  protected override async closeConnection(): Promise<void> {
    this.explicitClose = true;
    this.cancelReconnect();
    await super.closeConnection();
  }

  async drop(): Promise<void> {
    const route = this.route;
    if (route === null) return;
    this.route = null;
    await route.close();
    this.handleConnectionDrop({ kind: "connection", message: "in-process connection dropped" });
  }
}

export function droppableInProcessTransport(
  options: DroppableInProcessTransportOptions,
): DroppableInProcessTransport {
  return new Droppable(options);
}
