/**
 * `<Model>` and `model:resolve` at the adopter's entry point: `createApp`,
 * scripted adapters, and the fake executor where a step must call a tool.
 * The invariant under test: the model a step resolves is the only model
 * anything in that step sees.
 */

import React from "react";
import { describe, expect, it, vi } from "vitest";

import { Model, Section, System, useActiveModel, useContextInfo } from "@agentick/compiler-react";
import type { SessionHarness } from "@agentick/session";
import { Knobs, useKnob } from "@agentick/knobs/react";
import { Timeline } from "@agentick/timeline/react";
import { FakeLanguageModelExecutor, LanguageModelExecutor } from "@agentick/model-executor";
import { scriptedAdapter, type ScriptedAdapter } from "@agentick/model/testing";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { spyTelemetrySink } from "@agentick/runtime/testing";
import type {
  AppHarnessProtocol,
  ExecutionTarget,
  LanguageModelInput,
  ModelSource,
  ProtocolEvent,
  RegisteredModel,
} from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

import { createApp } from "../react.js";
import { createTelemetry } from "../telemetry-wiring.js";

const hi = [{ role: "user" as const, content: "hi" }];

function adapter(
  text: string,
  capabilities: ExecutionTarget["capabilities"] = {},
): ScriptedAdapter {
  return scriptedAdapter(text, {
    provider: text,
    target: {
      kind: "language-model",
      provider: text,
      modelId: `${text}-v1`,
      capabilities: {
        supportsTools: true,
        supportsStreaming: true,
        supportsJsonSchema: true,
        ...capabilities,
      },
    },
  });
}

function agentWith(model?: ModelSource) {
  return function Agent() {
    return (
      <>
        {model !== undefined ? <Model model={model} /> : null}
        <System>Be terse.</System>
        <Timeline />
      </>
    );
  };
}

async function reply(
  app: AppHarnessProtocol,
  input: Parameters<Awaited<ReturnType<AppHarnessProtocol["createSession"]>>["send"]>[0] = {
    messages: hi,
  },
) {
  const session = await app.createSession();
  return (await (await session.send(input)).result).response;
}

/** A fake executor scripted to call `knob_set` once, then answer. */
async function knobSetter(name: string, value: unknown, target: ExecutionTarget) {
  const exec = new FakeLanguageModelExecutor(
    `knob-setter-${Math.random()}`,
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    {
      target,
      scripted: [
        {
          result: {
            specVersion: "2026-05-08",
            output: [blocks.toolUse("tc-knob", "knob_set", { name, value })],
            stopReason: "tool_use",
            usage: {
              inputTokens: 1,
              outputTokens: 1,
              totalTokens: 2,
            },
            toolCalls: [{ id: "tc-knob", name: "knob_set", input: { name, value } }],
          },
        },
        {
          result: {
            specVersion: "2026-05-08",
            output: [blocks.text("fast answered")],
            stopReason: "end",
          },
        },
      ],
    },
  );
  await exec.ready;
  const model: RegisteredModel = { modelExecutor: exec, target };
  return model;
}

function collectLogs(app: AppHarnessProtocol) {
  const logs: ProtocolEvent[] = [];
  let stopped = false;
  void (async () => {
    for await (const event of app.events({ name: { wildcard: "*:signal:log" } })) {
      if (stopped) return;
      logs.push(event);
    }
  })().catch(() => undefined);
  const codes = () =>
    logs.map((e) => ((e.payload as { data?: { code?: string } }).data ?? {}).code);
  return {
    codes,
    stop: () => {
      stopped = true;
    },
  };
}

const messageCount = (a: ScriptedAdapter) => (a.seenParams() as LanguageModelInput).messages.length;

