/**
 * `normalizeMessages` — every message a connector delivers names the connector
 * in `metadata.source.connector`, beside whatever source the event or the
 * message carried.
 */

import { describe, expect, it } from "vitest";

import type { ConnectorSpec, MessageSource } from "@agentick/spec";

import { normalizeMessages } from "../harness.js";

declare global {
  namespace Agentick {
    interface MessageSource {
      readonly telegram?: { readonly chatId: number };
    }
  }
}

const spec: ConnectorSpec = { name: "telegram", start: () => undefined };

const sourceOf = (messages: ReturnType<typeof normalizeMessages>, i = 0) =>
  (messages[i]?.metadata as { source?: MessageSource } | undefined)?.source;

describe("normalizeMessages", () => {
  it("stamps the connector on a message with no source", () => {
    const messages = normalizeMessages(spec, { messages: "hi" });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ role: "user", content: "hi" });
    expect(sourceOf(messages)).toEqual({ connector: { name: "telegram" } });
  });

  it("stamps it beside the event's source", () => {
    const messages = normalizeMessages(spec, {
      messages: "hi",
      source: { telegram: { chatId: 42 } },
    });
    expect(sourceOf(messages)).toEqual({
      telegram: { chatId: 42 },
      connector: { name: "telegram" },
    });
  });

  it("keeps a message's own source over the event's, and stamps it too", () => {
    const messages = normalizeMessages(spec, {
      source: { telegram: { chatId: 1 } },
      messages: [
        { role: "user", content: "own", metadata: { source: { telegram: { chatId: 2 } }, seq: 9 } },
        { role: "user", content: "event's" },
      ],
    });
    expect(messages[0]?.metadata).toEqual({
      source: { telegram: { chatId: 2 }, connector: { name: "telegram" } },
      seq: 9,
    });
    expect(sourceOf(messages, 1)).toEqual({
      telegram: { chatId: 1 },
      connector: { name: "telegram" },
    });
  });

  it("names the connector itself, whatever the event claims", () => {
    const messages = normalizeMessages(spec, {
      messages: "hi",
      source: { connector: { name: "other" } },
    });
    expect(sourceOf(messages)?.connector).toEqual({ name: "telegram" });
  });
});
