/** @jsxImportSource @agentick/compiler */
import { describe, expect, it } from "vitest";
import type { AgentContext, AgentNodes, NodePosition } from "@agentick/spec";
import { MissingNodeKey } from "@agentick/spec";

import { assembleAgentContext } from "../agent-context.js";
import { component } from "../component.js";
import { Model, Section, System } from "../components.js";
import { rootScope } from "../host/host-context.js";
import { isTextInstance, type HostInstance } from "../host/host-instance.js";
import { materialize, PositionTable } from "../materialize.js";
import { section, system } from "../nodes.js";
import { fakeBridges } from "../testing/fake-bridges.js";

const ctx = assembleAgentContext(fakeBridges(), {});

function shape(instance: HostInstance): unknown {
  if (isTextInstance(instance)) return instance.text;
  return {
    type: instance.type,
    props: instance.props,
    children: instance.children.map(shape),
  };
}

function render(nodes: AgentNodes, positions = new PositionTable()) {
  const { roots, diagnostics, touched } = materialize(nodes, ctx, positions, rootScope, "m");
  expect(diagnostics).toEqual([]);
  return {
    shape: roots.map(shape),
    touched,
  };
}

describe("agentick JSX", () => {
  it("a lowercase tag is an element and its children are element children", () => {
    expect(
      render(
        <message role="user">
          hi <strong>there</strong>
        </message>,
      ).shape,
    ).toEqual([
      {
        type: "message",
        props: { role: "user" },
        children: [
          "hi ",
          {
            type: "strong",
            props: {},
            children: ["there"],
          },
        ],
      },
    ]);
  });

  it("the capitalized components produce what their builders produce", () => {
    expect(
      render(
        <>
          <System>Be terse.</System>
          <Section id="facts" title="Facts">
            The sky is blue.
          </Section>
        </>,
      ).shape,
    ).toEqual(
      render([system("Be terse."), section({ id: "facts", title: "Facts" }, "The sky is blue.")])
        .shape,
    );
  });

  it("a function component is called at render with its props, the render's ctx and a position", () => {
    const seen: unknown[] = [];
    function Greeting(props: { readonly name: string }, context: AgentContext) {
      seen.push(context);
      return <System>Hello {props.name}</System>;
    }
    const node = <Greeting name="Ada" />;
    expect(seen).toEqual([]);
    expect(render(node).shape).toEqual(render(system("Hello ", "Ada")).shape);
    expect(seen).toEqual([ctx]);
  });

  it("a key is the node key its position attaches to; without one, using the position throws", () => {
    function Counter(_props: unknown, _ctx: AgentContext, position: NodePosition) {
      const kept = position.keep(() => ({ renders: 0 }));
      kept.renders += 1;
      return `${kept.renders}`;
    }
    const positions = new PositionTable();
    const first = render(<Counter key="c" />, positions);
    positions.commit(first.touched);
    expect(first.touched).toEqual(new Set(["c"]));
    expect(render(<Counter key="c" />, positions).shape).toEqual(["2"]);
    expect(() => render(<Counter />)).toThrow(MissingNodeKey);
  });

  it("a component() factory in JSX is the node calling it returns, key included", () => {
    const Todos = component<{ readonly title: string }>(
      (props, _ctx, position) => `${props.title} ${position.keep(() => "kept")}`,
    );
    const viaJsx = render(<Todos key="t" title="Open" />);
    const viaCall = render(Todos({ key: "t", title: "Open" }));
    expect(viaJsx).toEqual(viaCall);
    expect(viaJsx.shape).toEqual(["Open kept"]);
  });

  it("builders are valid children", () => {
    expect(render(<>{[system("a"), <System key="b">b</System>]}</>).shape).toEqual(
      render([system("a"), system("b")]).shape,
    );
  });

  it("<Model> without a model source emits only its settings", () => {
    expect(render(<Model temperature={0} />).shape).toEqual([
      {
        type: "model",
        props: { temperature: 0 },
        children: [],
      },
    ]);
  });

  it("types: unknown lowercase tags and components that return non-nodes are rejected", () => {
    // @ts-expect-error — a typo is not an intrinsic
    const typo = <mesage role="user" />;
    const Bad = () => ({ not: "a node" });
    // @ts-expect-error — a component must return agent nodes
    const bad = <Bad />;
    const custom = <relevant-context source="rag">notes</relevant-context>;
    expect([typo, bad, custom]).toHaveLength(3);
  });
});
