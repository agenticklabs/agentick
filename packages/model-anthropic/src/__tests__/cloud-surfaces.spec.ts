import { describe, expect, it } from "vitest";

import type { Message as AnthropicMessage } from "@anthropic-ai/sdk/resources/messages";
import type { LanguageModelTarget } from "@agentick/spec";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { LanguageModelExecutor } from "@agentick/model-executor";
import { applyMediaSupport, type LanguageModelAdapter } from "@agentick/model";
import { runMediaDeclarationCheck } from "@agentick/model/conformance";

import { anthropic } from "../index.js";
import {
  StubAnthropicClient,
  emptyTree,
  mkContentBlockStartText,
  mkContentBlockStop,
  mkMessage,
  mkMessageDelta,
  mkMessageStartEvent,
  mkMessageStop,
  mkTextDelta,
  type CannedResponse,
} from "./stub-anthropic-client.js";

type Surface = {
  readonly name: string;
  readonly model: string;
  readonly region: string;
  readonly adapter: (
    stub: StubAnthropicClient,
    stream?: boolean,
  ) => LanguageModelAdapter<never, never>;
};

const SURFACES: readonly Surface[] = [
  {
    name: "anthropic.bedrock()",
    model: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    region: "us-west-2",
    adapter: (stub, stream = false) =>
      anthropic.bedrock("us.anthropic.claude-sonnet-4-5-20250929-v1:0", {
        client: Object.assign(stub, { awsRegion: "us-west-2" }) as never,
        stream,
      }) as never,
  },
  {
    name: "anthropic.vertex()",
    model: "claude-opus-4-1@20250805",
    region: "us-east5",
    adapter: (stub, stream = false) =>
      anthropic.vertex("claude-opus-4-1@20250805", {
        client: Object.assign(stub, { region: "us-east5" }) as never,
        stream,
      }) as never,
  },
];

const withGeo = (message: AnthropicMessage, inference_geo: string): AnthropicMessage =>
  ({ ...message, usage: { ...message.usage, inference_geo } }) as AnthropicMessage;

const streamed: CannedResponse = {
  kind: "streaming",
  events: [
    mkMessageStartEvent({ inputTokens: 10 }),
    mkContentBlockStartText(0),
    mkTextDelta(0, "ok"),
    mkContentBlockStop(0),
    mkMessageDelta("end_turn", 2),
    mkMessageStop(),
  ],
};

describe.each(SURFACES)("$name", (surface) => {
  async function run(responses: readonly CannedResponse[], stream = false) {
    const stub = new StubAnthropicClient(responses);
    const adapter = surface.adapter(stub, stream);
    const exec = new LanguageModelExecutor(
      "exec-surface-test",
      new MemoryJournal(),
      new LocalEventBus(),
      new LocalInbox(),
      { adapter },
    );
    await exec.ready;
    const outcome = await exec.run({
      compiled: emptyTree(),
      target: adapter.target as LanguageModelTarget,
      tools: [],
    });
    if (outcome.outcome !== "succeeded")
      throw new Error(`expected success, got ${outcome.outcome}`);
    return { stub, result: outcome.result };
  }

  it("sends the surface's model id to the injected client", async () => {
    const { stub } = await run([{ kind: "non-streaming", message: mkMessage({ text: "ok" }) }]);
    expect(stub.calls[0]?.params.model).toBe(surface.model);
  });

  it("stamps the region it called on usage", async () => {
    const { result } = await run([{ kind: "non-streaming", message: mkMessage({ text: "ok" }) }]);
    expect(result.usage?.location).toBe(surface.region);
  });

  it("stamps the region on a streamed call", async () => {
    const { result } = await run([streamed], true);
    expect(result.usage?.location).toBe(surface.region);
  });

  it("keeps a location the wire reported over the region", async () => {
    const { result } = await run([
      { kind: "non-streaming", message: withGeo(mkMessage({ text: "ok" }), "eu") },
    ]);
    expect(result.usage?.location).toBe("eu");
  });

  it("declines https and gs:// sources with a reason instead of sending them", () => {
    const { declined } = applyMediaSupport(
      [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "url", url: "https://example.test/a.png" } },
            { type: "document", source: { type: "url", url: "gs://bucket/a.pdf" } },
          ],
        },
      ],
      surface.adapter(new StubAnthropicClient([])).target,
    );
    expect(declined).toHaveLength(2);
  });

  runMediaDeclarationCheck(surface.adapter(new StubAnthropicClient([])));
});

it("leaves the first-party adapter able to send url sources", () => {
  expect(anthropic("claude-sonnet-4-5").target.capabilities?.media?.image).toContain("url");
});
