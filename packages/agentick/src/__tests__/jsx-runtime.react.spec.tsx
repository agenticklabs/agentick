import { describe, expectTypeOf, it } from "vitest";
import { System, Timeline } from "agentick";
import { System as ReactSystem } from "agentick/react";

describe("React JSX types", () => {
  it("rejects agentick JSX components", () => {
    // @ts-expect-error — an agentick component returns agent nodes, not a ReactNode
    const agentickSystem = () => <System>x</System>;
    // @ts-expect-error — an agentick component returns agent nodes, not a ReactNode
    const agentickTimeline = () => <Timeline />;
    const own = () => <ReactSystem>x</ReactSystem>;
    expectTypeOf(agentickSystem).toBeFunction();
    expectTypeOf(agentickTimeline).toBeFunction();
    expectTypeOf(own).toBeFunction();
  });
});
