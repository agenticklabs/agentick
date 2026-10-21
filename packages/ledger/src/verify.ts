import {
  HASH_BYTES,
  LedgerCorrupt,
  LedgerIncompatible,
  type FeedPage,
  type Head,
  type Partition,
  type Seq,
  type StreamName,
  type WriteId,
} from "./contract.js";
import { FORMATS, genesis, type Hasher } from "./chain.js";
import { sameBytes } from "./head.js";
import type { LedgerStore, Loaded, StreamSlice } from "./store.js";

/**
 * Store answers are inputs too (DESIGN.md concern 7): each is parsed once at the seam, and
 * what the contract makes impossible is `LedgerCorrupt` there, never later in the chain.
 */
export interface Verifier {
  loaded(stream: StreamName, loaded: Loaded, writeId?: WriteId): Loaded;
  /** Positions, `dataHash` against `data`, and the chain from `prevHash` to the head. */
  slice(stream: StreamName, from: Seq, slice: StreamSlice): StreamSlice;
  /** `dataHash` against `data` for every entry; the chain is per stream and is `read`'s. */
  page(partition: Partition, page: FeedPage): FeedPage;
}

export function verifier(store: LedgerStore, hash: Hasher): Verifier {
  const head = (stream: StreamName, head: Head, epoch: number): void => {
    if (
      !Number.isSafeInteger(head.next) ||
      !Number.isSafeInteger(head.lowWater) ||
      head.lowWater < 0 ||
      head.lowWater > head.next ||
      !Number.isFinite(head.bytes) ||
      head.bytes < 0 ||
      head.lastHash.length !== HASH_BYTES ||
      head.anchor.length !== HASH_BYTES ||
      typeof head.sealed !== "boolean"
    ) {
      throw new LedgerCorrupt(`${stream}: the store returned an impossible head`, {
        stream,
        epoch,
      });
    }
    if (!store.guarantees.formats.reads.includes(head.format) || !FORMATS.has(head.format)) {
      throw new LedgerIncompatible(
        `${stream}: stream format ${head.format} is not one this ledger reads`,
        { stream, epoch },
      );
    }
  };

  return {
    loaded(stream, loaded, writeId) {
      const corrupt = (what: string) =>
        new LedgerCorrupt(`${stream}: the store returned ${what}`, {
          stream,
          writeId,
          epoch: loaded.epoch,
        });
      if (!Number.isSafeInteger(loaded.epoch) || loaded.epoch < 0) {
        throw corrupt("an impossible epoch");
      }
      if (loaded.head !== null) head(stream, loaded.head, loaded.epoch);
      const { receipt } = loaded;
      if (receipt !== null) {
        if (
          loaded.head === null ||
          receipt.writeId !== writeId ||
          !Number.isSafeInteger(receipt.first) ||
          !Number.isSafeInteger(receipt.last) ||
          receipt.first < 0 ||
          receipt.last < receipt.first ||
          receipt.last >= loaded.head.next ||
          receipt.prevHash.length !== HASH_BYTES ||
          receipt.lastHash.length !== HASH_BYTES ||
          receipt.digest.length !== HASH_BYTES ||
          !FORMATS.has(receipt.format)
        ) {
          throw corrupt("a receipt its head contradicts");
        }
      }
      return loaded;
    },

    slice(stream, from, slice) {
      const corrupt = (what: string) =>
        new LedgerCorrupt(`${stream}: the store returned ${what}`, { stream, epoch: slice.epoch });
      if (!Number.isSafeInteger(slice.epoch) || slice.epoch < 0) {
        throw corrupt("an impossible epoch");
      }
      const { entries } = slice;
      if (slice.head !== null) head(stream, slice.head, slice.epoch);
      if (slice.head && from < slice.head.lowWater) return slice;
      if (slice.prevHash.length !== HASH_BYTES) throw corrupt("an impossible predecessor hash");
      const end = slice.head?.next ?? 0;
      if (slice.head === null && entries.length > 0) {
        throw corrupt("entries for a stream without a head");
      }
      const format = slice.head ? FORMATS.get(slice.head.format)! : undefined;
      let prev = from === 0 ? genesis() : slice.prevHash;
      if (slice.head && from === slice.head.lowWater && from > 0) prev = slice.head.anchor;
      entries.forEach((entry, i) => {
        if (entry.stream !== stream || entry.seq !== from + i || entry.seq >= end) {
          throw corrupt(`entry ${entry.stream}#${entry.seq} for position ${from + i}`);
        }
        if (entry.format !== slice.head!.format) {
          throw corrupt(`entry #${entry.seq} in another format`);
        }
        if (entry.dataHash.length !== HASH_BYTES || entry.hash.length !== HASH_BYTES) {
          throw corrupt(`entry #${entry.seq} with an impossible hash`);
        }
        if (entry.data !== null && !sameBytes(hash(entry.data), entry.dataHash)) {
          throw corrupt(`entry #${entry.seq} whose data does not match its hash`);
        }
        const metaHash = entry.meta && hash(entry.meta);
        const expected = format!.chain(
          hash,
          prev,
          entry.seq,
          format!.frameDigest(hash, { ...entry, metaHash }),
        );
        if (!sameBytes(expected, entry.hash)) {
          throw corrupt(`entry #${entry.seq} that breaks the chain`);
        }
        prev = entry.hash;
      });
      if (
        slice.head &&
        from + entries.length === slice.head.next &&
        entries.length > 0 &&
        !sameBytes(prev, slice.head.lastHash)
      ) {
        throw corrupt("a head whose hash does not end its chain");
      }
      return slice;
    },

    page(partition, page) {
      if (page.kind !== "entries") return page;
      for (const entry of page.entries) {
        if (entry.dataHash.length !== HASH_BYTES || entry.hash.length !== HASH_BYTES) {
          throw new LedgerCorrupt(
            `${entry.stream}#${entry.seq}: the feed returned an entry with an impossible hash`,
            { stream: entry.stream, partition },
          );
        }
        if (entry.data !== null && !sameBytes(hash(entry.data), entry.dataHash)) {
          throw new LedgerCorrupt(
            `${entry.stream}#${entry.seq}: the feed returned data that does not match its hash`,
            { stream: entry.stream, partition },
          );
        }
      }
      return page;
    },
  };
}
