import type { Cursor, Ledger, Partition } from "../contract.js";
import type { Checkpoint } from "./read.js";

/** Checkpoints made rather than saved: where a reader may start. */
export const checkpoints = {
  /** The oldest retained position of every partition. */
  start: (): Checkpoint => ({}),

  /** After everything sequenced so far: a reader from here sees only what lands later. */
  async now(ledger: Ledger, options: { readonly partition?: Partition } = {}): Promise<Checkpoint> {
    const partitions =
      options.partition === undefined
        ? Array.from({ length: ledger.partitions }, (_, p) => p)
        : [options.partition];
    const out: Record<Partition, Cursor> = {};
    for (const partition of partitions) out[partition] = await ledger.end(partition);
    return out;
  },

  /** One checkpoint from several: for a partition named more than once, the last given wins. */
  merge: (...many: readonly Checkpoint[]): Checkpoint => Object.assign({}, ...many) as Checkpoint,
};
