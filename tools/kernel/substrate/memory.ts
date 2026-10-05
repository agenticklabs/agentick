import { Context, type Log, type Metrics, type Tracer } from "../runtime/context.ts";
import type { Owner } from "../runtime/owner.ts";
import { MemoryBus } from "./bus.ts";
import { MemoryInbox } from "./inbox.ts";
import { MemoryJournal } from "./journal.ts";

export interface MemorySubstrate {
  readonly inbox: MemoryInbox;
  readonly journal: MemoryJournal;
  readonly bus: MemoryBus;
  readonly log: Log;
  readonly trace: Tracer;
  readonly metrics: Metrics;
}

export function memorySubstrate(): MemorySubstrate {
  return {
    inbox: new MemoryInbox(),
    journal: new MemoryJournal(),
    bus: new MemoryBus(),
    log: () => {},
    trace: { span: (_name, fn) => fn() },
    metrics: { histogram: () => {} },
  };
}

export function rootContext(owner: Owner, substrate = memorySubstrate()): Context {
  const { inbox: _inbox, ...fields } = substrate;
  return Context.root({ owner, ...fields });
}
