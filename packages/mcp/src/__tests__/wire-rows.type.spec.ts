import { describe, expectTypeOf, it } from "vitest";
import type { WireMethod, WireParams } from "@agentick/spec";
import "../augment.js";

describe("@agentick/mcp wire rows", () => {
  it("adds its rows to Agentick.WireMethods", () => {
    expectTypeOf<
      | "mcp/list_tools"
      | "mcp/list_tasks"
      | "mcp/get_task"
      | "mcp/get_task_result"
      | "mcp/cancel_task"
      | "mcp/commands"
    >().toExtend<WireMethod>();
    expectTypeOf<WireParams<"mcp/get_task">>().toEqualTypeOf<{
      sessionId: string;
      serverId: string;
      taskId: string;
    }>();
  });

  it("negative control: an undeclared mcp row is not a method", () => {
    expectTypeOf<"mcp/call_tool">().not.toExtend<WireMethod>();
  });
});
