import React from "react";
import { describe, expectTypeOf, it } from "vitest";
import { z } from "zod";

import { Tool, createTool } from "../react/create-tool.js";

describe("createTool / <Tool> typing", () => {
  it("inputSchema infers the handler's input; use infers TDeps; name is not a prop", () => {
    const Weather = createTool({
      name: "get_weather",
      description: "Current weather.",
      inputSchema: z.object({ city: z.string() }),
      use: () => ({ unit: "C" as const }),
      handler: ({ city }, { use }) => {
        expectTypeOf(city).toEqualTypeOf<string>();
        expectTypeOf(use).toEqualTypeOf<{ unit: "C" }>();
        return city;
      },
    });
    expectTypeOf(Weather.handler!).parameter(0).toEqualTypeOf<{ city: string }>();

    void (<Weather description="EU only." />);
    // @ts-expect-error name is identity, not an override
    void (<Weather name="x" />);

    void (
      <Tool
        name="shout"
        description="Shout."
        inputSchema={z.object({ text: z.string() })}
        handler={({ text }) => {
          expectTypeOf(text).toEqualTypeOf<string>();
          return text;
        }}
      />
    );
  });
});