describe("<Model> — the tree declares the step's model", () => {
  it("a tree-declared <Model> answers on an app created with no model", async () => {
    const app = await createApp(React.createElement(agentWith(adapter("tree"))), {});
    expect(await reply(app)).toBe("tree");
    await app.closeApp();
  });

  it("neither tree, send, session nor app declares a model: send rejects with NoModelForExecutionError naming <Model>", async () => {
    const app = await createApp(React.createElement(agentWith()), {});
    const session = await app.createSession();
    await expect((await session.send({ messages: hi })).result).rejects.toMatchObject({
      _tag: "NoModelForExecutionError",
      message: expect.stringContaining("<Model"),
    });
    await app.closeApp();
  });

  it("tree beats send beats session beats app", async () => {
    const withTree = await createApp(React.createElement(agentWith(adapter("tree"))), {
      model: adapter("app"),
    });
    const treeSession = await withTree.createSession({ model: adapter("session") });
    const treeReply = await treeSession.send({ messages: hi, model: adapter("send") });
    expect((await treeReply.result).response).toBe("tree");
    await withTree.closeApp();

    const app = await createApp(React.createElement(agentWith()), { model: adapter("app") });
    const session = await app.createSession({ model: adapter("session") });
    expect(
      (await (await session.send({ messages: hi, model: adapter("send") })).result).response,
    ).toBe("send");
    expect((await (await session.send({ messages: hi })).result).response).toBe("session");
    expect(await reply(app)).toBe("app");
    await app.closeApp();
  });

  it("a tree-only app streams by default", async () => {
    const app = await createApp(React.createElement(agentWith(adapter("streamed"))), {});
    const session = await app.createSession();
    const handle = await session.send({ messages: hi });
    const types: string[] = [];
    for await (const event of handle.events()) types.push(event.type);
    expect(types).toContain("content-delta");
    await app.closeApp();
  });

  it("<Model temperature> without model tunes the app model", async () => {
    function Agent() {
      return (
        <>
          <Model temperature={0} maxOutputTokens={64} />
          <Timeline />
        </>
      );
    }
    const appModel = adapter("app");
    const app = await createApp(<Agent />, { model: appModel });
    expect(await reply(app)).toBe("app");
    expect((appModel.seenParams() as LanguageModelInput).parameters).toMatchObject({
      temperature: 0,
      maxOutputTokens: 64,
    });
    await app.closeApp();
  });

  it("two <Model model> in one render: the last wins with a MULTIPLE_MODEL_DECLARATIONS warning", async () => {
    function Agent() {
      return (
        <>
          <Model model={first} />
          <Model model={second} />
          <Timeline />
        </>
      );
    }
    const first = adapter("first");
    const second = adapter("second");
    const app = await createApp(<Agent />, {});
    const logs = collectLogs(app);
    expect(await reply(app)).toBe("second");
    await vi.waitFor(() => expect(logs.codes()).toContain("MULTIPLE_MODEL_DECLARATIONS"));
    logs.stop();
    await app.closeApp();
  });

  it("a tree model shadowing an explicit send model logs MODEL_SHADOWED once", async () => {
    const app = await createApp(React.createElement(agentWith(adapter("tree"))), {});
    const logs = collectLogs(app);
    const session = await app.createSession();
    await (
      await session.send({ messages: hi, model: adapter("send") })
    ).result;
    await (
      await session.send({ messages: hi, model: adapter("send") })
    ).result;
    await vi.waitFor(() => expect(logs.codes()).toContain("MODEL_SHADOWED"));
    expect(logs.codes().filter((c) => c === "MODEL_SHADOWED")).toHaveLength(1);
    logs.stop();
    await app.closeApp();
  });
});

