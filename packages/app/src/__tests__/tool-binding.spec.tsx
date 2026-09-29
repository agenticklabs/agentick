import React from "react";
import { describe, expect, it } from "vitest";

import { z } from "zod";
import { createTool as createReactTool } from "@agentick/compiler-react";
import { Knobs, useKnob } from "@agentick/knobs/react";
import type { KnobsHarness } from "@agentick/knobs";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { Sandbox, useSandbox, withSandbox } from "@agentick/sandbox/react";
import { fakeSandboxProvider } from "@agentick/sandbox/testing";
import {
  logEventName,
  type ContentBlock,
  type ExecutionTarget,
  type ToolBridge,
} from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { createTool } from "@agentick/tool";
import { waitFor } from "@agentick/utils/testing";

import { createApp } from "../react.js";

const TagContext = React.createContext("none");

const target: ExecutionTarget = {
  kind: "language-model",
  provider: "mock",
  modelId: "mock-v1",
  capabilities: { supportsTools: true, supportsStreaming: true },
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
    toolCalls: [{ id, name, input }],
  },
  ...(holdUntil ? { holdUntil } : {}),
});

const reply = (text = "done"): ScriptedRun => ({
  result: { specVersion: "2026-05-08", output: [blocks.text(text)], stopReason: "end" },
});

