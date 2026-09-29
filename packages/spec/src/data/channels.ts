/**
 * Channel event-name domain + subscriber-side query helper.
 *
 * Channels are named, per-session, persistent streams whose events ride
 * the bus under the canonical name `session:channel:<channel>` (the
 * `channel` name domain — sibling to `signal` and `command`). The
 * publisher side lives in `../protocol/channels.ts` (`ChannelPublisher` /
 * `ChannelSeed`); this module is the SUBSCRIBER side — the one query a
 * client-side channel consumer needs, mirroring `logEventQuery()` /
 * `progressEventQuery()` in `./signals.ts`.
 */

import type { EventQuery } from "./events.js";

/** Every channel event is emitted by the session surface. */
export const CHANNEL_SURFACE = "session" as const;

/**
 * The middle name segment for channel events — `session:CHANNEL:<name>`.
 * Distinguishes channel streams from operation-lifecycle (`command`) and
 * diagnostics (`signal`).
 */
export const CHANNEL_NAME_DOMAIN = "channel" as const;

/**
 * Canonical fully-qualified event name for a channel — the `name` every
 * `ChannelEvent` on that channel carries, and the value the publisher
 * prepends `session:channel:` to build. One source of truth for the
 * prefix so producers and the subscriber query agree.
 */
export function channelEventName(channel: string): string {
  return `${CHANNEL_SURFACE}:${CHANNEL_NAME_DOMAIN}:${channel}`;
}

/**
 * Subscriber-side query matching exactly one channel's events. Combine
 * with a `SubscriptionScope` (e.g. `{ kind: "session", id }`) at the
 * `transport.subscribe` call to narrow to one session.
 *
 * @verifiedBy packages/spec/src/__tests__/channels.spec.ts
 */
export function channelEventQuery<T = unknown>(channel: string): EventQuery<T> {
  return { surface: CHANNEL_SURFACE, name: { exact: channelEventName(channel) } };
}

/**
 * A harness that OWNS a channel and can render its current state as the
 * channel's opening frame. The session collects providers from its bridges
 * and, on `sub/subscribe`, prepends `channelSnapshotPayload()` as the first
 * frame a fresh subscriber receives — before any live delta (the K8s
 * `sendInitialEvents` / watch-list model). One provider per channel.
 */
export interface ChannelSnapshotProvider {
  /** The channel this provider snapshots, e.g. "knobs-state". */
  readonly snapshotChannel: string;
  /** Current snapshot frame payload (rides `envelope.payload`). */
  channelSnapshotPayload(): unknown;
}

/**
 * Structural type guard for {@link ChannelSnapshotProvider}. Used by the
 * session to scan its bridges for channel-owning harnesses without a
 * hardcoded slot list.
 */
export function isChannelSnapshotProvider(x: unknown): x is ChannelSnapshotProvider {
  return (
    x !== null &&
    typeof x === "object" &&
    typeof (x as ChannelSnapshotProvider).snapshotChannel === "string" &&
    typeof (x as ChannelSnapshotProvider).channelSnapshotPayload === "function"
  );
}

/**
 * Payload types per channel name. Declare a row to type `publish` and
 * `subscribe` for that name on `ctx.channels`, `session.channels` and the
 * client's `session.channels`; an undeclared name carries `unknown`.
 *
 * ```ts
 * declare global {
 *   namespace Agentick {
 *     interface Channels {
 *       progress: { pct: number };
 *     }
 *   }
 * }
 * ```
 */
declare global {
  namespace Agentick {
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    interface Channels {}
  }
}

export type ChannelPayloads = Agentick.Channels;

export type ChannelPayload<N extends string> = N extends keyof ChannelPayloads
  ? ChannelPayloads[N]
  : unknown;
