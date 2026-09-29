import { describe, expect, it } from "vitest";

import { system } from "@agentick/compiler";
import { scriptedAdapter } from "@agentick/model/testing";
import { hydrateFrom, withSkills } from "@agentick/skills";
import type { ReconcileDiagnostic } from "@agentick/spec";
import { timeline } from "@agentick/timeline";

import { createApp } from "../create-app.js";

interface ProviderRequest {
  readonly messages: readonly { readonly role: string; readonly content: unknown }[];
}

describe("skills.run in the model request", () => {
  it("enters after the conversation as a user turn, leaving the system prompt untouched", async () => {
    const requests: ProviderRequest[] = [];
    const codes: string[] = [];
    const app = await createApp(() => [system("You are a reviewer."), timeline()], {
      model: scriptedAdapter("ok"),
      hooks: {
        onBeforeModelProviderRequest: (request: unknown) => {
          requests.push(structuredClone(request) as ProviderRequest);
        },
      },
      onDiagnostic: (diagnostic: ReconcileDiagnostic) => codes.push(diagnostic.code),
      extensions: [
        withSkills({
          hydrate: hydrateFrom([
            {
              name: "review",
              description: "Review a change",
              content: "SKILL BODY",
            },
          ]),
        }),
      ],
    });
    const session = await app.createSession();
    await (
      await session.send({ messages: [{ role: "user", content: "Hello" }] })
    ).result;
    await (
      await session.skills!.run("review", { args: { change: "diff-1" } })
    ).result;
    await app.close();

    expect(requests).toHaveLength(2);
    const [before, after] = requests.map((request) => JSON.stringify(request.messages));
    const messages = requests.at(-1)!.messages;
    expect(messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(after!.startsWith(before!.slice(0, -1))).toBe(true);
    expect(JSON.stringify(messages[3]!.content)).toContain("SKILL BODY");
    expect(JSON.stringify(messages[3]!.content)).toContain("diff-1");
    expect(codes).not.toContain("MID_STREAM_SYSTEM");
  });
});
