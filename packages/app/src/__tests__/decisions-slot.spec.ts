/**
 * The `decisions` slot (ADR 112) resolves like `images`: a bare adapter becomes
 * a DecisionModelExecutor on the app's substrate; a pre-built executor is kept.
 */

import React from "react";
import { describe, expect, it } from "vitest";
import type { DecisionModelAdapter } from "@agentick/spec";
import { SPEC_VERSION, decisions } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";

import { createApp } from "../react.js";

const Agent = () => React.createElement("message", { role: "user" }, "hello");

async function mkExecutor() {
  const exec = new FakeLanguageModelExecutor(
    "dec-slot-exec",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    {
      scripted: [
        { result: { specVersion: SPEC_VERSION, output: [blocks.text("ok")], stopReason: "end" } },
      ],
    },
  );
  await exec.ready;
  return exec;
}

const adapter: DecisionModelAdapter = {
  provider: "stub",
  target: { kind: "decision-model", provider: "stub", modelId: "dec-1" },
  async decide(input) {
    const answers = Object.fromEntries(
      Object.keys(input.questions).map((n) => [n, { type: "noul", probability: 0.5 }]),
    );
    return { specVersion: SPEC_VERSION, output: [blocks.json(answers)], answers: answers as never };
  },
};

describe("createApp({ decisions })", () => {
  it("wraps a bare adapter in the family executor and answers through model:decide", async () => {
    const app = await createApp(React.createElement(Agent), {
      modelExecutor: await mkExecutor(),
      decisions: adapter,
    });
    expect(app.decisions?.family).toBe("decision-model");
    expect(app.decisions?.target.modelId).toBe("dec-1");
    const result = await app.decisions!.decide({
      state: "x",
      questions: { q: decisions.noul("?") },
    });
    expect(result.answers.q.probability).toBe(0.5);
    await app.close();
  });

  it("is absent when the slot is", async () => {
    const app = await createApp(React.createElement(Agent), { modelExecutor: await mkExecutor() });
    expect(app.decisions).toBeUndefined();
    await app.close();
  });
});
