import { describe, expect, it } from "vitest";

import { z } from "zod";
import { system } from "@agentick/compiler";
import { createTool as createReactTool, Project, System } from "@agentick/compiler-react";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import type { AgentFn, ContentBlock, ExecutionTarget } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { createTool, tool } from "@agentick/tool";

import { createApp } from "../create-app.js";
import { createApp as createReactApp } from "../react.js";

const target: ExecutionTarget = {
  kind: "language-model",
  provider: "mock",
  modelId: "mock-v1",
  capabilities: {
    supportsTools: true,
    supportsStreaming: true,
  },
};

type ScriptedRun = {
  readonly result: {
    readonly specVersion: "2026-05-08";
    readonly output: ContentBlock[];
    readonly stopReason: "tool_use" | "end";
    readonly toolCalls?: { id: string; name: string; input: Record<string, unknown> }[];
  };
  readonly holdUntil?: Promise<void>;
};

const callTool = (
  id: string,
  name: string,
  input: Record<string, unknown>,
  holdUntil?: Promise<void>,
): ScriptedRun => ({
  result: {
    specVersion: "2026-05-08",
    output: [blocks.toolUse(id, name, input)],
    stopReason: "tool_use",
    toolCalls: [
      {
        id,
        name,
        input,
      },
    ],
  },
  ...(holdUntil ? { holdUntil } : {}),
});

const reply = (): ScriptedRun => ({
  result: {
    specVersion: "2026-05-08",
    output: [blocks.text("done")],
    stopReason: "end",
  },
});

async function substrate(scripted: ScriptedRun[]) {
  const journal = new MemoryJournal();
  const bus = new LocalEventBus();
  const inbox = new LocalInbox();
  const modelExecutor = new FakeLanguageModelExecutor("tool-node", journal, bus, inbox, {
    scripted,
  });
  await modelExecutor.ready;
  return {
    modelExecutor,
    target,
    journal,
    bus,
    inbox,
  };
}

function fnApp<P>(root: AgentFn<P>, scripted: ScriptedRun[] = [reply()]) {
  return substrate(scripted).then((options) => createApp(root, options));
}

const say = (text: string) => ({
  messages: [
    {
      role: "user" as const,
      content: text,
    },
  ],
});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

const handlerCount = (app: unknown) =>
  (app as { handlerResolver: { size(): number } }).handlerResolver.size();

const Weather = createReactTool({
  name: "get_weather",
  description: "Current weather for a city.",
  inputSchema: z.object({ city: z.string() }),
  handler: ({ city }) => `Sunny in ${city}`,
});

const seen: { sessionId: string | undefined; tag: string }[] = [];

const WhoAmI = createTool<unknown, { readonly tag: string }>({
  name: "who_am_i",
  description: "Report the tag this session's root passed.",
  handler: (_input, { ctx, use }) => {
    seen.push({
      sessionId: ctx.sessionId,
      tag: use.tag,
    });
    return use.tag;
  },
});

describe("tool() in a function root", () => {
  it("sends the model the same input as <Weather /> and dispatches the handler", async () => {
    const fn = await fnApp(
      () => [system("sys"), tool(Weather)],
      [callTool("tc-1", "get_weather", { city: "Lisbon" }), reply()],
    );
    const react = await createReactApp(
      <>
        <System>sys</System>
        <Weather />
        <Project projectionKey="timeline" />
      </>,
      await substrate([reply()]),
    );
    const fnSession = await fn.createSession();
    const reactSession = await react.createSession();

    expect((await fnSession.dryRun()).input).toEqual((await reactSession.dryRun()).input);

    await (
      await fnSession.send(say("weather?"))
    ).result;
    const results = fnSession.timeline
      .read()
      .entries.flatMap((entry) => (entry.kind === "message" ? entry.message.content : []))
      .filter((block) => block.type === "tool_result");
    expect(JSON.stringify(results)).toContain("Sunny in Lisbon");
    await Promise.all([fn.close(), react.close()]);
  });

  it("two sessions dispatch with the use each session's root passed", async () => {
    seen.length = 0;
    const held = gate();
    const app = await fnApp<{ tag?: string }>(
      (_ctx, props) => tool(WhoAmI, { use: { tag: props.tag ?? "unset" } }),
      [callTool("tc-1", "who_am_i", {}, held.opened), callTool("tc-2", "who_am_i", {}), reply()],
    );
    const a = await app.createSession({ sessionId: "sa", initialProps: { tag: "sa" } });
    const b = await app.createSession({ sessionId: "sb", initialProps: { tag: "sb" } });

    const [ha, hb] = await Promise.all([a.send(say("go")), b.send(say("go"))]);
    await Promise.race([ha.result, hb.result]);
    held.open();
    await Promise.all([ha.result, hb.result]);

    expect(seen).toHaveLength(2);
    for (const call of seen) expect(call.tag).toBe(call.sessionId);
    // @ts-expect-error a tool whose handler takes `use` needs it
    void tool(WhoAmI);
    await app.close();
  });

  it("the handler reads the use of the latest render", async () => {
    seen.length = 0;
    let tag = "first";
    const app = await fnApp(
      () => tool(WhoAmI, { use: { tag } }),
      [reply(), callTool("tc-1", "who_am_i", {}), reply()],
    );
    const session = await app.createSession({ sessionId: "latest" });
    await (
      await session.send(say("mount"))
    ).result;

    tag = "second";
    await (
      await session.send(say("call it"))
    ).result;

    expect(seen.map((call) => call.tag)).toEqual(["second"]);
    await app.close();
  });

  it("registers only while the root returns it, and releases on close", async () => {
    let enabled = true;
    const app = await fnApp(() => (enabled ? tool(Weather) : null));
    const before = handlerCount(app);
    const session = await app.createSession();
    const toolNames = async () =>
      ((await session.dryRun()).tree.declarations?.tools ?? []).map((t) => t.name);

    expect(await toolNames()).toEqual(["get_weather"]);
    expect(handlerCount(app)).toBe(before + 1);

    enabled = false;
    expect(await toolNames()).toEqual([]);
    expect(handlerCount(app)).toBe(before);

    enabled = true;
    await toolNames();
    expect(handlerCount(app)).toBe(before + 1);
    await session.close();
    expect(handlerCount(app)).toBe(before);
    await app.close();
  });
});
