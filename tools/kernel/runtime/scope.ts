import { busLog, type BusNode } from "../substrate/bus.ts";
import type { MemoryInbox } from "../substrate/inbox.ts";
import type { MemorySubstrate } from "../substrate/memory.ts";
import type { Journal } from "../substrate/journal.ts";
import { Context } from "./context.ts";
import { Owner } from "./owner.ts";
import { InterceptorRegistry } from "./registry.ts";

/** A node of the tree everything is placed in: its address, owner, context, chain and bus node. */
export class Scope implements AsyncDisposable {
  readonly address: string;
  readonly owner: Owner;
  readonly ctx: Context;
  readonly interceptors: InterceptorRegistry;
  readonly bus: BusNode;
  readonly journal: Journal;
  readonly inbox: MemoryInbox;

  private constructor(fields: Omit<Scope, "child" | typeof Symbol.asyncDispose>) {
    this.address = fields.address;
    this.owner = fields.owner;
    this.ctx = fields.ctx;
    this.interceptors = fields.interceptors;
    this.bus = fields.bus;
    this.journal = fields.journal;
    this.inbox = fields.inbox;
  }

  static root(spec: { address: string; owner: Owner; substrate: MemorySubstrate }): Scope {
    const { address, owner, substrate } = spec;
    const { inbox, journal, bus, ...signals } = substrate;
    return new Scope({
      address,
      owner,
      interceptors: new InterceptorRegistry(),
      bus,
      journal,
      inbox,
      ctx: Context.root({ ...signals, address, owner, journal, bus, log: busLog(bus, address) }),
    });
  }

  /** Closed with this scope, before its resources; `patch` derives the sub-scope's context. */
  child(label: string, patch: Partial<Context> = {}): Scope {
    const address = `${this.address}/${label}`;
    const options = { ...this.owner.options, parentSignal: this.owner.signal };
    const owner = this.owner.use(new Owner(address, options));
    const bus = owner.use(this.bus.attach(address));
    return new Scope({
      address,
      owner,
      interceptors: this.interceptors.extend(),
      bus,
      journal: this.journal,
      inbox: this.inbox,
      ctx: Context.derive(this.ctx, { ...patch, address, owner, bus, log: busLog(bus, address) }),
    });
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.owner[Symbol.asyncDispose]();
  }
}
