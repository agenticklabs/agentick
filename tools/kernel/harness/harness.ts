import type { Operation } from "../runtime/operation.ts";
import type { Owner } from "../runtime/owner.ts";
import {
  asMiddleware,
  procedure,
  runChain,
  type Guard,
  type Handler,
  type Middleware,
  type Procedure,
} from "../runtime/procedure.ts";
import type { Message, MemoryInbox } from "../substrate/inbox.ts";
import { InterceptorRegistry } from "./registry.ts";

export class UnknownOperation extends Error {
  override readonly name = "UnknownOperation";
  constructor(address: string, op: string) {
    super(`${address} does not answer ${op}`);
  }
}

export interface HarnessParent {
  readonly owner: Owner;
  readonly registry: InterceptorRegistry;
  readonly inbox: MemoryInbox;
}

export class Harness implements AsyncDisposable {
  readonly address: string;
  readonly owner: Owner;
  readonly registry: InterceptorRegistry;
  readonly #ops = new Map<string, Procedure<any, any>>();

  constructor(address: string, parent: HarnessParent) {
    this.address = address;
    this.owner = parent.owner.child(address);
    this.registry = parent.registry.child();
    this.owner.use(parent.inbox.open(address, (message) => this.#dispatch(message)));
  }

  define<I, O>(op: Operation<I, O>, handler: Handler<I, O>): Procedure<I, O> {
    const proc = procedure(op, handler).use((input, ctx, next) =>
      runChain(this.registry.chainFor(op.name), input, ctx, next),
    );
    this.#ops.set(op.name, proc);
    return proc;
  }

  use<I, O>(op: Operation<I, O>, middleware: Middleware<I, O>): this {
    this.registry.add(op.name, middleware);
    return this;
  }

  guard<I, O>(op: Operation<I, O>, guard: Guard<I>): this {
    return this.use(op, asMiddleware<I, O>(guard));
  }

  hook<I, O>(op: Operation<I, O>, middleware: Middleware<I, O>): this {
    return this.use(op, middleware);
  }

  #dispatch(message: Message): Promise<unknown> {
    const proc = this.#ops.get(message.op);
    if (!proc) throw new UnknownOperation(this.address, message.op);
    return proc(message.input, message.ctx);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.owner[Symbol.asyncDispose]();
  }
}
