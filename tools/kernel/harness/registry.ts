import type { Middleware } from "../runtime/procedure.ts";

type AnyMiddleware = Middleware<any, any>;

/** Interceptors by operation name; a child's chain runs inside its parent's (app-outer). */
export class InterceptorRegistry {
  readonly #parent: InterceptorRegistry | undefined;
  readonly #byOp = new Map<string, AnyMiddleware[]>();

  constructor(parent?: InterceptorRegistry) {
    this.#parent = parent;
  }

  child(): InterceptorRegistry {
    return new InterceptorRegistry(this);
  }

  add(opName: string, middleware: AnyMiddleware): void {
    this.#byOp.set(opName, [...(this.#byOp.get(opName) ?? []), middleware]);
  }

  chainFor(opName: string): AnyMiddleware[] {
    return [...(this.#parent?.chainFor(opName) ?? []), ...(this.#byOp.get(opName) ?? [])];
  }
}
