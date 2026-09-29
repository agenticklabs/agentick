import { describe, expect, it } from "vitest";

import { createClient } from "@agentick/client-core";
import { createGateway } from "@agentick/gateway";
import { fakeCompiler } from "@agentick/compiler/testing";
import {
  ErrorCode,
  ValidationFailed,
  type KnobsHarnessProtocol,
  type WireMethod,
} from "@agentick/spec";

import { inProcessTransport } from "../index.js";

async function makeStack() {
  const gateway = await createGateway();
  await gateway.listen();
  const app = await gateway.createApp(null, {
    appId: "knobs-validation-app",
    compiler: fakeCompiler(),
  });
  const session = await app.createSession({ sessionId: "knobs-validation-session" });
  // The render tree registers knobs; the host handle doesn't expose it, so reach the harness.
  await (session.knobs as unknown as KnobsHarnessProtocol).register({
    id: "speed",
    descriptor: {
      defaultValue: "fast",
      valueType: "string",
      options: ["fast", "slow"],
    },
  });
  const client = await createClient({ transport: inProcessTransport({ gateway }) });
  await client.connect();

  const wireSet = (value: unknown) =>
    client.request(
      "knobs/set" as WireMethod,
      {
        sessionId: session.id,
        id: "speed",
        value,
      } as never,
    );

  return {
    client,
    session,
    wireSet,
    cleanup: async (): Promise<void> => {
      await client.close();
      await gateway.close();
    },
  };
}

describe("knobs:set validates the value against the knob's descriptor", () => {
  it("the host rejects a wrong-type value with ValidationFailed", async () => {
    const { session, cleanup } = await makeStack();

    await expect(session.knobs.set("speed", 3)).rejects.toBeInstanceOf(ValidationFailed);
    expect(session.knobs.get("speed")).toBe("fast");

    await cleanup();
  });

  it("the host rejects a value outside the options with ValidationFailed", async () => {
    const { session, cleanup } = await makeStack();

    await expect(session.knobs.set("speed", "warp")).rejects.toMatchObject({
      _tag: "ValidationFailed",
      id: "speed",
    });
    expect(session.knobs.get("speed")).toBe("fast");

    await cleanup();
  });

  it("a wire client's wrong-type value rehydrates to ValidationFailed", async () => {
    const { session, wireSet, cleanup } = await makeStack();

    await expect(wireSet(3)).rejects.toBeInstanceOf(ValidationFailed);
    expect(session.knobs.get("speed")).toBe("fast");

    await cleanup();
  });

  it("a wire client's out-of-options value answers InvalidParams", async () => {
    const { client, session, cleanup } = await makeStack();

    const caught = (await client.transport
      .request(
        "knobs/set" as WireMethod,
        {
          sessionId: session.id,
          id: "speed",
          value: "warp",
        } as never,
      )
      .catch((e: unknown) => e)) as { error: { code: number; data: unknown } };

    expect(caught.error.code).toBe(ErrorCode.InvalidParams);
    expect(caught.error.data).toMatchObject({
      _tag: "ValidationFailed",
      id: "speed",
    });
    expect(session.knobs.get("speed")).toBe("fast");

    await cleanup();
  });

  it("a valid value still sets from the host and the wire", async () => {
    const { session, wireSet, cleanup } = await makeStack();

    await session.knobs.set("speed", "slow");
    expect(session.knobs.get("speed")).toBe("slow");
    await wireSet("fast");
    expect(session.knobs.get("speed")).toBe("fast");

    await cleanup();
  });

  it("the model path still reports a rejection as content, not a failure", async () => {
    const { session, cleanup } = await makeStack();

    const result = await session.knobs.dispatch({
      name: "speed",
      value: "warp",
    });

    expect(result).toEqual([
      {
        type: "text",
        text: 'Invalid value for "speed". Valid options: "fast", "slow"',
      },
    ]);
    expect(session.knobs.get("speed")).toBe("fast");

    await cleanup();
  });
});
