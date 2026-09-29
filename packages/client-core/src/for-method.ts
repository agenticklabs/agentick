import type {
  ClientMiddleware,
  ClientMiddlewareContext,
  WireMethod,
  WireParams,
  WireResult,
} from "@agentick/spec";

export type MethodMiddleware<M extends WireMethod> = (
  params: WireParams<M>,
  next: (params: WireParams<M>) => Promise<WireResult<M>>,
  ctx: ClientMiddlewareContext & { readonly method: M },
) => Promise<WireResult<M>>;

/**
 * A {@link ClientMiddleware} that runs only for `method`, with `params`, `next`
 * and the result typed from its `WireMethods` row. Every other method passes
 * straight through.
 *
 * @verifiedBy src/__tests__/for-method.spec.ts
 */
export function forMethod<M extends WireMethod>(
  method: M,
  middleware: MethodMiddleware<M>,
): ClientMiddleware {
  return (params, next, ctx) =>
    ctx.method === method
      ? middleware(
          params as WireParams<M>,
          next as (params: WireParams<M>) => Promise<WireResult<M>>,
          ctx as ClientMiddlewareContext & { readonly method: M },
        )
      : next(params);
}
