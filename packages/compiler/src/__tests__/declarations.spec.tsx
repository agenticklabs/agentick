/** @jsxImportSource @agentick/compiler */
import { describe, expect, it, vi } from "vitest";
import type {
  AgentContext,
  AgentNodes,
  LifecycleCustom,
  LifecycleEvent,
  TreeHandlerCtx,
} from "@agentick/spec";
import { detachedInterceptorCtx } from "@agentick/runtime";

import { component } from "../component.js";
import { componentFrom, GuardToolDispatch, OnToolEnd, System } from "../components.js";
import {
  defineObserver,
  guardToolDispatch,
  onTickStart,
  onToolEnd,
  transformModelInput,
} from "../declarations.js";
import { functionCompiler, type FunctionCompilerHarness } from "../function/function-compiler.js";
import { system } from "../nodes.js";
import { fakeBridges } from "../testing/fake-bridges.js";
import { interceptorCommandTag } from "../tree-interceptors.js";

const toolEnd: LifecycleEvent = {
  kind: "tool-end",
  tickId: "t1",
  callId: "c1",
  name: "submit",
  outcome: "succeeded",
  durationMs: 1,
};

const tickStart: LifecycleEvent = {
  kind: "tick-start",
  tickId: "t1",
};

async function mounted(root: (ctx: AgentContext) => AgentNodes, bridges = fakeBridges()) {
  const compiler = functionCompiler()() as FunctionCompilerHarness;
  await compiler.mount({
    mountId: "m1",
    sessionId: "s1",
    element: root,
    bridges,
  });
  return {
    compiler,
    render: () =>
      compiler.renderTree({
        mountId: "m1",
        sessionId: "s1",
      }),
    dispatch: (event: LifecycleEvent, ctx = detachedInterceptorCtx({ sessionId: "s1" })) =>
      compiler.dispatchLifecycle({
        mountId: "m1",
        event,
        ctx,
      }),
    interceptors: (command: string) =>
      compiler.collectTreeInterceptors({
        mountId: "m1",
        command: interceptorCommandTag(command),
      }),
  };
}

describe("declared observers and interceptors", () => {
  it("a thousand renders leave one registration per declared position", async () => {
    const observed = vi.fn();
    const mount = await mounted(() => [
      system("s"),
      onToolEnd(observed),
      guardToolDispatch(() => "proceed"),
      transformModelInput((input, next) => next(input)),
    ]);
    for (let i = 0; i < 1000; i++) await mount.render();

    await mount.dispatch(toolEnd);
    expect(observed).toHaveBeenCalledTimes(1);
    expect(mount.interceptors("tool:dispatch")).toHaveLength(1);
    expect(mount.interceptors("model:generate")).toHaveLength(1);
    expect(mount.interceptors("model:generate_stream")).toHaveLength(1);
  });

  it("the handler that runs is the latest render's closure", async () => {
    const seen: number[] = [];
    let render = 0;
    const mount = await mounted(() => {
      const current = ++render;
      return onToolEnd(() => {
        seen.push(current);
      });
    });
    await mount.render();
    await mount.render();
    await mount.render();

    await mount.dispatch(toolEnd);
    expect(seen).toEqual([3]);
  });

  it("a declaration in a conditional branch observes only while the branch renders", async () => {
    const branch = vi.fn();
    const sibling = vi.fn();
    let reviewing = false;
    const mount = await mounted(() => [reviewing && onToolEnd(branch), onToolEnd(sibling)]);
    const renderAndDispatch = async () => {
      await mount.render();
      await mount.dispatch(toolEnd);
    };

    await renderAndDispatch();
    reviewing = true;
    await renderAndDispatch();
    reviewing = false;
    await renderAndDispatch();

    expect(branch).toHaveBeenCalledTimes(1);
    expect(sibling).toHaveBeenCalledTimes(3);
  });

  it("a render that fails registers nothing", async () => {
    const observed = vi.fn();
    const Broken = component(() => {
      throw new Error("render failed");
    });
    const mount = await mounted(() => [onToolEnd(observed), Broken()]);

    await expect(mount.render()).rejects.toThrow("render failed");
    await mount.dispatch(toolEnd);
    expect(observed).not.toHaveBeenCalled();
  });

  it("a tick-start declared mid-tick catches up once, as a React mount does", async () => {
    const observed = vi.fn();
    const mount = await mounted(() => onTickStart(observed));
    await mount.dispatch(tickStart);

    await mount.render();
    await mount.render();
    expect(observed).toHaveBeenCalledTimes(1);
  });

  it("agentick JSX declares through components", async () => {
    const observed = vi.fn();
    const mount = await mounted(() => (
      <>
        <System>s</System>
        <OnToolEnd handler={observed} />
        <GuardToolDispatch handler={() => "veto"} />
      </>
    ));
    await mount.render();

    await mount.dispatch(toolEnd);
    expect(observed).toHaveBeenCalledTimes(1);
    expect(mount.interceptors("tool:dispatch")).toHaveLength(1);
  });

  it("unmount releases every declaration", async () => {
    const mount = await mounted(() => guardToolDispatch(() => "veto"));
    await mount.render();

    await mount.compiler.unmount({ mountId: "m1" });
    expect(mount.interceptors("tool:dispatch")).toEqual([]);
  });

  it("an observer's ctx is the agent context at event time, merged with the operation's", async () => {
    const bridges = fakeBridges();
    const seen: TreeHandlerCtx[] = [];
    const mount = await mounted(() => onToolEnd((_call, ctx) => void seen.push(ctx)), bridges);
    await mount.render();

    await mount.dispatch(toolEnd, detachedInterceptorCtx({ sessionId: "s1", tickId: "t1" }));
    expect(seen[0]?.loop).toBe(bridges.loop);
    expect(seen[0]?.tickId).toBe("t1");
    expect(typeof seen[0]?.log).toBe("function");
  });

  it("an extension's custom kind gets a builder and a JSX component the same way", async () => {
    interface PhaseChanged extends LifecycleCustom {
      readonly kind: "app:ext:phase";
      readonly phase: string;
    }
    const onPhaseChanged = defineObserver<PhaseChanged>("app:ext:phase");
    const OnPhaseChanged = componentFrom(onPhaseChanged);
    const phases: string[] = [];
    const mount = await mounted(() => (
      <>
        {onPhaseChanged((event) => void phases.push(`fn:${event.phase}`))}
        <OnPhaseChanged
          handler={(event, ctx) => void phases.push(`jsx:${event.phase}:${ctx.tickId}`)}
        />
      </>
    ));
    await mount.render();

    await mount.dispatch(
      { kind: "app:ext:phase", phase: "review" },
      detachedInterceptorCtx({ tickId: "t1" }),
    );
    expect(phases).toEqual(["fn:review", "jsx:review:t1"]);
  });

  it("ctx.loop is the loop bridge", async () => {
    const bridges = fakeBridges();
    let loop: unknown;
    const mount = await mounted((ctx) => {
      loop = ctx.loop;
      return system("s");
    }, bridges);
    await mount.render();

    expect(loop).toBe(bridges.loop);
  });
});
