import React from "react";
import { describe, expect, it } from "vitest";

import { scriptedAdapter } from "@agentick/model/testing";
import { spyTelemetrySink, type RecordedSpan } from "@agentick/runtime/testing";
import { Timeline } from "@agentick/timeline/react";
import type { ContentBlock, ToolDeclaration } from "@agentick/spec";
import { jsonSchema } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import type { ToolHandlerCtx } from "@agentick/tool-executor";

import { createApp } from "../react.js";
import { createTelemetry } from "../telemetry-wiring.js";

const search: ToolDeclaration = {
  id: "t.search",
  name: "search",
  description: "Search the knowledge base",
  inputSchema: jsonSchema({ type: "object" }),
  exposure: ["model", "dispatch"],
  handlerRef: "h.search",
};

const toolHandlers = new Map([
  [
    "h.search",
    async (_input: unknown, { ctx }: { ctx: ToolHandlerCtx }): Promise<ContentBlock[]> => {
      const hits = await ctx.trace("retrieval", () => 3);
      return [blocks.text(`${hits} hits`)];
    },
  ],
]);

async function mkApp(spy?: ReturnType<typeof spyTelemetrySink>) {
  return createApp(React.createElement(Timeline), {
    model: scriptedAdapter([{ toolCalls: [{ name: "search", input: { q: "spans" } }] }, "done"]),
    tools: [search],
    toolHandlers,
    name: "doors-app",
    ...(spy !== undefined
      ? {
          telemetry: createTelemetry(
            {
              serviceName: "doors",
              attributes: { "deploy.region": "us-east" },
            },
            spy,
          ),
        }
      : {}),
  });
}

const IDENTITY_KEYS = [
  "agentick.app.name",
  "agentick.function.id",
  "deploy.region",
  "service.name",
] as const;

function identity(span: RecordedSpan | undefined): Record<string, unknown> {
  return Object.fromEntries(IDENTITY_KEYS.map((k) => [k, span?.attributes.get(k)]));
}

const APP_IDENTITY = {
  "agentick.app.name": "doors-app",
  "agentick.function.id": "doors-app",
  "deploy.region": "us-east",
  "service.name": undefined,
};

/** The dispatch span and everything under it, as `[name, parent]` pairs. */
function dispatchSubtree(
  spans: readonly RecordedSpan[],
): (readonly [string, string | undefined])[] {
  const dispatch = spans.find((s) => s.name === "tool:command:dispatch");
  if (dispatch === undefined) return [];
  const inTree = new Set([dispatch.name]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of spans) {
      if (s.parent !== undefined && inTree.has(s.parent) && !inTree.has(s.name)) {
        inTree.add(s.name);
        grew = true;
      }
    }
  }
  return spans
    .filter((s) => inTree.has(s.name))
    .map((s) => [s.name, s.name === dispatch.name ? undefined : s.parent] as const)
    .sort(([a], [b]) => a.localeCompare(b));
}