async function appWith(
  root: React.ReactElement,
  scripted: ScriptedRun[],
  options: Omit<Parameters<typeof createApp>[1], "modelExecutor"> = {},
) {
  const journal = new MemoryJournal();
  const bus = new LocalEventBus();
  const inbox = new LocalInbox();
  const executor = new FakeLanguageModelExecutor("tool-binding", journal, bus, inbox, {
    scripted,
  });
  await executor.ready;
  return createApp(root, { modelExecutor: executor, target, journal, bus, inbox, ...options });
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

const say = (text: string) => ({ messages: [{ role: "user" as const, content: text }] });

/**
 * Two concurrent sends; the first model run to start holds until the other
 * session has fully finished (rendered, dispatched, rendered again). The held
 * session then dispatches after the other session's render.
 */
async function interleave(
  a: { send: (i: ReturnType<typeof say>) => Promise<{ result: Promise<unknown> }> },
  b: typeof a,
  release: () => void,
) {
  const [ha, hb] = await Promise.all([a.send(say("go")), b.send(say("go"))]);
  await Promise.race([ha.result, hb.result]);
  release();
  await Promise.all([ha.result, hb.result]);
}

const seen: { sessionId: string | undefined; tag: string }[] = [];

const WhoAmI = createReactTool({
  name: "who_am_i",
  description: "Report the tree-positional tag.",
  use: () => ({ tag: React.useContext(TagContext) }),
  handler: (_input, { ctx, use }) => {
    seen.push({ sessionId: ctx.sessionId, tag: use.tag });
    return use.tag;
  },
});

function TaggedAgent({ tag = "unset" }: { readonly tag?: string }) {
  return (
    <TagContext.Provider value={tag}>
      <WhoAmI />
    </TagContext.Provider>
  );
}

describe("tool binding at the adopter's entry point", () => {
  it("two sessions rendering the same tool each dispatch with their own use() deps", async () => {
    seen.length = 0;
    const held = gate();
    const app = await appWith(<TaggedAgent />, [
      callTool("tc-1", "who_am_i", {}, held.opened),
      callTool("tc-2", "who_am_i", {}),
      reply(),
    ]);
    const a = await app.createSession({ sessionId: "sa", initialProps: { tag: "sa" } });
    const b = await app.createSession({ sessionId: "sb", initialProps: { tag: "sb" } });

    await interleave(a, b, held.open);

    expect(seen).toHaveLength(2);
    for (const call of seen) expect(call.tag).toBe(call.sessionId);
    await app.close();
  });

  it("closing one session leaves the other session's handler registered", async () => {
    seen.length = 0;
    const app = await appWith(<TaggedAgent />, [
      reply(),
      reply(),
      callTool("tc-1", "who_am_i", {}),
      reply(),
    ]);
    const a = await app.createSession({ sessionId: "sa", initialProps: { tag: "sa" } });
    const b = await app.createSession({ sessionId: "sb", initialProps: { tag: "sb" } });
    await (
      await a.send(say("hi"))
    ).result;
    await (
      await b.send(say("hi"))
    ).result;

    await a.close();
    await (
      await b.send(say("call it"))
    ).result;

    expect(seen).toEqual([{ sessionId: "sb", tag: "sb" }]);
    await app.close();
  });

  it("knob_set in one session changes only that session's knobs", async () => {
    function KnobAgent() {
      useKnob("mood", "calm");
      return <Knobs />;
    }
    const held = gate();
    const app = await appWith(<KnobAgent />, [
      reply(),
      reply(),
      callTool("tc-1", "knob_set", { name: "mood", value: "held" }, held.opened),
      callTool("tc-2", "knob_set", { name: "mood", value: "fast" }),
      reply(),
    ]);
    const a = await app.createSession({ sessionId: "ka" });
    const b = await app.createSession({ sessionId: "kb" });
    await (
      await a.send(say("mount"))
    ).result;
    await (
      await b.send(say("mount"))
    ).result;

    await interleave(a, b, held.open);

    expect(new Set([knobsOf(a).get("mood"), knobsOf(b).get("mood")])).toEqual(
      new Set(["held", "fast"]),
    );
    await app.close();
  });

  it("two sandboxes in two sessions: each shell reaches its own provider", async () => {
    const hits: string[] = [];
    function SandboxedAgent({ label = "unset" }: { readonly label?: string }) {
      return (
        // TODO(sandbox-inbox-scope): two sessions' sandboxes with one id collide on
        // the app inbox (`sandbox:<id>` is not session-scoped), hence id={label}.
        <Sandbox id={label} provider={recordingProvider(label, hits)} allow={permissive}>
          <Shell />
        </Sandbox>
      );
    }
    const held = gate();
    const app = await appWith(
      <SandboxedAgent />,
      [
        callTool("tc-1", "shell", { command: "whoami" }, held.opened),
        callTool("tc-2", "shell", { command: "whoami" }),
        reply(),
      ],
      { extensions: [withSandbox()] },
    );
    const a = await app.createSession({ sessionId: "xa", initialProps: { label: "xa" } });
    const b = await app.createSession({ sessionId: "xb", initialProps: { label: "xb" } });

    await interleave(a, b, held.open);

    expect(hits.sort()).toEqual(["xa", "xb"]);
    await app.close();
  });

  it("one tree with two sandboxes and two named shells routes by position", async () => {
    const hits: string[] = [];
    const [ShellEU, ShellUS] = [shellFor("shell_eu"), shellFor("shell_us")];
    const eu = recordingProvider("eu", hits);
    const us = recordingProvider("us", hits);
    const app = await appWith(
      <>
        <Sandbox id="eu" provider={eu} allow={permissive}>
          <ShellEU />
        </Sandbox>
        <Sandbox id="us" provider={us} allow={permissive}>
          <ShellUS />
        </Sandbox>
      </>,
      [
        callTool("tc-1", "shell_us", { command: "whoami" }),
        callTool("tc-2", "shell_eu", { command: "whoami" }),
        reply(),
      ],
      { extensions: [withSandbox()] },
    );
    const session = await app.createSession({ sessionId: "geo" });
    await (
      await session.send(say("go"))
    ).result;

    expect(hits).toEqual(["us", "eu"]);
    await app.close();
  });

  it("a conditional tool is absent after its condition flips, in that session only", async () => {
    function ConditionalAgent() {
      const [enabled] = useKnob("probe_enabled", true);
      return <>{enabled && <WhoAmI />}</>;
    }
    const app = await appWith(<ConditionalAgent />, [reply()]);
    const a = await app.createSession({ sessionId: "ca" });
    const b = await app.createSession({ sessionId: "cb" });
    await Promise.all([a.dryRun(), b.dryRun()]);

    await knobsOf(a).set({ id: "probe_enabled", value: false });

    const toolNames = async (s: typeof a) =>
      ((await s.dryRun()).tree.declarations?.tools ?? []).map((t) => t.name);
    expect(await toolNames(a)).not.toContain("who_am_i");
    expect(await toolNames(b)).toContain("who_am_i");
    await app.close();
  });

  it("session close releases every handler the session registered", async () => {
    const app = await appWith(<TaggedAgent />, [reply()]);
    const resolverSize = () =>
      (app as unknown as { handlerResolver: { size(): number } }).handlerResolver.size();
    const before = resolverSize();
    const a = await app.createSession({ sessionId: "ra", initialProps: { tag: "ra" } });
    const b = await app.createSession({ sessionId: "rb", initialProps: { tag: "rb" } });
    await Promise.all([a.dryRun(), b.dryRun()]);
    expect(resolverSize()).toBe(before + 2);

    const scoped = (a as unknown as { bridges: { tools: ToolBridge & { release(): void } } })
      .bridges.tools;
    scoped.release();
    expect(resolverSize()).toBe(before + 1);

    await b.close();
    expect(resolverSize()).toBe(before);
    await app.close();
  });

  it("createApp({ tools: [Weather] }) registers a React-created tool without JSX", async () => {
    const Weather = createReactTool({
      name: "get_weather",
      description: "Current weather for a city.",
      inputSchema: z.object({ city: z.string() }),
      handler: ({ city }) => {
        seen.push({ sessionId: "weather", tag: city });
        return `Sunny in ${city}`;
      },
    });
    seen.length = 0;
    const app = await appWith(
      <></>,
      [callTool("tc-1", "get_weather", { city: "Lisbon" }), reply()],
      { tools: [Weather, createTool({ name: "noop", description: "Nothing." })] },
    );
    const session = await app.createSession({ sessionId: "w" });
    await (
      await session.send(say("weather?"))
    ).result;

    expect(seen).toEqual([{ sessionId: "weather", tag: "Lisbon" }]);
    // @ts-expect-error a tool that declares `use` needs a mount
    void createApp(<></>, { tools: [WhoAmI] });
    await app.close();
  });

  it("a duplicate tool name reaches the session log as DUPLICATE_TOOL_NAME", async () => {
    const app = await appWith(
      <>
        <WhoAmI />
        <WhoAmI />
      </>,
      [reply()],
    );
    const logs: { level: string; data: { code?: string } }[] = [];
    const iter = app.events({ name: { exact: logEventName("loop") } })[Symbol.asyncIterator]();
    void (async () => {
      for (let next = await iter.next(); !next.done; next = await iter.next()) {
        logs.push(next.value.payload as (typeof logs)[number]);
      }
    })();
    const session = await app.createSession({ sessionId: "dup" });
    await (
      await session.send(say("hi"))
    ).result;

    const logged = await waitFor(() => logs.find((l) => l.data.code === "DUPLICATE_TOOL_NAME"));
    expect(logged.level).toBe("error");
    await iter.return?.();
    await app.close();
  });
});

const permissive = { read: ["**"], write: ["**"], exec: { allow: ["**"] } } as const;

function recordingProvider(label: string, hits: string[]) {
  return fakeSandboxProvider({
    execHandler: () => {
      hits.push(label);
      return { stdout: label };
    },
  });
}

const shellFor = (name: string) =>
  createReactTool({
    name,
    description: "Run a command in the enclosing sandbox.",
    inputSchema: z.object({ command: z.string() }),
    use: () => ({ sandbox: useSandbox() }),
    handler: async ({ command }, { use }) => (await use.sandbox!.exec({ command })).stdout,
  });

const Shell = shellFor("shell");

const knobsOf = (session: unknown) =>
  (session as { bridges: { knobs: KnobsHarness } }).bridges.knobs;