describe("<Model> — the model is state", () => {
  it("a knob set by the model swaps the provider on the next step of the same execution", async () => {
    const deep = adapter("deep");
    const fast = await knobSetter("hard_problem", true, {
      kind: "language-model",
      provider: "fast",
      modelId: "fast-v1",
      capabilities: { supportsTools: true, supportsStreaming: true },
    });
    function Agent() {
      const [hard] = useKnob("hard_problem", false, { description: "Needs deep reasoning" });
      return (
        <>
          <Model model={hard ? deep : fast} />
          <Knobs />
          <Timeline />
        </>
      );
    }
    const app = await createApp(<Agent />, {});
    const session = await app.createSession();
    const result = await (await session.send({ messages: hi })).result;
    expect(result.response).toBe("deep");
    expect(Object.keys(result.byModel ?? {})).toEqual(
      expect.arrayContaining([expect.stringContaining("fast"), expect.stringContaining("deep")]),
    );
    await app.closeApp();
  });

  it("a knob set between sends swaps the model on the next send", async () => {
    const fast = adapter("fast");
    const deep = adapter("deep");
    function Agent() {
      const [hard] = useKnob("hard_problem", false);
      return (
        <>
          <Model model={hard ? deep : fast} />
          <Timeline />
        </>
      );
    }
    const app = await createApp(<Agent />, {});
    const session = await app.createSession();
    expect((await (await session.send({ messages: hi })).result).response).toBe("fast");
    await session.knobs.set({ id: "hard_problem", value: true });
    expect((await (await session.send({ messages: hi })).result).response).toBe("deep");
    await app.closeApp();
  });

  it("a smaller-window swap re-budgets <Timeline maxTokens> before the request, and useActiveModel reports it", async () => {
    const tiny = adapter("tiny", { contextWindow: 120 });
    const big = await knobSetter("small", true, {
      kind: "language-model",
      provider: "big",
      modelId: "big-v1",
      capabilities: { supportsTools: true, supportsStreaming: true, contextWindow: 1_000_000 },
    });
    const seenByRender: (string | undefined)[] = [];
    function Agent() {
      const [small] = useKnob("small", false);
      const active = useActiveModel();
      const window = useContextInfo()?.contextWindow ?? 1_000_000;
      seenByRender.push(active?.modelId);
      return (
        <>
          <Model model={small ? tiny : big} />
          <Knobs />
          <Timeline maxTokens={Math.floor(window / 2)} strategy="truncate" />
        </>
      );
    }
    const app = await createApp(<Agent />, {});
    const session = await app.createSession();
    const long = "x".repeat(400);
    const result = await (
      await session.send({
        messages: [1, 2, 3, 4, 5].map((n) => ({ role: "user" as const, content: `${n} ${long}` })),
      })
    ).result;
    expect(result.response).toBe("tiny");
    expect(messageCount(tiny)).toBeLessThan(5);
    expect(seenByRender.at(-1)).toBe("tiny-v1");
    await app.closeApp();
  });

  it("a flip-flopping tree stops after one re-render and logs MODEL_RESOLUTION_UNSTABLE", async () => {
    const a = adapter("a");
    const b = adapter("b");
    let renders = 0;
    function Agent() {
      renders += 1;
      const active = useActiveModel();
      return (
        <>
          <Model model={active?.modelId === "a-v1" ? b : a} />
          <Timeline />
        </>
      );
    }
    const app = await createApp(<Agent />, { model: adapter("app") });
    const logs = collectLogs(app);
    const session = await app.createSession();
    const before = renders;
    const response = (await (await session.send({ messages: hi })).result).response;
    expect(["a", "b"]).toContain(response);
    expect(renders - before).toBeLessThanOrEqual(3);
    await vi.waitFor(() => expect(logs.codes()).toContain("MODEL_RESOLUTION_UNSTABLE"));
    logs.stop();
    await app.closeApp();
  });

  it("useActiveModel and useContextInfo see the tree-declared model on the first render of a model-less app", async () => {
    const seen: { modelId?: string; window?: number }[] = [];
    const tree = adapter("tree", { contextWindow: 4096 });
    function Agent() {
      const active = useActiveModel();
      const info = useContextInfo();
      seen.push({ modelId: active?.modelId, window: info?.contextWindow });
      return (
        <>
          <Model model={tree} />
          <Timeline />
        </>
      );
    }
    const app = await createApp(<Agent />, {});
    const before = seen.length;
    await reply(app);
    expect(seen.slice(before + 1)[0]).toEqual({ modelId: "tree-v1", window: 4096 });
    await app.closeApp();
  });

  it("session.reflect and dry-run projection use the tree-declared model", async () => {
    const tree = adapter("tree");
    const app = await createApp(React.createElement(agentWith(tree)), {});
    const session = await app.createSession();
    const dry = await session.dryRun();
    expect(dry.request).toBeDefined();
    expect(tree.seenParams()).toBe(dry.request);
    const reflection = await (session as unknown as SessionHarness).reflect({
      instructions: "title this",
    });
    expect(reflection.text).toBe("tree");
    await app.closeApp();
  });
});

