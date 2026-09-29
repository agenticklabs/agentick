import { describe, expect, it } from "vitest";
import { positionalInput } from "../positional-input.js";

interface SetInput {
  readonly key: string;
  readonly value: unknown;
}

describe("positionalInput", () => {
  it("passes the object form through unchanged", () => {
    const input = {
      key: "plan",
      value: "Pro",
    };
    expect(positionalInput<SetInput>("state.set", ["key", "value"], [input])).toBe(input);
  });

  it("builds the input from positional arguments in field order", () => {
    expect(positionalInput<SetInput>("state.set", ["key", "value"], ["plan", "Pro"])).toEqual({
      key: "plan",
      value: "Pro",
    });
  });

  it("keeps a positional undefined value as a present field", () => {
    const input = positionalInput<SetInput>("state.set", ["key", "value"], ["plan", undefined]);
    expect("value" in input).toBe(true);
  });

  it("accepts a lone identifier when that is the whole input", () => {
    expect(positionalInput<{ key: string }>("state.delete", ["key"], ["plan"])).toEqual({
      key: "plan",
    });
  });

  it("rejects a positional call missing a field", () => {
    expect(() => positionalInput<SetInput>("state.set", ["key", "value"], ["plan"])).toThrow(
      "state.set: call state.set(key, value) or state.set({ key, value }); got (string)",
    );
  });

  it("rejects an object followed by more arguments", () => {
    expect(() =>
      positionalInput<SetInput>("state.set", ["key", "value"], [{ key: "plan", value: 1 }, "x"]),
    ).toThrow(TypeError);
  });

  it("rejects a non-string identifier and no arguments", () => {
    expect(() => positionalInput<SetInput>("state.set", ["key", "value"], [1, "x"])).toThrow(
      "got (number, string)",
    );
    expect(() => positionalInput<SetInput>("state.set", ["key", "value"], [])).toThrow(
      "got no arguments",
    );
  });
});