describe("host-door operations export spans on the app's tracer", () => {
  it("session.tools.dispatch exports the dispatch span with the handler's ctx.trace span under it", async () => {
    const spy = spyTelemetrySink();
    const app = await mkApp(spy);
    const session = await app.createSession({ sessionId: "host-door" });

    await session.tools.dispatch("search", { q: "spans" });

    const dispatch = spy.spans.find((s) => s.name === "tool:command:dispatch");
    expect(dispatch?.attributes.get("agentick.tool.name")).toBe("search");
    expect(spy.spans.find((s) => s.name === "retrieval")?.parent).toBe("tool:command:dispatch");
    await app.closeApp();
  });

  it("a host-door dispatch and a model-driven dispatch produce the same span subtree", async () => {
    const hostSpy = spyTelemetrySink();
    const hostApp = await mkApp(hostSpy);
    await (
      await hostApp.createSession({ sessionId: "host" })
    ).tools.dispatch("search", {
      q: "spans",
    });

    const modelSpy = spyTelemetrySink();
    const modelApp = await mkApp(modelSpy);
    const session = await modelApp.createSession({ sessionId: "model" });
    await (
      await session.send({ messages: [{ role: "user", content: "find spans" }] })
    ).result;

    const hostTree = dispatchSubtree(hostSpy.spans);
    expect(hostTree).toContainEqual(["retrieval", "tool:command:dispatch"]);
    expect(hostTree).toEqual(dispatchSubtree(modelSpy.spans));
    await hostApp.closeApp();
    await modelApp.closeApp();
  });

  it("session bridges record on the app's tracer: timeline.append and state.set export their op spans", async () => {
    const spy = spyTelemetrySink();
    const app = await mkApp(spy);
    const session = await app.createSession({ sessionId: "bridges" });
    spy.reset();

    await session.timeline.append({
      kind: "message",
      message: {
        id: "m1",
        ts: 1,
        role: "user",
        content: [blocks.text("hi")],
      },
    });
    await session.state.set("k", 1);

    expect(spy.spans.map((s) => s.name)).toEqual(["timeline:command:append", "state:command:set"]);
    await app.closeApp();
  });

  it("host-door dispatch and state.set spans carry the app identity; service.name rides the Resource", async () => {
    const spy = spyTelemetrySink();
    const app = await mkApp(spy);
    const session = await app.createSession({ sessionId: "identity" });
    spy.reset();

    await session.tools.dispatch("search", { q: "spans" });
    await session.state.set("k", 1);

    const dispatch = spy.spans.find((s) => s.name === "tool:command:dispatch");
    const set = spy.spans.find((s) => s.name === "state:command:set");
    expect(identity(dispatch)).toEqual(APP_IDENTITY);
    expect(identity(set)).toEqual(APP_IDENTITY);
    expect(dispatch?.resource?.get("service.name")).toBe("doors");
    await app.closeApp();
  });

  it("a host-door dispatch and a model-driven dispatch carry equal identity attributes", async () => {
    const spy = spyTelemetrySink();
    const app = await mkApp(spy);
    const session = await app.createSession({ sessionId: "parity" });
    await (
      await session.send({ messages: [{ role: "user", content: "find spans" }] })
    ).result;
    const modelDriven = spy.spans.find((s) => s.name === "tool:command:dispatch");
    spy.reset();

    await session.tools.dispatch("search", { q: "spans" });

    const hostDoor = spy.spans.find((s) => s.name === "tool:command:dispatch");
    expect(identity(hostDoor)).toEqual(APP_IDENTITY);
    expect(identity(hostDoor)).toEqual(identity(modelDriven));
    await app.closeApp();
  });

  it("a send's functionId overrides inside the send and does not leak to a later host-door span", async () => {
    const spy = spyTelemetrySink();
    const app = await mkApp(spy);
    const session = await app.createSession({ sessionId: "override" });
    await (
      await session.send({
        messages: [{ role: "user", content: "find spans" }],
        telemetry: { functionId: "triage" },
      })
    ).result;
    const inSend = spy.spans.find((s) => s.name === "tool:command:dispatch");
    spy.reset();

    await session.tools.dispatch("search", { q: "spans" });

    const hostDoor = spy.spans.find((s) => s.name === "tool:command:dispatch");
    expect(inSend?.attributes.get("agentick.function.id")).toBe("triage");
    expect(hostDoor?.attributes.get("agentick.function.id")).toBe("doors-app");
    await app.closeApp();
  });

  it("with telemetry off, ctx.trace still runs its callback and the dispatch succeeds", async () => {
    const app = await mkApp();
    const session = await app.createSession({ sessionId: "dark" });

    const content = await session.tools.dispatch("search", { q: "spans" });

    expect(content).toEqual([blocks.text("3 hits")]);
    await app.closeApp();
  });
});

describe("resource attributes", () => {
  it("OTEL_RESOURCE_ATTRIBUTES and sink attributes land on the Resource, not on spans", async () => {
    const saved = process.env.OTEL_RESOURCE_ATTRIBUTES;
    process.env.OTEL_RESOURCE_ATTRIBUTES = "deployment.environment=staging";
    try {
      const spy = spyTelemetrySink();
      const app = await createApp(React.createElement(Timeline), {
        model: scriptedAdapter(["done"]),
        telemetry: createTelemetry(
          { attributes: { "deploy.region": "us-east" } },
          { ...spy, attributes: { "sink.name": "spy" } },
        ),
      });
      const session = await app.createSession({ sessionId: "resource" });
      await session.state.set("k", 1);

      const span = spy.spans.find((s) => s.name === "state:command:set");
      expect(span?.resource?.get("deployment.environment")).toBe("staging");
      expect(span?.resource?.get("sink.name")).toBe("spy");
      expect(span?.attributes.has("deployment.environment")).toBe(false);
      expect(span?.attributes.has("sink.name")).toBe(false);
      expect(span?.attributes.get("deploy.region")).toBe("us-east");
      await app.closeApp();
    } finally {
      if (saved === undefined) delete process.env.OTEL_RESOURCE_ATTRIBUTES;
      else process.env.OTEL_RESOURCE_ATTRIBUTES = saved;
    }
  });
});