describe("model:resolve — interceptors reach every model", () => {
  it("app interceptors and telemetry fire for the tree-declared model", async () => {
    const providers: (string | undefined)[] = [];
    const used: (string | undefined)[] = [];
    const spy = spyTelemetrySink();
    const app = await createApp(React.createElement(agentWith(adapter("tree"))), {
      hooks: {
        onBeforeModelGenerateStream: (input) => {
          providers.push((input as { target: ExecutionTarget }).target.provider);
        },
      },
      telemetry: createTelemetry({ serviceName: "model-component" }, spy),
    });
    app.use(async (input, next, ctx) => {
      if (ctx.op === "ModelGenerateStream") {
        used.push((input as { target: ExecutionTarget }).target.provider);
      }
      return next(input);
    });
    expect(await reply(app)).toBe("tree");
    expect(providers).toEqual(["tree"]);
    expect(used).toEqual(["tree"]);
    expect(spy.spans.some((s) => s.attributes.get("gen_ai.request.model") === "tree-v1")).toBe(
      true,
    );
    await app.closeApp();
  });

  it("session.model.use persists across a tree-declared swap", async () => {
    const fast = adapter("fast");
    const deep = adapter("deep");
    function Agent() {
      const [hard] = useKnob("hard_problem", false);
      return (
        <>
          <Model model={hard ? deep : fast} />
          <Timeline />
        </>
      );
    }
    const app = await createApp(<Agent />, {});
    const session = await app.createSession();
    const providers: (string | undefined)[] = [];
    session.model.use(async (input, next) => {
      providers.push((input as { target: ExecutionTarget }).target.provider);
      return next(input);
    });
    await (
      await session.send({ messages: hi })
    ).result;
    await session.knobs.set({ id: "hard_problem", value: true });
    await (
      await session.send({ messages: hi })
    ).result;
    expect(providers).toEqual(["fast", "deep"]);
    await app.closeApp();
  });

  it("onAfterModelResolve pins the model over a tree <Model>, and the render sees the pin", async () => {
    const pinned = adapter("pinned");
    const tree = adapter("tree");
    const seen: (string | undefined)[] = [];
    function Agent() {
      seen.push(useActiveModel()?.modelId);
      return (
        <>
          <Model model={tree} />
          <Timeline />
        </>
      );
    }
    const close = vi.spyOn(LanguageModelExecutor.prototype, "close");
    const realized = vi.spyOn(LanguageModelExecutor.prototype, "adoptTelemetry");
    const app = await createApp(<Agent />, { hooks: { onAfterModelResolve: () => pinned } });
    expect(await reply(app)).toBe("pinned");
    expect(tree.calls()).toBe(0);
    expect(seen.at(-1)).toBe("pinned-v1");
    await app.closeApp();
    expect(close.mock.calls.length).toBe(realized.mock.calls.length);
  });

  it("cache screening and output strategy follow the resolved model", async () => {
    const cached = adapter("cached", {
      supportsJsonSchema: false,
      cache: { explicit: { kind: "breakpoint", maxBoundaries: 4 } },
    });
    const plain = adapter("plain");
    function Agent() {
      return (
        <>
          <Model model={plain} />
          <Section id="prefix" cache={{ ttlMs: 300_000 }}>
            A stable prefix worth caching.
          </Section>
          <Timeline />
        </>
      );
    }
    const app = await createApp(<Agent />, { hooks: { onAfterModelResolve: () => cached } });
    const session = await app.createSession();
    const schema = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value: unknown) => ({ value }),
      },
    } as const;
    await (await session.send({ messages: hi, output: schema })).result.catch(() => undefined);

    expect(plain.calls()).toBe(0);
    const sent = cached.seenParams() as LanguageModelInput;
    expect(JSON.stringify(sent.messages)).toContain("300000");
    expect(sent.tools?.map((t) => t.name)).toContain("submit_result");
    await app.closeApp();
  });
});

describe("<Model> — the realized executors are released", () => {
  it("a swapped-out adapter's executor is released when the execution settles", async () => {
    const close = vi.spyOn(LanguageModelExecutor.prototype, "close");
    const fast = adapter("fast");
    const deep = adapter("deep");
    function Agent() {
      const [hard] = useKnob("hard_problem", false);
      return (
        <>
          <Model model={hard ? deep : fast} />
          <Timeline />
        </>
      );
    }
    const app = await createApp(<Agent />, {});
    const session = await app.createSession();
    await (
      await session.send({ messages: hi })
    ).result;
    await session.knobs.set({ id: "hard_problem", value: true });
    await (
      await session.send({ messages: hi })
    ).result;
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    await app.closeApp();
  });

  it("an adapter created inline every render still answers and leaks no executors", async () => {
    const close = vi.spyOn(LanguageModelExecutor.prototype, "close");
    const realized = vi.spyOn(LanguageModelExecutor.prototype, "adoptTelemetry");
    function Agent() {
      return (
        <>
          <Model model={adapter("inline")} />
          <Timeline />
        </>
      );
    }
    const app = await createApp(<Agent />, {});
    const session = await app.createSession();
    for (let i = 0; i < 3; i++) {
      expect((await (await session.send({ messages: hi })).result).response).toBe("inline");
    }
    await session.close();
    await vi.waitFor(() => expect(close.mock.calls.length).toBe(realized.mock.calls.length));
    await app.closeApp();
  });
});
