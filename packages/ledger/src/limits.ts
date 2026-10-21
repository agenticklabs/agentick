import type { Limits } from "./contract.js";

const KiB = 1024;
const MiB = 1024 * KiB;

/**
 * The portable floor: limits every store can honour — DynamoDB's 100-action transactions
 * and FoundationDB's value and transaction sizes included — so code written within them
 * runs on any store. Stream limits follow Temporal's history limits. A store may declare
 * more; a ledger's limits never shrink.
 */
export const DEFAULT_LIMITS: Limits = {
  entryBytes: 256 * KiB,
  batchEntries: 100,
  batchBytes: 1 * MiB,
  streamBytes: 50 * MiB,
  streamEntries: 50_000,
  streamBytesSoft: 10 * MiB,
  streamEntriesSoft: 10_000,
};
