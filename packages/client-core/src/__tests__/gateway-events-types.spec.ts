import { describe, expect, it } from "vitest";
import { sessionStatusEventQuery, type Client } from "@agentick/spec";

describe("gateway().events payload typing", () => {
  it("a typed query types each frame's payload", () => {
    const read = async (client: Client): Promise<void> => {
      const stream = client.gateway().events(sessionStatusEventQuery());
      for await (const frame of stream) {
        const status: string | undefined = frame.envelope.payload?.status;
        // @ts-expect-error — not a SessionStatusFrame field
        void frame.envelope.payload?.nope;
        void status;
      }
    };
    expect(typeof read).toBe("function");
  });
});
