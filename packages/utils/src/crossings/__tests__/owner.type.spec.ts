import type { Effect, Layer, Runtime, Scope, Stream } from "effect";
import { describe, expectTypeOf, it } from "vitest";
import {
  createOwner,
  fromPromise,
  type Carry,
  type Forked,
  type Owner,
  type Result,
} from "@agentick/utils/crossings";
import type { Greeting } from "./harness.js";

class Typed {
  readonly _tag = "Typed";
}
class Other {
  readonly _tag = "Other";
}

type Needs<S> = Effect.Effect<number, Typed, S>;

describe("Owner types", () => {
  it("run returns Promise<A>; runResult keeps E", () => {
    function returns(owner: Owner<Greeting>, effect: Needs<Greeting>) {
      expectTypeOf(owner.run(effect)).toEqualTypeOf<Promise<number>>();
      expectTypeOf(owner.runResult(effect)).toEqualTypeOf<Promise<Result<number, Typed>>>();
    }
    expectTypeOf(returns).toBeFunction();
  });

  it("an effect needing a service outside R is a compile error on run, fork and iterate", () => {
    function misuse(
      owner: Owner<Greeting>,
      effect: Needs<Other>,
      stream: Stream.Stream<1, never, Other>,
    ) {
      // @ts-expect-error Other is not provided by the owner
      void owner.run(effect);
      // @ts-expect-error Other is not provided by the owner
      owner.fork(effect);
      // @ts-expect-error Other is not provided by the owner
      owner.iterate(stream);
      // @ts-expect-error Other is not provided by the owner
      owner.readable(stream);
    }
    expectTypeOf(misuse).toBeFunction();
  });

  it("acquire accepts Scope in the requirements; run does not", () => {
    function scoped(owner: Owner<Greeting>, effect: Needs<Greeting | Scope.Scope>) {
      expectTypeOf(owner.acquire(effect)).toEqualTypeOf<Promise<number>>();
      // @ts-expect-error run has no Scope to give
      void owner.run(effect);
    }
    expectTypeOf(scoped).toBeFunction();
  });

  it("Owner is AsyncDisposable", () => {
    expectTypeOf<Owner>().toExtend<AsyncDisposable>();
    async function disposes(open: () => Promise<Owner>) {
      await using owner = await open();
      expectTypeOf(owner.state).toEqualTypeOf<"open" | "closing" | "closed">();
    }
    expectTypeOf(disposes).toBeFunction();
  });

  it("without a carry, the context option is unavailable", () => {
    function noCarry(owner: Owner<Greeting>, effect: Needs<Greeting>) {
      // @ts-expect-error no carry: context can't be passed
      void owner.run(effect, { context: "op" });
      // @ts-expect-error no carry: context can't be passed
      owner.fork(effect, { context: "op" });
    }
    expectTypeOf(noCarry).toBeFunction();
  });

  it("with a carry, context is typed as C in run, runResult, fork and the fromPromise callback", () => {
    function withCarry(
      owner: Owner<Greeting, string>,
      effect: Needs<Greeting>,
      carry: Carry<string>,
      stream: Stream.Stream<1, never, Greeting>,
    ) {
      void owner.run(effect, { context: "op" });
      void owner.runResult(effect, { context: "op" });
      owner.fork(effect, { context: "op" });
      owner.iterate(stream, { context: "op" });
      owner.readable(stream, { context: "op" });
      // @ts-expect-error the context is a string
      owner.iterate(stream, { context: 1 });
      // @ts-expect-error the context is a string
      void owner.run(effect, { context: 1 });
      fromPromise(async (_signal, context) => {
        expectTypeOf(context).toEqualTypeOf<string>();
      }, carry);
    }
    expectTypeOf(withCarry).toBeFunction();
  });

  it("fork returns a handle typed by the effect; whenClosed is a Promise<void>", () => {
    function forks(owner: Owner<Greeting>, effect: Needs<Greeting>) {
      expectTypeOf(owner.fork(effect)).toEqualTypeOf<Forked<number, Typed>>();
      expectTypeOf(owner.fork(effect).whenDone()).toEqualTypeOf<Promise<Result<number, Typed>>>();
      expectTypeOf(owner.whenClosed()).toEqualTypeOf<Promise<void>>();
    }
    expectTypeOf(forks).toBeFunction();
  });

  it("createOwner takes a layer or a shared runtime, not both; a runtime owner is synchronous", () => {
    function options(layer: Layer.Layer<Greeting>, runtime: Runtime.Runtime<Greeting>) {
      expectTypeOf(createOwner({ layer })).toEqualTypeOf<Promise<Owner<Greeting, never>>>();
      expectTypeOf(createOwner({ runtime })).toEqualTypeOf<Owner<Greeting, never>>();
      // @ts-expect-error a layer or a runtime
      void createOwner({ layer, runtime });
    }
    expectTypeOf(options).toBeFunction();
  });
});
