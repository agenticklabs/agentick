import { AgentickError, registerAgentickError } from "../runtime/errors.ts";
import type { Operation } from "../runtime/operation.ts";
import {
  asMiddleware,
  procedure,
  runChain,
  type Guard,
  type Handler,
  type Middleware,
  type Procedure,
} from "../runtime/procedure.ts";
import type { Scope } from "../runtime/scope.ts";
import type { Message } from "../substrate/inbox.ts";

export class UnknownOperation extends AgentickError {
  readonly _tag = "UnknownOperation" as const;
  readonly address: string;
  readonly op: string;
  constructor(args: { readonly address: string; readonly op: string }) {
    super(`${args.address} does not answer ${args.op}`);
    this.address = args.address;
    this.op = args.op;
  }
}
registerAgentickError("UnknownOperation", UnknownOperation);

export type HarnessErrorChannel = UnknownOperation;

/** Operations answered at the scope's address, under the scope's owner and interceptors. */
export class Harness implements AsyncDisposable {
  readonly scope: Scope;
  readonly #ops = new Map<string, Procedure<any, any, unknown>>();

  constructor(scope: Scope) {
    this.scope = scope;
    scope.owner.use(scope.inbox.open(scope.address, (message) => this.#dispatch(message)));
  }

  define<I, O, E>(op: Operation<I, O, E>, handler: Handler<I, O>): Procedure<I, O, E> {
    const proc = procedure(op, handler).use((input, ctx, next) =>
      runChain(this.scope.interceptors.chainFor(op.name), input, ctx, next),
    );
    this.#ops.set(op.name, proc);
    return proc;
  }

  use<I, O, E>(op: Operation<I, O, E>, middleware: Middleware<I, O>): this {
    this.scope.interceptors.add(op.name, middleware);
    return this;
  }

  guard<I, O, E>(op: Operation<I, O, E>, guard: Guard<I>): this {
    return this.use(op, asMiddleware<I, O>(guard));
  }

  hook<I, O, E>(op: Operation<I, O, E>, middleware: Middleware<I, O>): this {
    return this.use(op, middleware);
  }

  #dispatch(message: Message): Promise<unknown> {
    const proc = this.#ops.get(message.op);
    if (!proc) throw new UnknownOperation({ address: this.scope.address, op: message.op });
    return proc(message.input, message.ctx);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.scope[Symbol.asyncDispose]();
  }
}
