import { NOOP_METRICS, OFF_TRACE, type Observability } from "@agentick/spec";
import { Context } from "../runtime/context.ts";
import type { Owner } from "../runtime/owner.ts";
import { BusNode, busLog } from "./bus.ts";
import { MemoryInbox } from "./inbox.ts";
import { MemoryJournal } from "./journal.ts";

export interface MemorySubstrate {
  readonly inbox: MemoryInbox;
  readonly journal: MemoryJournal;
  /** The root of the bus tree. */
  readonly bus: BusNode;
  readonly trace: Observability["trace"];
  readonly metrics: Observability["metrics"];
}

export function memorySubstrate(): MemorySubstrate {
  return {
    inbox: new MemoryInbox(),
    journal: new MemoryJournal(),
    bus: new BusNode(""),
    trace: OFF_TRACE,
    metrics: NOOP_METRICS,
  };
}

export function rootContext(owner: Owner, substrate = memorySubstrate()): Context {
  const { inbox: _inbox, ...fields } = substrate;
  const address = owner.label;
  return Context.root({ ...fields, address, owner, log: busLog(fields.bus, address) });
}
