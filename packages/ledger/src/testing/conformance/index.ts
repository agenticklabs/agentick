import { describe } from "vitest";

import type { Ledger } from "../../contract.js";
import { createLedger } from "../../engine.js";
import { runLedgerStoreSeamConformance } from "../seam.js";
import type { MakeStore } from "../shared.js";
import { appendSection } from "./append.js";
import { runClockedConformance } from "./clocked.js";
import { feedSection } from "./feed.js";
import { harness } from "./harness.js";
import { lifecycleSection } from "./lifecycle.js";
import { streamSection } from "./stream.js";

/**
 * Every store must pass this: the seam directly, the contract through the engine, and the
 * clocked obligations — retention, reclaim, trim, limits — with the clock the suite supplies.
 */
export function runLedgerStoreConformance(label: string, makeStore: MakeStore): void {
  runLedgerStoreSeamConformance(label, makeStore);
  runLedgerConformance(label, async () =>
    createLedger(
      await makeStore({ partitions: 4, now: Date.now, retention: Number.POSITIVE_INFINITY }),
    ),
  );
  runClockedConformance(label, makeStore);
}

/** The contract, for any `Ledger`, organised by the contract's sections. */
export function runLedgerConformance(
  label: string,
  makeLedger: () => Ledger | Promise<Ledger>,
): void {
  describe(`${label}: ledger conformance`, () => {
    const h = harness(makeLedger);
    appendSection(h);
    streamSection(h);
    feedSection(h);
    lifecycleSection(h);
  });
}
