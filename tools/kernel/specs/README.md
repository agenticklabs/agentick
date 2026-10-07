# specs

TLA+ models of the kernel, checked with TLC.

```sh
sh specs/check.sh   # or: pnpm tla
```

`check.sh` downloads `tla2tools.jar` **v1.7.4** (SHA-256
`936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`) from the
tlaplus GitHub releases on first run, verifies it, and runs every model. The jar is
git-ignored. Requires Java 11+.

## Owner.tla

`runtime/owner.ts` as a state machine: three owners, at most two in-flight units each.
Close is abort (the whole open subtree, synchronously) → wait for in-flight work, or
abandon it when grace expires → close children → release resources. A close already
under way is joined, never restarted. In-flight work settles only when it chooses to:
`Settle` has no fairness, so the model covers work that ignores its signal.

| config                   | topology                   | expected                         |
| ------------------------ | -------------------------- | -------------------------------- |
| `Owner.cfg`              | chain 1 ← 2 ← 3            | pass                             |
| `OwnerSiblings.cfg`      | 1 ← 2, 1 ← 3               | pass                             |
| `OwnerSkipsWait.cfg`     | chain, close skips wait    | violates `NoReleaseWithLiveWork` |
| `OwnerInfiniteGrace.cfg` | chain, `graceMs: Infinity` | violates `CloseCompletes`        |

| property                  | kind      | claim                                                                    |
| ------------------------- | --------- | ------------------------------------------------------------------------ |
| `NoReleaseWithLiveWork`   | invariant | nothing is released while its owner has un-abandoned in-flight work      |
| `ChildrenBeforeResources` | invariant | an owner's resources are released only after every child is released     |
| `NothingOutlivesItsOwner` | invariant | a released owner has no open descendant and no descendant in-flight work |
| `ClosingImpliesAborted`   | invariant | a closing owner's signal is aborted                                      |
| `NoWorkStartsAfterAbort`  | action    | in-flight work only starts on an un-aborted owner                        |
| `CloseCompletes`          | liveness  | every close that starts finishes (with finite grace)                     |

Not modelled: the LIFO order among siblings and among resources (`AsyncDisposableStack`
guarantees it; the unit tests assert it), and abandoned work touching released
resources, which is the stated cost of a finite grace.

## Step.tla

`loop/step.ts`, `loop/asks.ts` and `host/lease.ts` as a state machine: two hosts, one execution
of three steps (`effect` is non-rerunnable, `ask` waits for an answer). A host claims (read, then a
conditional write installing its lease), drives from the copy it read, and commits every change
with a conditional write; a write that does not land aborts the drive. A lease may expire at any
moment and any host may crash at any point. Answers arrive either at the lingering drive (under
its lease) or at another host (under a claim of its own). `Cas` is what the conditional write
compares.

| config                 | steps               | `Cas`        | expected                    |
| ---------------------- | ------------------- | ------------ | --------------------------- |
| `Step.cfg`             | effect, ask, effect | `"revision"` | pass                        |
| `StepTwoAsks.cfg`      | ask, effect, ask    | `"revision"` | pass                        |
| `StepNoCas.cfg`        | effect, ask, effect | `"none"`     | violates `EffectAtMostOnce` |
| `StepLeaseOnlyCas.cfg` | effect, ask, effect | `"lease"`    | violates `EffectAtMostOnce` |

| property               | kind      | claim                                                              |
| ---------------------- | --------- | ------------------------------------------------------------------ |
| `EffectAtMostOnce`     | invariant | a non-rerunnable effect runs at most once across hosts and crashes |
| `NeverSkipped`         | invariant | a completed execution has every step committed                     |
| `OneWriter`            | invariant | at most one active host's write can land: the lease holder's       |
| `StaleCommitsRejected` | invariant | no write lands from a host whose lease was replaced after it read  |
| `AnswerAcceptedOnce`   | invariant | an ask accepts one answer                                          |
| `AnswerDurable`        | invariant | an accepted answer is never overwritten                            |

The lease-only control is why `ExecutionStore.putIf` compares a revision. Its counterexample:
A's lease expires; B reads the record; A commits `started` and runs the effect; B's claim still
matches the unchanged lease value, lands, and writes back B's snapshot, in which the step never
started; B runs the effect again.

Not modelled: the scheduler (a lost or early delivery only delays a claim; every receiver
re-checks the record), the linger timer (`LingerExpires` may fire at any time), heartbeat
renewal (expiry is already arbitrary), and the answerer's release as a second write (merged into
its commit). No liveness: with crashes at any point there is no progress guarantee to check.
