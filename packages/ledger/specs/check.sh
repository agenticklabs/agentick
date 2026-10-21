#!/bin/sh
# Every model that must pass, every reachability check, and every control, which must fail
# with its named violation. `sh check.sh --full` adds the runs too large for CI.
set -eu
cd "$(dirname "$0")"
VERSION=v1.7.4
SHA256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
JAR=tla2tools.jar
if [ ! -f "$JAR" ]; then
  curl -fsSL -o "$JAR" "https://github.com/tlaplus/tlaplus/releases/download/$VERSION/tla2tools.jar"
fi
echo "$SHA256  $JAR" | shasum -a 256 -c - >/dev/null

# 1.7.4's default MSBDiskFPSet intermittently throws "Division by zero" after a
# completed run; OffHeapDiskFPSet does not — but under liveness checking at the size of
# EngineTerminates (18M liveness states) the off-heap set dies with a blank RuntimeException
# and the default set passes, so `liveness` runs with the default set and a larger heap.
tlc() {
  lint_cfg "$1" "$2"
  java -Xmx"${TLC_HEAP:-8g}" -XX:+UseParallelGC \
    -Dtlc2.tool.fp.FPSet.impl="${TLC_FPSET:-tlc2.tool.fp.OffHeapDiskFPSet}" \
    -cp "$JAR" tlc2.TLC -workers auto -deadlock -cleanup -metadir states -config "$@"
}

# The module and every local module it extends, recursively.
closure() {
  echo "$1"
  for m in $(sed -n 's/^EXTENDS *//p' "$1" | tr ',' ' '); do
    if [ -f "$m.tla" ]; then closure "$m.tla"; fi
  done
}

# A config never pairs symmetry with liveness (TLC: unsound, and it reported a behaviour that
# satisfies Terminates as a violation), and every invariant, property and override it names is
# defined by the model or a module it extends.
lint_cfg() {
  if grep -q '^PROPERTIES' "$1" && grep -q '^SYMMETRY' "$1"; then
    echo "$1 declares SYMMETRY with PROPERTIES: liveness under symmetry is unsound" >&2
    exit 1
  fi
  defs=$(closure "$2")
  named="$(awk '/^(INVARIANTS|PROPERTIES)/ { f = 1; next } /^[A-Z]/ { f = 0 } f { print }' "$1") $(sed -n 's/.*<- *\([A-Za-z_][A-Za-z_0-9]*\).*/\1/p' "$1")"
  for name in $named; do
    # shellcheck disable=SC2086
    grep -qE "^$name *(\(|==)" $defs || { echo "$1 names $name, which $2 does not define" >&2; exit 1; }
  done
}
liveness() { TLC_FPSET=tlc2.tool.fp.MSBDiskFPSet TLC_HEAP=24g pass "$@"; }

pass() {
  echo "== $1 (must pass)"
  tlc "$1" "$2"
}

# Random simulation where the full state space is out of reach.
simulate() {
  echo "== $1 (must pass, simulated: $3 traces of depth $4)"
  tlc "$1" "$2" -simulate num="$3" -depth "$4"
}

fail() {
  echo "== $1 (must violate $3)"
  if tlc "$1" "$2" > states.control.out 2>&1; then
    cat states.control.out
    echo "the model cannot tell this defect apart" >&2
    exit 1
  fi
  grep -q "$4" states.control.out
  echo "violated $3 as expected"
}

# Must be violated: proof that the model reaches what its invariants talk about.
reach() {
  sed '/^INVARIANTS/,$d' "$1" > states.reach.cfg
  printf 'INVARIANTS\n  %s\n' "$3" >> states.reach.cfg
  fail states.reach.cfg "$2" "$3" "Invariant $3 is violated"
}

# --- The documents name what exists --------------------------------------------------------
# Every X.tla, X.cfg and "control `Name`" the pages cite must exist here.
for doc in ../DESIGN.md ../README.md README.md; do
  for file in $(grep -oE '`[A-Za-z]+\.(tla|cfg)`' "$doc" | tr -d '`' | sort -u); do
    [ -f "$file" ] || { echo "$doc names $file, which does not exist" >&2; exit 1; }
  done
