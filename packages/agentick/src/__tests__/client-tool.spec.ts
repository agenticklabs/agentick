import { describe, expectTypeOf, it } from "vitest";
import { createTool, jsonSchema, type Tool, type ToolCtx } from "agentick/client";

describe("createTool from agentick/client", () => {
  it("builds a browser tool whose handler takes the client ctx flat", () => {
    const navigateTo = createTool({
      name: "navigate_to",
      description: "Open a route in the app",
      inputSchema: jsonSchema<{ to: string }>({
        type: "object",
        properties: {
          to: {
            type: "string",
          },
        },
      }),
      handler: async ({ to }, ctx) => {
        expectTypeOf(to).toBeString();
        expectTypeOf(ctx).toEqualTypeOf<ToolCtx>();
        expectTypeOf(ctx.sessionId).toBeString();
        expectTypeOf(ctx.signal).toEqualTypeOf<AbortSignal>();
        return `navigated to ${to}`;
      },
    });
    expectTypeOf(navigateTo).toEqualTypeOf<Tool<{ to: string }>>();
  });

  it("gives the handler no server-only ctx slot", () => {
    createTool({
      name: "t",
      description: "t",
      inputSchema: jsonSchema({}),
      handler: (_input, ctx) => {
        // @ts-expect-error: session state is a server ctx slot; a browser handler never has it
        void ctx.state;
        // @ts-expect-error: dispatching tools is a server ctx slot
        void ctx.tools;
        return "";
      },
    });
  });
});
