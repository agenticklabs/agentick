# scheduler

The clock as a connector. Every timed thing in the kernel is a scheduled message delivered
through `inbound` with `source.scheduler`, so it passes the same admission as any other medium:

| scheduled by       | entry id                           | delivers                     |
| ------------------ | ---------------------------------- | ---------------------------- |
| `ctx.sleep(until)` | `<exec>:sleep:<tick>:<callId>:<n>` | `session:wake`               |
| an ask's linger    | `<exec>:linger:<askId>`            | `session:wake { askId }`     |
| an ask's deadline  | `<exec>:decline:<askId>`           | `session:answer { decline }` |
| a lease            | `<exec>:lease:<until>`             | `session:wake`               |

```ts
const host = await Host.start({ agent, model, scheduler: new MemorySchedulerStore() });
await host.scheduler.schedule({
  id: "reminder:42",
  dueAt: Date.now() + 60_000,
  sessionId: "s1",
  op: "session:receive",
  input: { messages: "remind me" },
});
```

## `SchedulerStore`

```ts
interface SchedulerStore {
  schedule(entry: ScheduledEntry): Promise<void>; // idempotent by id: an id again replaces it
  due(now: number): Promise<readonly ScheduledEntry[]>; // dueAt <= now, earliest first
  cancel(id: string): Promise<void>;
}
```

The connector arms one timer per entry, re-arms every stored entry at start (`due(Infinity)`),
and on a timer takes each due entry (`cancel`) before delivering it. A delivery's inbox message id
is `<id>@<dueAt>`, so a duplicate firing of the same entry on one host answers from the inbox
cache. Receivers are idempotent regardless: a wake re-checks the record, an answer is
first-wins.

## Drivers the interface admits (not built)

| driver                | `schedule`                                        | `due(now)`                                                          | cross-host arming           |
| --------------------- | ------------------------------------------------- | ------------------------------------------------------------------- | --------------------------- |
| Postgres              | `INSERT … ON CONFLICT (id) DO UPDATE` on `due_at` | `DELETE … WHERE due_at <= now … FOR UPDATE SKIP LOCKED RETURNING *` | `LISTEN/NOTIFY` on insert   |
| BullMQ                | delayed job with `jobId = id`                     | the worker receives the job at its delay                            | Redis; every worker sees it |
| Durable Object alarms | entries in DO storage; `setAlarm(min dueAt)`      | the alarm handler reads entries `<= now`                            | the DO is the single owner  |

## Known gaps

- The memory driver is at-most-once per firing: an entry taken and then lost to a crash is not
  redelivered. Durable drivers should claim with a visibility timeout (at-least-once); every
  receiver already tolerates duplicates.
- The memory driver arms only what this host scheduled and what it found at start. An entry
  another live host schedules into a shared store is armed there, not here; a durable driver's
  notification closes that.
