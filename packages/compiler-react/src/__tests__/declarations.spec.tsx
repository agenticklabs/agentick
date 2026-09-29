import React from "react";
import { describe, expect, expectTypeOf, it } from "vitest";
import { defineObserver, fakeBridges } from "@agentick/compiler";
import {
  detachedInterceptorCtx,
  LocalEventBus,
  LocalInbox,
  MemoryJournal,
} from "@agentick/runtime";
import type {
  DispatchInput,
  DispatchResult,
  LifecycleCustom,
  LifecycleEvent,
  LifecycleToolEnd,
  TreeHandlerCtx,
} from "@agentick/spec";

import { CompilerHarness } from "../harness/compiler-harness.js";
import {
  componentFrom,
  hookFrom,
  OnToolEnd,
  useGuardToolDispatch,
  useOnToolEnd,
} from "../react/declarations.js";
import { flush } from "../testing/flush.js";

async function mounted(element: React.ReactElement) {
  const harness = new CompilerHarness(
    "h",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
  );
  await harness.ready;
  await harness.mount({
    mountId: "m1",
    sessionId: "s1",
    element,
    bridges: fakeBridges(),
  });
  await flush();
  return (event: LifecycleEvent) =>
    harness.dispatchLifecycle({
      mountId: "m1",
      event,
      ctx: detachedInterceptorCtx({ tickId: "t1" }),
    });
}

describe("hookFrom / componentFrom", () => {
  it("the generated hooks carry the builder's exact handler types", () => {
    expectTypeOf(useOnToolEnd)
      .parameter(0)
      .parameters.toEqualTypeOf<[LifecycleToolEnd, TreeHandlerCtx]>();
    expectTypeOf(useGuardToolDispatch)
      .parameter(0)
      .parameters.toEqualTypeOf<[DispatchInput, TreeHandlerCtx]>();
    expectTypeOf(useGuardToolDispatch)
      .parameter(0)
      .returns.extract<{
        readonly replace: DispatchResult;
      }>()
      .not.toBeNever();
  });

  it("<OnToolEnd> observes with the event-time ctx, like useOnToolEnd", async () => {
    const seen: string[] = [];
    function Agent() {
      useOnToolEnd((call, ctx) => void seen.push(`hook:${call.outcome}:${ctx.tickId}`));
      return (
        <OnToolEnd
          handler={(call, ctx) => void seen.push(`component:${call.outcome}:${ctx.tickId}`)}
        />
      );
    }
    const dispatch = await mounted(<Agent />);

    await dispatch({
      kind: "tool-end",
      tickId: "t1",
      callId: "c1",
      name: "submit",
      outcome: "vetoed",
      durationMs: 0,
    });
    expect(seen.sort()).toEqual(["component:vetoed:t1", "hook:vetoed:t1"]);
  });

  it("an extension's custom kind gets a hook and a component the same way", async () => {
    interface PhaseChanged extends LifecycleCustom {
      readonly kind: "app:ext:phase";
      readonly phase: string;
    }
    const onPhaseChanged = defineObserver<PhaseChanged>("app:ext:phase");
    const useOnPhaseChanged = hookFrom(onPhaseChanged);
    const OnPhaseChanged = componentFrom(onPhaseChanged);
    const phases: string[] = [];
    function Agent() {
      useOnPhaseChanged((event) => void phases.push(`hook:${event.phase}`));
      return (
        <OnPhaseChanged handler={(event, ctx) => void phases.push(`component:${ctx.tickId}`)} />
      );
    }
    const dispatch = await mounted(<Agent />);

    await dispatch({ kind: "app:ext:phase", phase: "review" });
    expect(phases.sort()).toEqual(["component:t1", "hook:review"]);
  });
});
