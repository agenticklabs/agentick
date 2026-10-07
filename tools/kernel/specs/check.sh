#!/bin/sh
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
# completed run; OffHeapDiskFPSet does not.
tlc() {
  java -XX:+UseParallelGC -Dtlc2.tool.fp.FPSet.impl=tlc2.tool.fp.OffHeapDiskFPSet \
    -cp "$JAR" tlc2.TLC -workers auto -deadlock -cleanup -metadir states -config "$1" "${2:-Owner.tla}"
}

for cfg in Owner.cfg OwnerSiblings.cfg; do
  echo "== $cfg (must pass)"
  tlc "$cfg"
done

echo "== OwnerSkipsWait.cfg (negative control: must violate NoReleaseWithLiveWork)"
if tlc OwnerSkipsWait.cfg > states.negative.out 2>&1; then
  cat states.negative.out
  echo "negative control passed; the model cannot tell a close that skips the wait" >&2
  exit 1
fi
grep -q "Invariant NoReleaseWithLiveWork is violated" states.negative.out
echo "negative control violated NoReleaseWithLiveWork as expected"

echo "== OwnerInfiniteGrace.cfg (negative control: must violate CloseCompletes)"
if tlc OwnerInfiniteGrace.cfg > states.negative.out 2>&1; then
  cat states.negative.out
  echo "negative control passed; the model cannot tell an unbounded wait" >&2
  exit 1
fi
grep -q "Temporal properties were violated" states.negative.out
echo "negative control violated CloseCompletes as expected"

for cfg in Step.cfg StepTwoAsks.cfg; do
  echo "== $cfg (must pass)"
  tlc "$cfg" Step.tla
done

for cfg in StepNoCas.cfg StepLeaseOnlyCas.cfg; do
  echo "== $cfg (negative control: must violate EffectAtMostOnce)"
  if tlc "$cfg" Step.tla > states.negative.out 2>&1; then
    cat states.negative.out
    echo "negative control passed; the model cannot tell a missing fence" >&2
    exit 1
  fi
  grep -q "Invariant EffectAtMostOnce is violated" states.negative.out
  echo "negative control violated EffectAtMostOnce as expected"
done
rm -f states.negative.out
