import React from "react";
import { describe, expect, it } from "vitest";

import { scriptedAdapter } from "@agentick/model/testing";
import { defineTimeline } from "@agentick/timeline";
import { Timeline } from "@agentick/timeline/react";
import type { CompactStrategy, TimelineEntry } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { waitFor } from "@agentick/utils/testing";

import { createApp } from "../react.js";

function PlainAgent() {
  return React.createElement(Timeline);
}

function userEntry(text: string): TimelineEntry {
  return {
    kind: "message",
    message: { id: `u-${text}`, role: "user", content: [blocks.text(text)], ts: 0 },
  } as TimelineEntry;
}

function gate(): { readonly wait: Promise<void>; release(): void } {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

/** Folds the projection to one summary once `hold` releases; `folds` counts runs. */
function heldSummary(hold: Promise<void>, shouldCompact?: () => boolean) {
  const state = { folds: 0 };
  const strategy: CompactStrategy = {
    source: "projection",
    run: async () => {
      state.folds += 1;
      await hold;
      return [userEntry("SUMMARY")];
    },
    ...(shouldCompact !== undefined ? { shouldCompact } : {}),
  };
  return { strategy, state };
}

const requestText = (params: unknown): string => JSON.stringify(params);

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("a send waits for a compaction fold (S1)", () => {
  it("a send during a manual compact runs after the summary lands and its request carries the compacted projection", async () => {
    const hold = gate();
    const { strategy, state } = heldSummary(hold.wait);
    const model = scriptedAdapter("ok");
    const app = await createApp(React.createElement(PlainAgent), {
      model,
      timeline: defineTimeline({ compact: strategy }),
    });
    const session = await app.createSession({ sessionId: "manual-fold" });
    await session.timeline.append(userEntry("OLD-ONE"), userEntry("OLD-TWO"));

    const folding = session.timeline.compact();
    await waitFor(() => state.folds === 1);
    const sending = session.send({ messages: [{ role: "user", content: [blocks.text("NEXT")] }] });
    await settle();
    expect(model.calls()).toBe(0);
    expect(session.status).toBe("idle");

    hold.release();
    await folding;
    await (
      await sending
    ).result;

    const request = requestText(model.requests().at(-1));
    expect(request).toContain("SUMMARY");
    expect(request).toContain("NEXT");
    expect(request).not.toContain("OLD-ONE");
    await app.closeApp();
  });

  it("a queued send during a manual compact waits for the fold too", async () => {
    const hold = gate();
    const { strategy, state } = heldSummary(hold.wait);
    const model = scriptedAdapter("ok");
    const app = await createApp(React.createElement(PlainAgent), {
      model,
      timeline: defineTimeline({ compact: strategy }),
    });
    const session = await app.createSession({ sessionId: "manual-fold-queue" });
    await session.timeline.append(userEntry("OLD-ONE"));

    const folding = session.timeline.compact();
    await waitFor(() => state.folds === 1);
    const sending = session.send({
      messages: [{ role: "user", content: [blocks.text("NEXT")] }],
      onBusy: "queue",
    });
    await settle();
    expect(model.calls()).toBe(0);

    hold.release();
    await folding;
    await (
      await sending
    ).result;
    expect(requestText(model.requests().at(-1))).not.toContain("OLD-ONE");
    await app.closeApp();
  });

  it("a send during the threshold fold runs after the summary lands and its request carries the compacted projection", async () => {
    const hold = gate();
    let asked = 0;
    const { strategy, state } = heldSummary(hold.wait, () => ++asked === 1);
    const model = scriptedAdapter("ok");
    const app = await createApp(React.createElement(PlainAgent), {
      model,
      timeline: defineTimeline({ compact: strategy }),
    });
    const session = await app.createSession({ sessionId: "threshold-fold" });

    const first = await session.send({
      messages: [{ role: "user", content: [blocks.text("OLD-ONE")] }],
    });
    await waitFor(() => state.folds === 1);
    await session.send({ messages: [{ role: "user", content: [blocks.text("NEXT")] }] });
    await settle();
    expect(model.calls()).toBe(1);

    hold.release();
    await first.result;
    await waitFor(() => model.calls() === 2 && session.status === "idle");

    const request = requestText(model.requests().at(-1));
    expect(request).toContain("SUMMARY");
    expect(request).toContain("NEXT");
    expect(request).not.toContain("OLD-ONE");
    await app.closeApp();
  });
});