done
for control in $(grep -oE 'control `[A-Za-z_]+`' ../DESIGN.md | sed 's/.*`\(.*\)`/\1/' | sort -u); do
  grep -q "^$control" ./*.tla || { echo "DESIGN.md names control $control, which no model defines" >&2; exit 1; }
done
for action in $(sed -n '/^Next ==/,/^$/p; /^EngineStep(e) ==/,/^$/p' EngineOverStore.tla | grep -oE '[A-Z][A-Za-z]+\(' | tr -d '(' | grep -v '^EngineStep$' | sort -u); do
  grep -q "\`$action\`" README.md || { echo "EngineOverStore.tla has action $action, which specs/README.md's table does not name" >&2; exit 1; }
done
echo "== the documents name what exists"

# The code's recorded runs (EngineTraces.tla) are behaviours of the engine model: the trace is
# accepted when TLC reaches its end, so `TraceNotAccepted` must be violated.
trace() {
  echo "== EngineTrace.cfg trace $1: $2 (must be accepted)"
  sed "s/TraceIndex = .*/TraceIndex = $1/" EngineTrace.cfg > states.trace.cfg
  if tlc states.trace.cfg EngineTrace.tla > states.trace.out 2>&1; then
    cat states.trace.out
    echo "the model has no behaviour for trace $1 ($2): the code took a transition the model forbids, or the model is too strict" >&2
    exit 1
  fi
  grep -q "Invariant TraceNotAccepted is violated" states.trace.out || { cat states.trace.out; exit 1; }
  echo "accepted"
}

# Runs the trace check must refuse (EngineTracesRejected.tla): if TLC reaches the end of one,
# the check is not looking.
reject() {
  echo "== EngineTrace.cfg rejected $1: $2 (must not be accepted)"
  sed -e "s/TraceIndex = .*/TraceIndex = $1/" -e "s/Suite <- Accepted/Suite <- Rejected/" EngineTrace.cfg > states.trace.cfg
  if tlc states.trace.cfg EngineTrace.tla > states.trace.out 2>&1; then
    echo "rejected"
  else
    cat states.trace.out
    echo "the trace check accepted run $1 ($2), which the model must refuse" >&2
    exit 1
  fi
}

# --- Ledger.tla: the contract -------------------------------------------------------------
pass LedgerSmall.cfg Ledger.tla
pass LedgerMedium.cfg Ledger.tla
pass LedgerTwoIds.cfg Ledger.tla
simulate LedgerThree.cfg Ledger.tla 3000 40
if [ "${1:-}" = "--full" ]; then pass Ledger.cfg Ledger.tla; fi
for witness in NeverSealed NeverArchived NeverReclaimed NeverReplayed NeverConflicts NeverRedacted; do
  reach LedgerSmall.cfg Ledger.tla "$witness"
done
reach LedgerReach.cfg Ledger.tla NeverArchivedResult
fail LedgerReplayByContent.cfg Ledger.tla FenceIdentity "Invariant FenceIdentity is violated"
fail LedgerAnyWithoutKey.cfg Ledger.tla AtMostOncePerWriteId "Invariant AtMostOncePerWriteId is violated"
fail LedgerReplayUnfencedOnly.cfg Ledger.tla NoFalseRefusal "Invariant NoFalseRefusal is violated"
fail LedgerSealHidesReplay.cfg Ledger.tla NoFalseRefusal "Invariant NoFalseRefusal is violated"
fail LedgerSealLastOnly.cfg Ledger.tla SealedIsFinal "Invariant SealedIsFinal is violated"
fail LedgerArchiveDeletes.cfg Ledger.tla PositionImmutable "Invariant PositionImmutable is violated"
fail LedgerArchiveRewrites.cfg Ledger.tla LogMatchesHist "Invariant LogMatchesHist is violated"
fail LedgerArchiveUnfenced.cfg Ledger.tla ArchiveIsCovered "Invariant ArchiveIsCovered is violated"
fail LedgerReclaimAnytime.cfg Ledger.tla AtMostOncePerWriteId "Invariant AtMostOncePerWriteId is violated"

# --- EngineOverStore.tla: the engine over the seam ----------------------------------------
pass EngineOverStore.cfg EngineOverStore.tla
pass EngineDefinite.cfg EngineOverStore.tla
pass EngineTerminatesSmoke.cfg EngineOverStore.tla
pass EngineRefinesLossy.cfg EngineRefines.tla
if [ "${1:-}" = "--full" ]; then
  pass EngineWide.cfg EngineOverStore.tla
  liveness EngineTerminates.cfg EngineOverStore.tla
fi
for witness in NeverReplayedFromReceipt NeverFailedOver NeverConflicts NeverAmbiguous NeverUnavailable NeverUnavailableAfterCommit NeverPrefixOk NeverStaleBelief; do
  reach EngineOverStore.cfg EngineOverStore.tla "$witness"
