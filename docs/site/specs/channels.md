# Where channels belong

Status: for Ryan's decision, 2026-09-29. No code changes until approved. Written from the code at `77f37ba60`.

## What a channel is today

A channel is a named stream of events on a session's bus, plus correlated request/response over the inbox.

| Piece                                                                            | Where                                                                                                                                                    | What it does                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Event name `session:channel:<name>` and `channelEventQuery`                      | `spec/src/data/channels.ts`                                                                                                                              | The one wire/bus name. Everyone subscribes by it.                                                                                                                                                                                         |
| `BaseHarness.request()` / `notifyChannel()` / pending-request enumeration        | `runtime/src/substrate/base-harness.ts:2229…`                                                                                                            | Any harness publishes a request on `session:channel:<name>` with a correlationId and its inbox as replyTo, and awaits the `request-response` inbox message (`request-response-registry.ts`). `notifyChannel` is the fire-and-forget twin. |
| Reserved channels                                                                | `runtime/src/substrate/reserved-channels.ts`                                                                                                             | Harness modules reserve their channel names at load; clients and handlers can't publish on them.                                                                                                                                          |
| `LocalChannelPublisher` (sequence numbers, lazy publish)                         | `runtime/src/substrate/local-channel-publisher.ts`                                                                                                       | Exported, used only by a benchmark. Its doc says the session harness would take it over; it didn't.                                                                                                                                       |
| The adopter surface: `ctx.channels`, `session.channels`, `session.channel(name)` | `session/src/channels.ts` (147 lines)                                                                                                                    | `publish` appends to the bus directly (not through `notifyChannel`, and without the sequence numbers the frame type declares); `request` delegates to `BaseHarness.request`; `onRequest` answers into the inbox.                          |
| Wire                                                                             | `gateway/src/wire/subscriptions-extension.ts` (projects any `session:channel:*`, with opening snapshots), `session-extension.ts:312` (`session/publish`) | Generic: the gateway knows the prefix, not any channel.                                                                                                                                                                                   |
| Client                                                                           | `client-core/src/session-channels.ts`                                                                                                                    | `publish`/`subscribe` over the wire.                                                                                                                                                                                                      |

**Who builds on channels:**

- elicitation publishes its asks on `elicitation` through `BaseHarness.request`;
- client-side tools use `TOOL_CALL_CHANNEL` the same way;
- `live` streams transcripts and state on `live-transcript` / `live-state`;
- the session status view reads the status channel.

## The finding

Channels are already a runtime primitive. Every harness talks to channels through `BaseHarness`. Only the adopter-facing facade (`createChannels`) lives in the session package, and it duplicates part of what `BaseHarness` does: `publish` versus `notifyChannel`, with a second, unused publisher (`LocalChannelPublisher`) beside both.

So the question isn't "harness or primitive". It's where the adopter facade lives, and whether there's one publish path or three.

## Options

**A. A channels harness package.**

- Elicitation, client tools and `live` depend on channels at the `BaseHarness` level. A harness package can't sit underneath them without every harness depending on it (a new edge from each harness to `@agentick/channels`), or duplicating what `BaseHarness` already owns.
- A harness adds commands, state and registration that channels don't have.
- Rejected, unless channels gain operations (below).

**B. Runtime primitive, with one publish path.**

1. The facade (`createChannels`) moves into runtime, next to `BaseHarness.request`/`notifyChannel`.
2. `publish` goes through the same path as `notifyChannel`.
3. Delete `LocalChannelPublisher`, or make it that path.
4. `ctx.channels` comes from the runtime context like `ctx.log`, so it's always present and loses the `!`.
5. `session.channels` is the same facade scoped to the session.

Net: fewer lines, one publish path, no provider slot. The failure case it fixes: today a harness `notifyChannel` and an adopter `publish` on the same channel produce different frames (sequence and metadata differ).

**C. Leave it in session** (the committed state).

- Works and is tested.
- Keeps three publish paths.
- Keeps `ctx.channels` optional, and keeps the `session.channelsFor` reach into the concrete session class.

## Recommendation

B, but only the consolidation. Moderate-high confidence.

The steps B needs are verifying reads, not new design:

- `ctx.log`'s facet mechanism, `deriveContext` in `runtime/src/substrate/derive-context.ts`, can carry a `channels` facet scoped to the session. Check what scope the runtime context has at dispatch.
- `notifyChannel` can serve adopter publishes; it currently swallows bus failures by design, while adopter `publish` should reject.

If either check fails, C is fine for 1.0 and B waits.

**What would make channels a harness later:** publishes that must be operations. Examples: a guard that vetoes publishes on a channel, a journal of channel traffic for replay, declared channels a client can enumerate, or history for late subscribers. None exists today.

## Questions for Ryan

1. B now, C for 1.0, or something else?
2. Is `session.channel(name)` (the single-channel handle) kept? That depends on the values-versus-signals decision.
3. Do clients need `request`/`onRequest`? Today they can publish and subscribe but can't answer. Elicitation answering has its own path, so no case exists yet.
