import { describe, expectTypeOf, it } from "vitest";
import { System } from "@agentick/compiler-react";

import { createGateway } from "../react.js";

const Agent = () => <System>x</System>;

describe("gateway.createApp under /react", () => {
  it("takes an element positionally and rejects a component", () => {
    const build = async () => {
      const gateway = await createGateway();
      await gateway.createApp(<Agent />, { appId: "a" });
      // @ts-expect-error — a component, not an element
      await gateway.createApp(Agent, { appId: "b" });
    };
    expectTypeOf(build).toBeFunction();
  });
});