done
fail EngineCasOnNext.cfg EngineOverStore.tla ChainIntact "Invariant ChainIntact is violated"
fail EngineHeadOnly.cfg EngineOverStore.tla NoFalseConflict "Invariant NoFalseConflict is violated"
fail EngineSplitLoad.cfg EngineOverStore.tla NoFalseConflict "Invariant NoFalseConflict is violated"
fail EngineIgnoreReceipt.cfg EngineOverStore.tla OncePerWriteId "Invariant OncePerWriteId is violated"
fail EngineLoadFailureGivesUp.cfg EngineOverStore.tla TruthfulUnavailable "Invariant TruthfulUnavailable is violated"
fail EngineIgnorePrefix.cfg EngineOverStore.tla FenceRespectsBeliefWid "Invariant FenceRespectsBeliefWid is violated"
fail EngineUnsentLies.cfg EngineOverStore.tla TruthfulUnavailable "Invariant TruthfulUnavailable is violated"
n=1
for name in $(sed -n 's/^  \\\* trace [0-9]*: //p' EngineTraces.tla); do
  trace "$n" "$name"
  n=$((n + 1))
done
n=1
for name in $(sed -n 's/^  \\\* rejected [0-9]*: //p' EngineTracesRejected.tla); do
  reject "$n" "$name"
  n=$((n + 1))
done
fail EngineRefinesStrict.cfg EngineRefines.tla AbsStrict "of module AbstractLog is violated"

# --- FeedSequencer.tla: the feed ------------------------------------------------------------
pass FeedSequencer.cfg FeedSequencer.tla
fail FeedUnlocked.cfg FeedSequencer.tla PositionsDense "Invariant PositionsDense is violated"
fail FeedSnapshotEarly.cfg FeedSequencer.tla FeedOnce "Invariant FeedOnce is violated"
fail FeedDescending.cfg FeedSequencer.tla FeedKeepsStreamOrder "Invariant FeedKeepsStreamOrder is violated"
fail FeedLostBatch.cfg FeedSequencer.tla NoLostBatch "Invariant NoLostBatch is violated"
fail FeedAtCommit.cfg FeedSequencer.tla NoSkippedRead "Invariant NoSkippedRead is violated"
fail FeedByStreamFirst.cfg FeedSequencer.tla CausalOrder "Invariant CausalOrder is violated"
fail FeedTrimByTime.cfg FeedSequencer.tla NoSkippedRead "Invariant NoSkippedRead is violated"

# --- FeedFailover.tla: the feed across a lossy failover ---------------------------------------
pass FeedFailover.cfg FeedFailover.tla
for witness in NeverStale_ NeverReadAcrossFailover; do
  reach FeedFailover.cfg FeedFailover.tla "$witness"
done
fail FeedFailoverNoEpoch.cfg FeedFailover.tla Covered "Invariant Covered is violated"

# --- Forward.tla: exactly-once forwarding ---------------------------------------------------
pass Forward.cfg Forward.tla
for witness in NeverReclaimed NeverResumed; do
  reach Forward.cfg Forward.tla "$witness"
done
fail ForwardReclaimAnytime.cfg Forward.tla ForwardedOnce "Invariant ForwardedOnce is violated"

# --- Retention.tla: the idempotency window as a clock ------------------------------------------
pass Retention.cfg Retention.tla
for witness in NeverReclaimed NeverLanded; do
  reach Retention.cfg Retention.tla "$witness"
done
fail RetentionShort.cfg Retention.tla AtMostOnce "Invariant AtMostOnce is violated"

# --- WaitWake.tla: arm, then check ----------------------------------------------------------
pass WaitRegisterFirst.cfg WaitWake.tla
fail WaitCheckFirst.cfg WaitWake.tla Wakes "Temporal properties were violated"

# --- StepOnLog.tla: durable steps on a stream ------------------------------------------------
pass StepOnLog.cfg StepOnLog.tla
pass StepOnLogTwoAsks.cfg StepOnLog.tla
for witness in NeverCompleted NeverEffected NeverAnswered NeverInputRequired NeverOrphanable; do
  reach StepOnLog.cfg StepOnLog.tla "$witness"
done
fail StepOnLogNoFence.cfg StepOnLog.tla EffectAtMostOnce "Invariant EffectAtMostOnce is violated"
fail StepOnLogSkip.cfg StepOnLog.tla NeverSkipped "Invariant NeverSkipped is violated"
fail StepOnLogLossy.cfg StepOnLog.tla EffectAtMostOnce "Invariant EffectAtMostOnce is violated"

rm -f states.control.out states.reach.cfg states.trace.cfg states.trace.out
echo "all models checked"
