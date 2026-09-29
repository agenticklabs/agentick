import { TOOL_NARRATION_FIELD } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { describe, expect, it } from "vitest";

import {
  announce,
  blankCall,
  deriveLabel,
  parseArguments,
  present,
  toResult,
} from "../tool-call-part.js";

const announced = (input: Record<string, unknown>) =>
  announce(blankCall("c1", "resource_read"), "resource_read", input);

describe("deriveLabel", () => {
  it("prefers the well-known keys, in order", () => {
    expect(deriveLabel({ name: "zzz", path: "/jobs", topic: "Q3 costs" })).toBe("Q3 costs");
    expect(deriveLabel({ name: "zzz", path: "/jobs" })).toBe("/jobs");
  });

  it("falls back to any short string value when no well-known key fits", () => {
    expect(deriveLabel({ jobId: 42, customer: "Acme Corp" })).toBe("Acme Corp");
  });

  it("skips values too long to be a label", () => {
    const long = "x".repeat(81);
    expect(deriveLabel({ topic: long })).toBeUndefined();
    expect(deriveLabel({ topic: long, note: "short" })).toBe("short");
  });

  it("has nothing to say about an empty, absent, or string-free input", () => {
    expect(deriveLabel(undefined)).toBeUndefined();
    expect(deriveLabel({})).toBeUndefined();
    expect(deriveLabel({ count: 3, ok: true, topic: "" })).toBeUndefined();
  });
});

describe("toResult", () => {
  it("joins every text-bearing block with newlines", () => {
    expect(toResult([blocks.text("first"), blocks.code("second", "sql")], false).text).toBe(
      "first\nsecond",
    );
  });

  it("skips blocks that carry no text, keeping them in the content", () => {
    const content = [blocks.image(blocks.source.url("https://x/y.png")), blocks.text("caption")];
    expect(toResult(content, false)).toEqual({ content, text: "caption", isError: false });
  });

  it("an empty or text-free result has empty text", () => {
    expect(toResult([], true)).toEqual({ content: [], text: "", isError: true });
    expect(toResult([blocks.text("")], false).text).toBe("");
  });
});

describe("parseArguments", () => {
  it("an empty buffer is an empty input, and JSON that is not an object is kept raw", () => {
    expect(parseArguments("")).toEqual({});
    expect(parseArguments("[1,2]")).toEqual({ raw: "[1,2]" });
    expect(parseArguments('{"a":1}')).toEqual({ a: 1 });
  });
});

describe("narration on an announced call", () => {
  it("the model's narration outranks an argument that would otherwise label the call", () => {
    const part = announced({
      uri: "app://me",
      [TOOL_NARRATION_FIELD]: "Read the current user profile to get their ID and name",
    });
    expect(part.label).toBe("Read the current user profile to get their ID and name");
    expect(part.narration).toBe("Read the current user profile to get their ID and name");
  });

  it("the narration outranks a well-known label key too", () => {
    expect(
      announced({ query: "SELECT 1", [TOOL_NARRATION_FIELD]: "Check the connection" }).label,
    ).toBe("Check the connection");
  });

  it("a call announced without narration has no narration and its label comes from its arguments", () => {
    const part = announced({ path: "/jobs" });
    expect(part.narration).toBeUndefined();
    expect(part.label).toBe("/jobs");
  });

  it("a narration long enough to be prose is not a label", () => {
    const part = announced({ path: "/jobs", [TOOL_NARRATION_FIELD]: "x".repeat(201) });
    expect(part.narration).toBeUndefined();
    expect(part.label).toBe("/jobs");
  });

  it("an empty narration is ignored", () => {
    expect(announced({ path: "/jobs", [TOOL_NARRATION_FIELD]: "" }).label).toBe("/jobs");
  });

  it("the narration field is not an argument", () => {
    expect(announced({ uri: "app://me", [TOOL_NARRATION_FIELD]: "why" }).input).toEqual({
      uri: "app://me",
    });
  });

  it("the server's presentation outranks the announced narration", () => {
    const part = announced({ path: "/jobs", [TOOL_NARRATION_FIELD]: "Opening jobs" });
    expect(part.label).toBe("Opening jobs");
    const presented = present(part, {
      name: "resource_read",
      summary: "Reading /jobs",
      narration: "Opening the jobs list",
    });
    expect(presented.label).toBe("Opening the jobs list");
    expect(present(part, { name: "resource_read", summary: "Reading /jobs" }).label).toBe(
      "Reading /jobs",
    );
  });
});
