# @agentick/cache

> **Status: design.** Nothing here is built. This README is the code we wish we had,
> written first so the package can be built to match it. The reasoning, the prior art
> and the reviews are in nx-knowify `docs/ernesto-v2/EXPLICIT-CACHING.md`.

**Every turn resends the whole conversation, and you pay for all of it. Most of it did
not change. This tells the provider which part did not change, so it is billed at the
cached price, and proves on every call that it really did not change.**

```
cached   │ system │ tools │ m0 │ m1 │ … │ m37 │
request  │ system │ tools │ m0 │ m1 │ … │ m37 │ m38 │ m39 │
         ══════════ billed as cached ══════════ ── full ──
```

Providers sell this differently: Gemini stores a prefix as a named resource, Anthropic
caches through a marker in the request, OpenAI caches on its own. The part that is the
same everywhere is knowing that the prefix is **byte for byte** what was cached.
agentick compiles every request from an IR, so it can know that exactly.

## The five-minute version

```ts
import { keepWarm } from "@agentick/model";

const app = await createApp(<Agent />, {
  model: google("gemini-3.8-flash", {
    cache: keepWarm({ ttlMs: 5 * 60_000, maxUncached: 20_000 }),
  }),
});
```

Keep a five-minute cache, and never let more than 20,000 tokens that could be cached go
uncached. The same line works on `anthropic(...)`.

Each call logs what it found and what it decided:

```
model.cache  outcome=none      decision=write  through=36  because="nothing cached matches this request"
model.cache  outcome=hit       through=36      decision=keep
model.cache  outcome=hit       through=36      decision=write  through=58  because="22,410 cacheable tokens uncached (max 20,000)"
model.cache  outcome=expired                   decision=write  through=61  because="nothing cached matches this request"
```

The cache is a built-in: every app and gateway mounts it with an in-memory store, and
with no strategy it writes nothing. You never import this package.

## Who does what

| Job                                          | Owner       | Where                                               |
| -------------------------------------------- | ----------- | --------------------------------------------------- |
| Say which parts change                       | the tree    | a `cache` mark on a section, message, block or tool |
| Check what is cached against what is sent    | the cache   | every call, after every hook and screen             |
| Decide what to cache and for how long        | a strategy  | yours, or `keepWarm`                                |
| Turn that decision into the provider's terms | the adapter | `write`, `extend` and the next request              |

The first three are the same on every provider. Only the last differs:

| Adapter                       | `write(through, ttlMs)`                                  | `extend(ttlMs)`               | The next request                                 |
| ----------------------------- | -------------------------------------------------------- | ----------------------------- | ------------------------------------------------ |
| Gemini                        | stores parts `0..through` as a `cachedContents` resource | updates the resource's expiry | names the resource and sends what comes after it |
| Anthropic                     | records `through`; nothing is sent yet                   | nothing (reads refresh it)    | carries a cache marker on part `through`         |
| no mechanism (OpenAI, AI SDK) | nothing                                                  | nothing                       | unchanged                                        |

An adapter with no mechanism still gets the measurement, the marks and the log, and
those decide whether the provider's own caching ever hits.

## Marking what changes

A part that renders differently on every call ends the cacheable prefix. Mark it:

```tsx
<Message role="system">You are a planning assistant.</Message>
<Timeline />
<Section id="now" cache={{ volatile: true }}>{`It is ${formatNow()}.`}</Section>
```

The mark is data on the IR, so every compiler writes it the same way. The host tree in
`@agentick/compiler`:

```ts
const now = createElementInstance("section", { id: "now", cache: { volatile: true } }, rootScope);
```

A plain-function compiler (sketched in the tool-shape spec, not built):

```ts
section({ id: "now", cache: { volatile: true } }, `It is ${formatNow()}.`);
```

There are two marks:

```ts
// @agentick/spec
type CacheMark = CacheBoundary | { readonly volatile: true };
interface CacheBoundary {
  readonly ttlMs: number;
} // unchanged
```

- **`{ volatile: true }`**: this part changes; nothing from here on is cacheable. The
  executor reads it and removes it, so no adapter ever sees one.
