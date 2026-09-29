import { describe, expect, it } from "vitest";

import { isReservedChannel } from "@agentick/runtime";

import "../index.js";

describe("framework channels are reserved once their harnesses load", () => {
  it.each(["status", "elicitation", "tool_call", "task-status", "task-progress", "knobs-state"])(
    "%s is reserved",
    (channel) => {
      expect(isReservedChannel(channel)).toBe(true);
    },
  );

  it("an application channel is not", () => {
    expect(isReservedChannel("mcp-app")).toBe(false);
  });
});
