import { describe, expect, it } from "vitest";
import type { AgentContext, HookBridges, PlacementSource } from "@agentick/spec";
import { deferred, element, MissingNodeKey, RenderFailed, UnsupportedRoot } from "@agentick/spec";

import { detachedInterceptorCtx } from "@agentick/runtime";

import { assembleAgentContext, assembleHandlerCtx } from "../agent-context.js";
import { createRenderPass } from "../render-pass.js";
import { collect } from "../collect/collect.js";
import { createBuiltInRegistry } from "../collect/contributors/built-ins.js";
import { component } from "../component.js";
import { functionCompiler } from "../function/function-compiler.js";
import { rootScope } from "../host/host-context.js";
import { isElementInstance, isTextInstance, type HostInstance } from "../host/host-instance.js";
import { materialize, PositionTable } from "../materialize.js";
import { messages, section, system } from "../nodes.js";
import { unplacedContent } from "../placement.js";
import { fakeBridges } from "../testing/fake-bridges.js";

const ctx = assembleAgentContext(fakeBridges(), {});

function shape(instance: HostInstance): unknown {
  if (isTextInstance(instance)) return instance.text;
  return {
    type: instance.type,
    children: instance.children.map(shape),
  };
}

describe("materialize", () => {
  it("flattens arrays, drops falsy nodes and renders numbers as text", () => {
    const { roots, diagnostics } = materialize(
      [system("a", [null, undefined, false, ["b", 2]]), ""],
      ctx,
      new PositionTable(),
      rootScope,
      "m",
    );
    expect(diagnostics).toEqual([]);
    expect(roots.map(shape)).toEqual([
      {
        type: "message",
        children: ["a", "b", "2"],
      },
    ]);
    const message = roots[0]!;
    expect(isElementInstance(message) && message.children.every((c) => c.parent === message)).toBe(
      true,
    );
  });

  it("reports a React element as INVALID_NODE naming agentick/react, and drops it", () => {
    const reactElement = {
      $$typeof: Symbol.for("react.transitional.element"),
      type: "div",
      props: {},
    };
    const { roots, diagnostics } = materialize(
      [reactElement as never, "kept"],
      ctx,
      new PositionTable(),
      rootScope,
      "m",
    );
    expect(roots.map(shape)).toEqual(["kept"]);
    expect(diagnostics).toMatchObject([
      {
        severity: "error",
        code: "INVALID_NODE",
      },
    ]);
    expect(diagnostics[0]!.message).toContain(
      "use `agentick/react`, or add `/** @jsxImportSource agentick */`",
    );
  });

  it("resolves deferred nodes with the render's ctx and records their keys", () => {
    const seen: AgentContext[] = [];
    const node = deferred(
      "probe",
      (c) => {
        seen.push(c);
        return "resolved";
      },
      "probe-key",
    );
    const { roots, touched } = materialize(node, ctx, new PositionTable(), rootScope, "m");
    expect(roots.map(shape)).toEqual(["resolved"]);
    expect(seen).toEqual([ctx]);
    expect([...touched]).toEqual(["probe-key"]);
  });
});

describe("PositionTable", () => {
  const keyed = (key: string, onUse: (position: import("@agentick/spec").NodePosition) => void) =>
    deferred(
      "keyed",
      (_c, position) => {
        onUse(position);
        return null;
      },
      key,
    );

  it("keeps a value per key, attaches once on commit and releases when the key is absent", () => {
    const table = new PositionTable();
    const events: string[] = [];
    const node = keyed("k", (position) => {
      position.keep(() => {
        events.push("create");
        return {};
      });
      position.onCommitOnce(() => {
        events.push("attach");
        return () => events.push("release");
      });
    });

    for (let i = 0; i < 2; i++) {
      const { touched } = materialize(node, ctx, table, rootScope, "m");
      table.commit(touched);
    }
    expect(events).toEqual(["create", "attach"]);

    table.commit(materialize(null, ctx, table, rootScope, "m").touched);
    expect(events).toEqual(["create", "attach", "release"]);

    table.commit(materialize(node, ctx, table, rootScope, "m").touched);
    table.releaseAll();
    expect(events).toEqual(["create", "attach", "release", "create", "attach", "release"]);
  });

  it("does not attach for a render that never committed", () => {
    const table = new PositionTable();
    const events: string[] = [];
    const node = keyed("k", (position) =>
      position.onCommitOnce(() => {
        events.push("attach");
        return () => undefined;
      }),
    );
    materialize(node, ctx, table, rootScope, "m");
    table.commit(materialize(null, ctx, table, rootScope, "m").touched);
    expect(events).toEqual([]);
  });

  it("throws MissingNodeKey naming a keyless node that touches its position", () => {
    const node = deferred("Counter", (_c, position) => position.keep(() => "x"));
    expect(() => materialize(node, ctx, new PositionTable(), rootScope, "m")).toThrow(
      MissingNodeKey,
    );
    expect(() => materialize(node, ctx, new PositionTable(), rootScope, "m")).toThrow(
      "Counter uses its position and needs a key",
    );
  });
});

