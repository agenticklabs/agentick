import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Effect, Exit } from "effect";
import { createLedger, memory, type Ledger } from "@agentick/ledger";
import { sqlite } from "@agentick/ledger/sqlite";
import { createOperationRunner, LocalEventBus, type OperationRunner } from "@agentick/runtime";
import {
  DEFAULT_JOURNALING_POLICY,
  WriteFailed,
  type Operation,
  type ProtocolEvent,
} from "@agentick/spec";
import { createLedgerJournal } from "../index.js";

function runnerOver(ledger: Ledger): OperationRunner {
  return createOperationRunner({
    surface: "tool",
    principal: undefined,
    parentScope: undefined,
    journal: createLedgerJournal(ledger),
    bus: new LocalEventBus(),
    policy: DEFAULT_JOURNALING_POLICY,
    interceptors: () => [],
    spanAttributes: () => ({}),
  });
}

function dispatch(callId: string, memoized = true): Operation<{ readonly x: number }, number> {
  return {
    opId: `tool:dispatch:${callId}`,
    memoized,
    surface: "tool",
    name: "tool:command:dispatch",
    scope: { sessionId: "s1", executionId: "e1" },
    input: { x: 1 },
  };
}

describe("LedgerJournal — a memoized operation is a durable claim", () => {
  it("replays from another runner over the same store, without running the body", async () => {
    const ledger = createLedger(memory({ partitions: 1 }));
    const first = runnerOver(ledger);
    let runs = 0;
    const body = () =>
      Effect.sync(() => {
        runs += 1;
        return 7;
      });
    expect(await Effect.runPromise(first.runOperation(dispatch("c1"), body))).toBe(7);
    expect(runs).toBe(1);

    const second = runnerOver(ledger);
    expect(await Effect.runPromise(second.runOperation(dispatch("c1"), body))).toBe(7);
    expect(runs).toBe(1);
  });

  it("the terminal seals the operation's stream: requested, terminal, seal", async () => {
    const ledger = createLedger(memory({ partitions: 1 }));
    await Effect.runPromise(
      runnerOver(ledger).runOperation(dispatch("c2"), () => Effect.succeed(1)),
    );
    const info = await ledger.info("op/tool:dispatch:c2");
    expect(info).toMatchObject({ sealed: true, next: 3 });
  });

  it("an operation that is not memoized leaves nothing in the ledger", async () => {
    const ledger = createLedger(memory({ partitions: 1 }));
    await Effect.runPromise(
      runnerOver(ledger).runOperation(dispatch("c3", false), () => Effect.succeed(1)),
    );
    expect(await ledger.info("op/tool:dispatch:c3")).toBeNull();
    expect(await ledger.info("journal/events")).toBeNull();
  });

  it("a payload that is not JSON fails the append loudly", async () => {
    const journal = createLedgerJournal(createLedger(memory({ partitions: 1 })));
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const event: ProtocolEvent = {
      id: "x",
      opId: "tool:dispatch:c4",
      surface: "tool",
      name: "tool:command:dispatch",
      phase: "terminal",
      outcome: "succeeded",
      timestamp: Date.now(),
      scope: {},
      payload: { result: cyclic },
    };
    const exit = await Effect.runPromiseExit(journal.append(event));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit) && exit.cause._tag === "Fail") {
      expect(exit.cause.error).toBeInstanceOf(WriteFailed);
    }
  });
});

describe("LedgerJournal — the memo outlives the process", () => {
  const dir = mkdtempSync(join(tmpdir(), "journal-ledger-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("a terminal written through one SQLite handle is found through the next", async () => {
    const path = join(dir, "journal.sqlite");
    const first = createLedger(sqlite(path, { sweepIntervalMs: 0 }));
    await Effect.runPromise(
      runnerOver(first).runOperation(dispatch("c5"), () => Effect.succeed(42)),
    );
    await first[Symbol.asyncDispose]();

    const second = createLedger(sqlite(path, { sweepIntervalMs: 0 }));
    const journal = createLedgerJournal(second, { ownsLedger: true });
    const found = await Effect.runPromise(journal.lookupTerminal("tool:dispatch:c5"));
    expect(found).toEqual({ some: true, value: { outcome: "succeeded", result: 42 } });
    await journal.close();
  });
});
