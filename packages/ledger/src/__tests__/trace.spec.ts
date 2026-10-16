import { describe, expectTypeOf, it } from "vitest";

import type { AppendRequest, Ledger } from "../contract.js";
import { createLedger, type LedgerEvent } from "../engine.js";
import { memory } from "../memory.js";

interface Span {
  readonly traceId: string;
}

describe("the trace type", () => {
  it("is inferred from the observe sink and checked at append", () => {
    const spans: Span[] = [];
    const ledger = createLedger(memory(), {
      observe: (event: LedgerEvent<Span>) => void (event.trace && spans.push(event.trace)),
    });
    expectTypeOf(ledger).toEqualTypeOf<Ledger<Span>>();
    const seal: AppendRequest = { expect: "any", entries: [], writeId: "w", seal: true };
    const wrong = { trace: "t" };
    // @ts-expect-error a string is not a Span
    void ledger.append("s/a", seal, wrong);
    void ledger.append("s/a", seal, { trace: { traceId: "t" } });
    expectTypeOf(createLedger(memory())).toEqualTypeOf<Ledger<unknown>>();
  });
});
