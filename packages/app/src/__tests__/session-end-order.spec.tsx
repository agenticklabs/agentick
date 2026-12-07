/**
 * A session extension's release runs while the session's harnesses still answer.
 *
 * Extensions are installed on top of the session's harnesses, so they come off
 * first. Released after the harnesses closed, a release that calls into one (an
 * MCP server's prompt surface removing what it registered) met OwnerClosed, and
 * with nothing awaiting it that rejection ended the process at the first
 * eviction.
 */

import React from "react";
import { describe, expect, it } from "vitest";

import { createApp } from "../react.js";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import type { ContentBlock, PromptsHarnessProtocol, SessionExtension } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { definePrompts, hydrateFrom } from "@agentick/prompts";

const Agent = () => React.createElement("message", { role: "user" }, "hello");

async function mkExecutor() {
  const exec = new FakeLanguageModelExecutor(
    "end-order-exec",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    {
      scripted: [
        {
          result: {
            specVersion: "2026-05-08",
            output: [blocks.text("ok") satisfies ContentBlock],
            stopReason: "end",
          },
        },
      ],
    },
  );
  await exec.ready;
  return exec;
}

/** On release, removes a prompt from the session's prompts harness — what an MCP prompt surface does — and records how that went. */
function releaseThatRemovesAPrompt(outcomes: string[]): SessionExtension {
  return {
    name: "release-that-writes",
    target: "session",
    install(installer) {
      const prompts = installer.getNamespace<PromptsHarnessProtocol>("prompts");
      installer.onClose(async () => {
        try {
          await prompts?.remove({ name: "absent" });
          outcomes.push("answered");
        } catch (cause) {
          outcomes.push(`refused: ${(cause as Error).name}`);
        }
      });
    },
  };
}

describe("a session extension's release", () => {
  it("runs before the session's harnesses close, when the session ends", async () => {
    const outcomes: string[] = [];
    const app = await createApp(<Agent />, {
      modelExecutor: await mkExecutor(),
      prompts: definePrompts({ hydrate: hydrateFrom([]) }),
      extensions: [releaseThatRemovesAPrompt(outcomes)],
    });
    const session = await app.createSession({ sessionId: "ends" });
    await session.end({ reason: "closed" });
    expect(outcomes).toEqual(["answered"]);
    await app.closeApp();
  });

  it("runs before the session's harnesses close, when it is evicted", async () => {
    const outcomes: string[] = [];
    const app = await createApp(<Agent />, {
      modelExecutor: await mkExecutor(),
      prompts: definePrompts({ hydrate: hydrateFrom([]) }),
      extensions: [releaseThatRemovesAPrompt(outcomes)],
    });
    const session = await app.createSession({ sessionId: "evicted" });
    await session.end({ reason: "evicted" });
    expect(outcomes).toEqual(["answered"]);
    await app.closeApp();
  });

  it("runs before the session's harnesses close, when the app closes", async () => {
    const outcomes: string[] = [];
    const app = await createApp(<Agent />, {
      modelExecutor: await mkExecutor(),
      prompts: definePrompts({ hydrate: hydrateFrom([]) }),
      extensions: [releaseThatRemovesAPrompt(outcomes)],
    });
    await app.createSession({ sessionId: "app-closes" });
    await app.closeApp();
    expect(outcomes).toEqual(["answered"]);
  });
});
