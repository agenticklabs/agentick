import type { StreamName } from "./contract.js";

/**
 * Code-point order, which is UTF-8 byte order (Postgres `COLLATE "C"`, SQLite `BINARY`).
 * JavaScript's default sort orders UTF-16 code units, which puts U+E000–U+FFFF before the
 * astral plane; every store lists names in this order so a cursor moves between stores.
 */
export function compareStreamNames(a: StreamName, b: StreamName): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(j)!;
    if (x !== y) return x < y ? -1 : 1;
    i += x > 0xffff ? 2 : 1;
    j += y > 0xffff ? 2 : 1;
  }
  return a.length - i - (b.length - j);
}