describe("component", () => {
  it("passes props without the key and keys its deferred node", () => {
    const Greeting = component<{ name: string }>((props) => `hi ${JSON.stringify(props)}`);
    const node = Greeting({
      name: "ada",
      key: "g",
    });
    expect(node.key).toBe("g");
    expect(node.name).toBe("component");
    const { roots } = materialize(node, ctx, new PositionTable(), rootScope, "m");
    expect(roots.map(shape)).toEqual(['hi {"name":"ada"}']);
  });
});

describe("assembleAgentContext", () => {
  it("merges members from every contributing bridge", () => {
    const bridges = {
      ...fakeBridges(),
      knobs: { agentContext: () => ({ knob: () => 1 }) },
      state: { agentContext: () => ({ state: () => 2 }) },
    } as unknown as HookBridges;
    const assembled = assembleAgentContext(bridges, {
      activeModel: {
        provider: "p",
        modelId: "m",
        capabilities: {},
      },
    }) as AgentContext & { knob(): number; state(): number };
    expect(assembled.knob()).toBe(1);
    expect(assembled.state()).toBe(2);
    expect(assembled.model?.modelId).toBe("m");
    expect(assembled.tools).toEqual([]);
  });

  it("throws when two bridges contribute the same member", () => {
    const bridges = {
      ...fakeBridges(),
      a: { agentContext: () => ({ dup: 1 }) },
      b: { agentContext: () => ({ dup: 2 }) },
    } as unknown as HookBridges;
    expect(() => assembleAgentContext(bridges, {})).toThrow(/"dup".*bridges\.b.*bridges\.a/);
  });

  it("lands an operation's members flat in the handler ctx, and throws when one collides with an agent member", () => {
    const bridges = {
      ...fakeBridges(),
      knobs: { agentContext: () => ({ knob: () => 1 }) },
    } as unknown as HookBridges;
    const operation = detachedInterceptorCtx({ sessionId: "s1", op: "ToolDispatch" });
    const merged = assembleHandlerCtx(bridges, {}, operation);
    expect(merged.op).toBe("ToolDispatch");
    expect(merged.loop).toBe(bridges.loop);

    expect(() =>
      assembleHandlerCtx(bridges, {}, { ...operation, knob: 1 } as typeof operation),
    ).toThrow(/"knob".*the operation.*bridges\.knobs/);
  });

  it("gives the handler ctx the provided slots, resolved per assembly, replacing a bridge's render member", () => {
    const bridges = {
      ...fakeBridges(),
      state: { agentContext: () => ({ state: "render reader" }) },
    } as unknown as HookBridges;
    const operation = detachedInterceptorCtx({ sessionId: "s1", op: "ToolDispatch" });
    let resolved = 0;
    const providers = {
      decisions: () => ({ call: ++resolved }),
      state: () => "handler state",
    };

    type Provided = Record<keyof typeof providers, unknown>;
    const first = assembleHandlerCtx(bridges, {}, operation, providers) as unknown as Provided;
    const second = assembleHandlerCtx(bridges, {}, operation, providers) as unknown as Provided;
    const render = assembleAgentContext(bridges, {}) as AgentContext & Record<string, unknown>;

    expect([first.decisions, second.decisions]).toEqual([{ call: 1 }, { call: 2 }]);
    expect(first.state).toBe("handler state");
    expect(render.state).toBe("render reader");
    expect("decisions" in render).toBe(false);
  });

  it("throws when a provided slot collides with a compiler member or the operation", () => {
    const operation = detachedInterceptorCtx({ sessionId: "s1", op: "ToolDispatch" });
    expect(() =>
      assembleHandlerCtx(fakeBridges(), {}, operation, { session: () => "shadow" }),
    ).toThrow(/"session".*the provided slot "session".*the compiler/);
    expect(() => assembleHandlerCtx(fakeBridges(), {}, operation, { op: () => "x" })).toThrow(
      /"op".*the operation.*the provided slot "op"/,
    );
  });
});