- **`{ ttlMs }`**: a breakpoint the author places by hand, as today. Adapters with
  markers lower it directly, beside the strategy's.

**Where a mark goes matters more than which.** Below the timeline, the volatile section
costs nothing. In the system prompt it would make nothing cacheable, and a breakpoint
after it could never hit. The first is logged once per session as
`model.cache.unstable at=0`; the second is declined, as `model.cache.declined` declines
marks today.

A part the tree did not mark that changes anyway is found, not guessed: see
[Churn](#churn).

## What happens on a call

```
render ──► project ──► screens ──► cache step ──► adapter ──► provider
   ▲                                   │                         │
   │ the record the render read        │                         │ usage
   │                                   ▼                         ▼
   └──────────── record store ◄─── settle: strategy ◄────────────┘
```

1. **Render.** The tree reads the record for the model it last called (see
   [Rendering what is cached](#rendering-what-is-cached)).
2. **The cache step** hashes each part of the request as it will be sent, and checks
   the record the render read against it.
3. **A hit** puts `cached: { name?, through, target }` on the request, and the adapter
   lowers it. **Anything else** sends the request as it is.
4. **Settle.** After the response, the strategy decides, and the cache carries the
   decision out as journaled operations.

The step never decides. Everything that costs money is the strategy's call, and
everything that correctness needs is the cache's.

## Outcomes

| `outcome.kind` | Means                                                                                             | The strategy is |
| -------------- | ------------------------------------------------------------------------------------------------- | --------------- |
| `hit`          | The cached prefix matches; this call used it.                                                     | called          |
| `none`         | Nothing is cached for this session and model.                                                     | called          |
| `expired`      | Something was, and its lifetime ended. Not sent.                                                  | called          |
| `diverged`     | It stopped matching at part `at`; `why` is `churn` or `history`.                                  | called          |
| `not-found`    | The provider no longer had it; the call was resent in full once.                                  | called          |
| `bypassed`     | It matches, but this call could not use it (a one-call tool setting, a cut the adapter declined). | not called      |
| `fallback`     | Another model served this call.                                                                   | not called      |

The last two leave the record as it is and write nothing, because the request they
sent is not one to cache.

## Settled

**`settled` is the last part of the sent request before the first unstable one.** A
part is unstable when it is marked volatile or has churned in this session. At settle
time the response has just followed everything that was sent, so the rest is settled,
the newest message included. `-1` means nothing is.

```ts
interface PromptPrefix {
  /** In the order the target caches them (the adapter's); system and tools are always present, possibly empty. */
  readonly parts: readonly PrefixPart[];
  /** chain[i] = H(chain[i-1], parts[i].hash): one value names everything through i. */
  readonly chain: readonly string[];
  readonly settled: number;
  readonly settledTokens: number;
  /** settledTokens >= the target's minimum. Below it nothing is written. */
  readonly cacheable: boolean;
  tokensThrough(index: number): number;
}

interface PrefixPart {
  readonly kind: "system" | "tools" | "message";
  readonly entryId?: string;
  readonly hash: string;
  readonly tokens: number;
  readonly mark?: CacheMark;
}
```

`result.prefix` carries it on every model result, with or without a strategy, so "why
did this miss" is the first index where two calls' chains differ.

**What equal hashes promise.** Equal chains mean equal bytes on the wire when the
adapter builds requests deterministically (its conformance suite checks it) and no
`onBeforeModelProviderRequest` hook rewrites the request. A raw
`providerMetadata.anthropic.cacheControl` also bypasses the cache, and the measurement
cannot see it.

**Tool settings are not a part.** Forcing a tool or turning tools off for one call is
`bypassed`: that call goes in full and the record stays. Changing the declared tools is
a different `tools` part, which is `diverged`.

## Churn

A part that was cached and renders differently on the next call is churn. The cache
cannot know it is coming, but it notices the first time, and from then on:

- the entry counts as unstable for the rest of the session, so `settled` stops before it
  and no write ever stores it again;
- `model.cache.unstable entryId=msg_23 why=churn` is logged once, naming the entry to
  mark volatile or to fix.

So a churning tree costs one wasted write per churning entry, not one per call.

## Saying when to cache

`keepWarm` is named conditions, and you can write your own the same way:

```ts
import { cacheStrategy, expiresWithin, notCached, uncachedTokensOver } from "@agentick/model";

export const keepWarm = ({
  ttlMs = 5 * 60_000,
  maxUncached = 20_000,
  extendWithin = ttlMs / 2,
} = {}) =>
  cacheStrategy({
    ttlMs,
    writeWhen: [notCached(), uncachedTokensOver(maxUncached)],
    extendWhen: expiresWithin(extendWithin),
  });
```

After every call the strategy is called for, `cacheStrategy` does this:

1. `prefix.cacheable` is false: keep.
2. Any `writeWhen` holds: write through the store point, for `ttlMs`.
3. On a `hit`, any `extendWhen` holds: extend by `ttlMs`.
4. Otherwise: keep.

| Condition               | Holds when                                                                       |
| ----------------------- | -------------------------------------------------------------------------------- |
| `notCached()`           | The outcome is `none`, `expired`, `diverged` or `not-found`.                     |
| `uncachedTokensOver(n)` | More than `n` tokens between the cached part and the store point are not cached. |
| `expiresWithin(ms)`     | On a hit, the cache expires in less than `ms`.                                   |
| `diverged(why?)`        | The outcome is `diverged`, for that reason if given.                             |
| `everyCall()`           | Always.                                                                          |

The store point is `settled`, or with `storeThrough: "breakpoint"` the last `{ ttlMs }`
mark at or before it; with no such mark nothing is written. `uncachedTokens` is
measured to the store point, and the strategy's `ttlMs` is the one that applies.

A condition returns `true` or `false`, as an AI SDK `stopWhen` condition does, or a
verdict that says why:

```ts
type CacheCondition = (facts: CacheFacts) => boolean | CacheVerdict;

interface CacheVerdict {
  readonly holds: boolean;
  readonly because?: string;
}

export const uncachedTokensOver =
  (max: number): CacheCondition =>
  ({ uncachedTokens }) => ({
    holds: uncachedTokens > max,
    because: `${uncachedTokens.toLocaleString()} cacheable tokens uncached (max ${max.toLocaleString()})`,
  });
```

Conditions run in order and the first that holds is recorded as `because`. They are
pure, so how many run does not matter. A plain `true` is recorded under the function's
name, or `condition #2` when it has none:

```ts
const longConversation: CacheCondition = ({ prefix }) => prefix.parts.length > 40;

cacheStrategy({ ttlMs: 5 * 60_000, writeWhen: [notCached(), longConversation] });
// decision=write  because="longConversation"
```

An adapter may ship strategies priced for its provider, imported on purpose and never
applied by default:

```ts
import { breakEven } from "@agentick/model-google/cache";

google("gemini-3.8-flash", { cache: breakEven() }); // write when the discount pays for the write
```

## The strategy

Underneath, a strategy is a synchronous function from what happened to what to do:

```ts
import { extend, keep, write } from "@agentick/model";
import type { CacheStrategy } from "@agentick/model";

const warmByHand: CacheStrategy = ({ prefix, outcome, uncachedTokens, expiresInMs }) => {
  if (!prefix.cacheable) return keep();
  if (outcome.kind !== "hit" || uncachedTokens > 20_000) return write(prefix.settled, 5 * 60_000);
  if (expiresInMs < 2 * 60_000) return extend(5 * 60_000);
  return keep();
};
```

```ts
type CacheStrategy = (facts: CacheFacts) => CacheDecision;

interface CacheFacts {
  readonly target: ExecutionTarget;
  readonly scope: EventScope; // the loop's model scope: session, principal, parent session
  readonly prefix: PromptPrefix;
  readonly outcome: CacheOutcome; // see Outcomes; never bypassed or fallback here
  readonly record: CacheRecord | undefined;
  /** Tokens between what is cached and the store point: what a write would add. */
  readonly uncachedTokens: number;
  /** On a hit, until the cache expires; otherwise 0. */
  readonly expiresInMs: number;
  readonly usage: ModelUsage; // cachedInputTokens, cacheCreationTokens, … (optional fields)
  readonly now: number;
}

type CacheDecision =
  | { readonly do: "keep"; readonly because?: string }
  | { readonly do: "extend"; readonly ttlMs: number; readonly because?: string }
  | {
      readonly do: "write";
      readonly through: number;
      readonly ttlMs: number;
      readonly because?: string;
    };

keep();
extend(ttlMs);
write(through, ttlMs, { because });
```

- **`write`** caches parts `0..through` of the request that was sent, and replaces the
  record. A first cache and a rebase are the same decision. The resource it replaces is
  deleted; anyone still reading it gets `not-found` once. At most one write per
  `(session, model)` is in flight; another is skipped, not queued.
- **`extend`** moves the expiry of what is cached. It does nothing where reads refresh
  the cache, or when nothing matched.
- A `write` through a part the adapter cannot cut at (inside a merged native message) is
  moved back to the last part it can, and the record says where it really ends.

A strategy only sees what happened. Who is calling (a tenant's plan, a flag) belongs in
the app's resolver.

```ts
import { facts } from "@agentick/cache/testing";

expect(keepWarm()(facts({ outcome: "none", settled: 12, settledTokens: 9_000 }))).toMatchObject({
  do: "write",
  through: 12,
  ttlMs: 300_000,
});
```

## Configuring it

**The adapter sets the default for its model:** `google(id, { cache: strategy })`. Each
model in a fallback chain carries its own or none.

**The app decides per call, and wins.** It knows who is calling. Its `cache` slot (on
app or gateway) holds the store and a resolver that wraps the adapter's strategy:

```ts
createApp(<Agent />, {
  cache: {
    store: redisCacheStore(redis),
    strategy: (target, scope, adapters) => (isTrialTenant(scope.principal) ? undefined : adapters),
  },
});
```

```ts
type CacheResolver = (
  target: ExecutionTarget,
  scope: EventScope,
  strategy: CacheStrategy | undefined, // the adapter's
) => CacheStrategy | undefined; // undefined: do not cache this call
```

A map keyed by provider is the same thing as a literal: it replaces the adapter's
strategy for that provider and leaves the others alone.

```ts
cache: { strategy: { google: keepWarm({ ttlMs: 60 * 60_000 }) } },
```

The store is set once, for the app or gateway: every model's records and write claims
live in one place.

## Rendering what is cached

A cached prefix stays useful only if the tree renders it the same way next time. A part
whose text depends on the time is the usual problem: "3 minutes ago" becomes "4 minutes
ago". The cache gives the render the time each entry should be rendered as of:

```tsx
function Entry({ entry }: { entry: TimelineEntry }) {
  const cached = useCachedPrefix();
  return (
    <Message
      role={entry.role}
    >{`(${formatAgo(entry.createdAt, cached.asOf(entry.id))}) ${entry.text}`}</Message>
  );
}
```

`asOf(entryId)` is the time of the render that produced the cached request for an entry
that is cached, and this render's time for one that is not. The render that is cached
is the render that is reproduced, so call N+1 sends the same bytes as call N.

- **The view is the record the render read, and the step checks that same record.** A
  write that lands while the call is in flight shows on the next render, not halfway
  through this one.
- **The model is the one the session last called.** A tree that switches model sees
  nothing cached on its first render for the new one.

`useCachedPrefix` replaces guessing the provider's lifetime from timestamps
(`TimelineSnapshot.coldStart`). A compiler without React reads the same view from
`bridges.cache.view(sessionId)`.

## Records

```ts
interface CacheRecord {
  readonly key: { readonly sessionId: string; readonly target: string }; // "google/gemini-3.8-flash"
  readonly name?: string; // the provider's resource, where there is one
  readonly through: number;
  readonly chain: readonly string[]; // chain[0..through]
  readonly asOf: number; // when the cached request was rendered
  readonly expiresAt: number;
  readonly unstable: readonly string[]; // entries that churned this session
  readonly from?: { readonly sessionId: string };
}
```

**A record belongs to one session and one model.** It is found by key and verified by
chain; nothing is found by content, so no session reads another's and no tenant learns
what another sent.

**A fork inherits; a sub-agent does not.** A branch of a session (ADR 110) starts with
its parent's record, marked `from`, and uses it while its chain matches. It never
extends it; its first write makes its own. A spawned sub-agent has its own prompt and
tools, so it starts with none.

## Changes that cannot wait

An edit, a redaction or a deletion has to reach the model now.
`bridges.cache.invalidate(sessionId)` drops every record for the session and deletes
what the provider holds. It does not ask the strategy: a redaction is not a policy
question.

## When the provider forgot

A record can outlive what it names. The adapter maps the provider's rejection to
`CacheNotFound`, which `withFallback` rethrows instead of falling back. The step drops
the record and sends the request once in full, and the strategy sees `not-found`.

## Durability

**Losing any piece costs one full request, never a wrong answer.** The record, the
provider's resource, a write cut off halfway: whichever is lost, the next call sends
everything.

- **A decision replays as it was made.** Strategies and conditions are pure and the
  time is a fact, so a replayed tick reads the recorded decision instead of deciding
  again.
- **A replayed write without its request does nothing.** The step keeps the sent
  request only until settle; a crash in between loses it, and nothing is written from a
  request rebuilt after the fact.
- **Creating is at least once.** Settling twice finds the chain already cached and
  writes nothing. A crash between the provider's create and the record's `put` leaves a
  resource nothing names; it expires within its lifetime, and the write claim within a
  minute.
- **A suspended execution pays nothing.** There are no timers: extends happen only when
  a call settles. An execution waiting hours for a person comes back to `expired`, and
  its first call writes again.
- **The render follows the store that survived.** The memory store loses the record in
  a crash and the first call is `none`; a shared store keeps it and the first call hits.

## Bringing your own store

```ts
interface CacheRecordStore {
  readonly backend: string;
  get(key: CacheRecord["key"], ctx: StoreCtx): Promise<CacheRecord | undefined>;
  put(record: CacheRecord, ctx: StoreCtx): Promise<void>;
  delete(key: CacheRecord["key"], ctx: StoreCtx): Promise<boolean>;
  /** The right to write for `key` until `ttlMs`; false when another caller holds it. Nothing waits on it. */
  claim(key: CacheRecord["key"], ttlMs: number, ctx: StoreCtx): Promise<boolean>;
}
```

```ts
import { cacheStoreConformance } from "@agentick/cache/testing";

cacheStoreConformance("redis", () => redisCacheStore(new Redis()));
```

## Adding caching to an adapter

Each step adds to the one before.

1. **Every adapter** declares `cache` on its target's capabilities, `{}` at least, and
   the order its provider caches parts in when it is not system, tools, messages. Its
   users get the measurement, the marks and the log.
2. **Markers** declare `explicit: { kind: "breakpoint", maxBoundaries, minTokens }` and
   `refreshedOnRead`, and lower a `{ ttlMs }` on a part, and `cached.through`, to their
   marker. The strategy's breakpoint counts within `maxBoundaries`.
3. **Stored resources** declare `explicit: { kind: "object", minTokens }` and supply a
   `CacheProvider`. The adapter also:
   - lowers `cached.name`: build the full native request, then remove what the resource
     holds; decline when `through` falls inside a merged native message, or the handle
     names another model;
   - maps the provider's "no such cache" to `CacheNotFound`.

```ts
interface CacheProvider {
  /** Cache parts 0..through of this request; `through` comes back moved to the last native boundary at or before it. */
  create(
    request: ExecuteInput<LanguageModelInput>,
    through: number,
    ttlMs: number,
  ): Promise<{ name?: string; through: number; expiresAt: number }>;
  extend(name: string, ttlMs: number): Promise<{ expiresAt: number }>;
  delete(name: string): Promise<void>;
}
```

The cache never writes for a target whose adapter cannot lower what it would write. A
conformance suite in `@agentick/model/testing` checks that two calls with the same input
build the same request, that no volatile mark reaches the wire, and that a handle for
another model is refused.

## What ends up in the journal

`cache:write`, `cache:extend` and `cache:drop` are operations: hooks see them and a guard
can refuse one. They record the session, the model, the resource, `through` and
`because`, never the cached content.

## API

|                                                                             |                                                                            |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `cache` mark (section, message, block, tool)                                | `{ volatile: true }` or `{ ttlMs }`                                        |
| `cache` (adapter option)                                                    | That model's strategy: the default                                         |
| `cache` (app / gateway option)                                              | `{ store, strategy }`: the store, and a resolver or provider map that wins |
| `keepWarm({ ttlMs, maxUncached, extendWithin })`                            | The strategy most apps want                                                |
| `cacheStrategy({ ttlMs, writeWhen, extendWhen, storeThrough })`             | A strategy from conditions                                                 |
| `notCached`, `uncachedTokensOver`, `expiresWithin`, `diverged`, `everyCall` | The conditions                                                             |
| `CacheCondition`, `CacheVerdict`                                            | `(facts) => boolean \| { holds, because }`                                 |
| `keep`, `extend`, `write`                                                   | Decisions, for a strategy by hand                                          |
| `result.prefix`                                                             | The `PromptPrefix` of the request sent; always present                     |
| `useCachedPrefix()` / `bridges.cache.view(sessionId)`                       | `asOf(entryId)`, `through`, `expiresAt`                                    |
| `bridges.cache.invalidate(sessionId)`                                       | Drop and delete everything cached for the session                          |
| `model.cache` log                                                           | `outcome`, `through`, `at`, `entryId`, `why`, `decision`, `because`        |
| `model.cache.unstable` log                                                  | A volatile part placed early, or an entry that churned; once each          |
| `CacheNotFound`                                                             | The provider no longer holds what a record names                           |
| `@agentick/cache/testing`                                                   | `cacheStoreConformance`, `facts()`                                         |

## Where the pieces live

| Piece                                                                        | Package                             | Who imports it                                  |
| ---------------------------------------------------------------------------- | ----------------------------------- | ----------------------------------------------- |
| `CacheMark`                                                                  | `@agentick/spec`                    | compilers                                       |
| `keepWarm`, `cacheStrategy`, conditions, decisions; the types and interfaces | `@agentick/model`                   | apps; strategy, store and adapter authors       |
| `breakEven`; the `cachedContents` provider                                   | `@agentick/model-google` (`/cache`) | apps on Gemini                                  |
| The built-in: the step, settling, claims, the render view, the memory store  | `@agentick/cache`                   | nobody, in normal use; app and gateway mount it |
| `cacheStoreConformance`, `facts()`                                           | `@agentick/cache/testing`           | store and strategy authors                      |

## What has to change in existing code

- `@agentick/spec`: `cache` fields on blocks, messages, sections and tools become
  `CacheMark`; `CacheBoundary` stays.
- The projection carries a mark on every part type, not only text, and emits each part's
  entry id on every call (ADR 110); `buildMessageProvenance` reads them instead of
  re-walking.
- `applyCacheSupport` strips volatile marks first, and declines a breakpoint after one.
- `withFallback` hands each attempt its own target (the failing spec in
  `model-google/src/__tests__/fallback-target.spec.ts`) and rethrows `CacheNotFound`.
- Per-part token estimates on the request as sent. The loop's streaming `estimate` is
  measured before hooks and cannot be reused.

## Open

- **Does Gemini's implicit cache cover the tail after an explicit one?** If a request
  that names a `cachedContents` resource still gets implicit hits on what follows it,
  rewrites buy little until the implicit window lapses, `maxUncached` can be much
  higher, and `breakEven` must count it. Probe: two calls on the same resource, the
  second one message longer; compare its `cachedContentTokenCount` with the resource's
  token count. Equal means the tail is billed in full every call.
- **Explicit caching on gemini-3.8-flash**: supported, its minimum, its storage price.
- **Names**: `maxUncached` or `rewriteAfter`; the app slot `cache` or `cachePolicy`
  (`cache` currently names three things).

## What it does not do

- Share caches across sessions or tenants.
- Nest caches. Gemini's stored prefixes are flat and a request names one.
- Decide anything by default. With no strategy, it measures and stays out of the way.
