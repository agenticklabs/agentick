import { describe, expect, it } from "vitest";

import { isReservedChannel } from "@agentick/runtime";

import { LIVE_STATE_CHANNEL, LIVE_TRANSCRIPT_CHANNEL } from "../channel.js";
import "../harness.js";

describe("the live harness reserves its channels", () => {
  it.each([LIVE_TRANSCRIPT_CHANNEL, LIVE_STATE_CHANNEL])("%s is reserved", (channel) => {
    expect(isReservedChannel(channel)).toBe(true);
  });
});