describe("placement", () => {
  const source = (key: string, count: number): PlacementSource => ({
    placement: {
      key,
      unplaced: () =>
        count === 0
          ? undefined
          : {
              message: `${count} ${key} items are not placed.`,
              count,
            },
    },
  });

  it("warns UNPLACED_CONTENT for a source with content whose key nothing placed", () => {
    const bridges = {
      ...fakeBridges(),
      timeline: source("timeline", 3),
      resources: source("resources", 0),
      mcp: source("mcpServers", 2),
    } as unknown as HookBridges;
    const diagnostics = unplacedContent(bridges, new Set(["mcpServers"]), createRenderPass());
    expect(diagnostics).toEqual([
      {
        severity: "warning",
        code: "UNPLACED_CONTENT",
        message:
          "3 timeline items are not placed. Place it: `timeline()` in a function root, `<Timeline />` in JSX.",
        metadata: {
          key: "timeline",
          count: 3,
        },
      },
    ]);
  });

  it("drops an entry a second placement of the same key repeats, and reports it", () => {
    const place = (...ids: string[]) =>
      materialize(
        element(
          "project",
          { projectionKey: "timeline" },
          messages(
            ids.map((id) => ({
              id,
              role: "user" as const,
              content: [
                {
                  type: "text" as const,
                  text: id,
                },
              ],
              ts: 0,
            })),
          ),
        ),
        ctx,
        new PositionTable(),
        rootScope,
        "m",
      ).roots;
    const result = collect({
      roots: [...place("e1", "e2"), ...place("e2", "e3")],
      registry: createBuiltInRegistry(),
      rootScope,
    });
    expect(result.tree.context.entries.map((e) => e.id)).toEqual(["e1", "e2", "e3"]);
    expect(result.diagnostics.map((d) => d.code)).toEqual(["DUPLICATE_PLACEMENT"]);
    expect([...result.placed]).toEqual(["timeline"]);
  });
});

describe("functionCompiler", () => {
  const mount = async (root: unknown) => {
    const compiler = functionCompiler()();
    await compiler.mount({
      mountId: "m1",
      sessionId: "s1",
      element: root,
      bridges: fakeBridges(),
    });
    return compiler;
  };

  it("renders a function root through collect and the formatter pass", async () => {
    const compiler = await mount((c: AgentContext) => [
      system(`session ${c.session.id}`),
      section({ id: "facts" }, "Water is wet."),
    ]);
    const { tree } = await compiler.renderTree({
      mountId: "m1",
      sessionId: "s1",
    });
    expect(tree.context.entries.map((e) => e.role)).toEqual(["system", "grounding"]);
    expect(JSON.stringify(tree.context.entries)).toContain("Water is wet.");
  });

  it("refuses a non-function root with UnsupportedRoot", async () => {
    await expect(mount({ type: "div" })).rejects.toBeInstanceOf(UnsupportedRoot);
  });

  it("names both fixes when the root is a React element", async () => {
    const reactElement = {
      $$typeof: Symbol.for("react.transitional.element"),
      type: "div",
      props: {},
    };
    await expect(mount(reactElement)).rejects.toThrow(
      "use `agentick/react`, or add `/** @jsxImportSource agentick */` to the file that builds it",
    );
  });

  it("fails the render with RenderFailed when the root throws", async () => {
    const compiler = await mount(() => {
      throw new Error("boom");
    });
    await expect(
      compiler.renderTree({
        mountId: "m1",
        sessionId: "s1",
      }),
    ).rejects.toBeInstanceOf(RenderFailed);
  });

  it("releases positions at unmount", async () => {
    const events: string[] = [];
    const compiler = await mount(() =>
      deferred(
        "attached",
        (_c, position) => {
          position.onCommitOnce(() => () => events.push("release"));
          return null;
        },
        "a",
      ),
    );
    await compiler.renderTree({
      mountId: "m1",
      sessionId: "s1",
    });
    await compiler.unmount({ mountId: "m1" });
    expect(events).toEqual(["release"]);
  });
});
