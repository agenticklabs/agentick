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
