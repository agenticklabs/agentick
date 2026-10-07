import type { EntryVisibility, MessageEntry, SessionMessage, TimelineEntry } from "@agentick/spec";
import { text } from "@agentick/spec/blocks";
import { describe, expect, it } from "vitest";
import { echoTool } from "../../__conformance__/fixtures.ts";
import { Owner } from "../../runtime/owner.ts";
import { memoryStores, timelineKey, type Stores } from "../../stores/index.ts";
import { rootContext } from "../../substrate/memory.ts";
import { collect } from "../collect.ts";
import { renderFixpoint, type PostCollection } from "../fixpoint.ts";
import { agent, entry, message, model, system, timeline, tool, type AgentNode } from "../ir.ts";

const said = (id: string, words: string, visibility?: EntryVisibility): TimelineEntry => ({
  kind: "message",
  message: { id, role: "user", content: [text(words)], ts: 0 },
  ...(visibility ? { visibility } : {}),
});

const boundary = (executionId: string): TimelineEntry => ({
  kind: "boundary",
  ts: 0,
  boundary: { executionId, outcome: "succeeded", stopReason: "end" },
});

const ids = (entries: readonly MessageEntry[]) => entries.map((e) => e.id);

async function render(
  stores: Stores,
  nodes: () => readonly AgentNode[],
  steps: PostCollection[] = [],
) {
  return renderFixpoint(
    rootContext(new Owner("t")),
    { stores, sessionId: "s1" },
    agent(nodes),
    steps,
  );
}

describe("constraint 1 — collect is pure over resolved nodes", () => {
  it("collect takes the resolved nodes and nothing else", async () => {
    const { tree } = collect([system("s"), entry(said("a", "one")), entry(said("b", "two"))]);
    expect(collect.length).toBe(1);
    expect(tree.context.entries).toEqual([
      { kind: "message", role: "system", content: [text("s")] },
      { kind: "message", id: "a", role: "user", content: [text("one")] },
      { kind: "message", id: "b", role: "user", content: [text("two")] },
    ]);
    expect(tree.declarations).toEqual({ tools: [] });
  });

  it("message(m) is entry() with kind message", () => {
    const m: SessionMessage = { id: "m", role: "assistant", content: [text("hi")], ts: 1 };
    expect(message(m)).toEqual(entry({ kind: "message", message: m }));
  });

  it("the context keeps entries in the order the render placed them; an entry outside timeline() is placed, not an error", async () => {
    const stores = memoryStores();
    await stores.timeline.put("s1", said("t1", "from the store"));
    const collected = await render(stores, () => [
      entry(said("pre", "before the conversation")),
      timeline(),
      entry(said("post", "after the conversation")),
    ]);
    expect(ids(collected.tree.context.entries)).toEqual(["pre", "t1", "post"]);
  });
});

describe("constraint 1 — timeline() is a render-time placement", () => {
  it("resolves against the pass's snapshot: a put between renders appears on the next render", async () => {
    const stores = memoryStores();
    const nodes = () => [timeline()];
    expect(ids((await render(stores, nodes)).tree.context.entries)).toEqual([]);
    await stores.timeline.put("s1", said("x", "later"));
    expect(ids((await render(stores, nodes)).tree.context.entries)).toEqual(["x"]);
  });

  it("tracks the timeline read only when timeline() is placed", async () => {
    const stores = memoryStores();
    const seen: string[][] = [];
    const observe: PostCollection = async (_, ctx) => (seen.push([...ctx.reads]), []);
    await render(stores, () => [system("no conversation")], [observe]);
    await render(stores, () => [system("with"), timeline()], [observe]);
    expect(seen).toEqual([[], [timelineKey("s1")]]);
  });

  it("places every entry but visibility log; lowering drops observer entries and boundaries", async () => {
    const stores = memoryStores();
    await stores.timeline.put("s1", said("log", "for the log", "log"));
    await stores.timeline.put("s1", said("obs", "for observers", "observer"));
    await stores.timeline.put("s1", said("int", "internal", "internal"));
    await stores.timeline.put("s1", boundary("e1"));
    await stores.timeline.put("s1", said("mod", "model", "model"));
    const collected = await render(stores, () => [timeline()]);
    expect(ids(collected.tree.context.entries)).toEqual(["int", "mod"]);
  });

  it("a declared tool becomes a model-exposed ToolDeclaration carrying its schemas, and joins the tool map", async () => {
    const lookup = echoTool("lookup");
    const collected = await render(memoryStores(), () => [timeline(), tool(lookup)]);
    expect(collected.tree.declarations?.tools).toEqual([
      {
        id: "lookup",
        name: "lookup",
        description: "lookup",
        inputSchema: lookup.input,
        outputSchema: lookup.output,
        exposure: ["model"],
      },
    ]);
    expect([...collected.tools.keys()]).toEqual(["lookup"]);
  });

  it("model() settings reach the tree's config; the last placement wins per field", () => {
    const { tree } = collect([
      model({ temperature: 0.2, maxOutputTokens: 10 }),
      model({ temperature: 0.7 }),
    ]);
    expect(tree.config).toEqual({ temperature: 0.7, maxOutputTokens: 10 });
  });
});
