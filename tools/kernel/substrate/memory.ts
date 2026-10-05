import { Context, type Bus, type Log, type Metrics, type Tracer } from "../runtime/context.ts";
import type { Owner } from "../runtime/owner.ts";
import { MemoryJournal } from "./journal.ts";

export interface MemorySubstrate {
  readonly journal: MemoryJournal;
  readonly bus: Bus;
  readonly log: Log;
  readonly trace: Tracer;
  readonly metrics: Metrics;
}

export function memorySubstrate(): MemorySubstrate {
  return {
    journal: new MemoryJournal(),
    bus: { publish: () => {} },
    log: () => {},
    trace: { span: (_name, fn) => fn() },
    metrics: { histogram: () => {} },
  };
}

export function rootContext(owner: Owner, substrate = memorySubstrate()): Context {
  return Context.root({ owner, ...substrate });
}
