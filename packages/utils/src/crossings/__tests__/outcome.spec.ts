import { Cause, Exit, FiberId } from "effect";
import { describe, expect, it } from "vitest";
import { Aborted, OwnerClosed } from "../errors.js";
import { settle, toResult } from "../outcome.js";
import { useCrossingsHarness } from "./harness.js";

class Typed extends Error {
  readonly _tag = "Typed";
}

const interrupted = Exit.interrupt(FiberId.none);

useCrossingsHarness();

describe("errors", () => {
  it("OwnerClosed and Aborted are tagged Errors", () => {
    const aborted = new Aborted("why");
    expect(new OwnerClosed()).toBeInstanceOf(Error);
    expect(new OwnerClosed()._tag).toBe("OwnerClosed");
    expect(aborted).toBeInstanceOf(Error);
    expect(aborted._tag).toBe("Aborted");
    expect(aborted.reason).toBe("why");
  });
});

describe("settle: the Promise edge", () => {
  it("returns the success value by reference", () => {
    const value = { big: true };
    expect(settle(Exit.succeed(value), undefined)).toBe(value);
  });

  it("throws the typed failure itself, instanceof intact", () => {
    const error = new Typed("t");
    const thrown = catchOf(() => settle(Exit.fail(error), undefined));
    expect(thrown).toBe(error);
    expect(thrown).toBeInstanceOf(Typed);
    expect((thrown as Error).cause).toBeUndefined();
  });

  it("throws an Error defect as itself", () => {
    const defect = new RangeError("d");
    expect(catchOf(() => settle(Exit.die(defect), undefined))).toBe(defect);
  });

  it("wraps a non-Error defect in an Error carrying it as cause", () => {
    const thrown = catchOf(() => settle(Exit.die("raw"), undefined));
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).cause).toBe("raw");
  });

  it("throws the interruption reason", () => {
    const closed = new OwnerClosed();
    const aborted = new Aborted("r");
    expect(catchOf(() => settle(interrupted, closed))).toBe(closed);
    expect(catchOf(() => settle(interrupted, aborted))).toBe(aborted);
  });

  it("parallel failures: throws the first typed failure, unmutated", () => {
    const first = new Typed("1");
    const cause = Cause.parallel(Cause.fail(first), Cause.fail(new Typed("2")));
    const thrown = catchOf(() => settle(Exit.failCause(cause), undefined));
    expect(thrown).toBe(first);
    expect(Object.hasOwn(first, "cause")).toBe(false);
  });

  it("a typed failure wins over a parallel defect", () => {
    const error = new Typed("t");
    const cause = Cause.parallel(Cause.die("d"), Cause.fail(error));
    expect(catchOf(() => settle(Exit.failCause(cause), undefined))).toBe(error);
  });

  it("self-interruption (no owner interruption) is a defect, not OwnerClosed", () => {
    const thrown = catchOf(() => settle(interrupted, undefined));
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(OwnerClosed);
  });
});

describe("toResult: the same outcomes as a value", () => {
  it("maps each outcome", () => {
    const error = new Typed("t");
    const closed = new OwnerClosed();
    expect(toResult(Exit.succeed(1), undefined)).toEqual({ ok: true, value: 1 });
    expect(toResult(Exit.fail(error), undefined)).toEqual({
      ok: false,
      error,
      cause: Cause.fail(error),
    });
    expect(toResult(Exit.die("d"), undefined)).toEqual({
      ok: false,
      defect: "d",
      cause: Cause.die("d"),
    });
    expect(toResult(interrupted, closed)).toEqual({ ok: false, interrupted: true, reason: closed });
  });

  it("keeps the typed failure's identity", () => {
    const error = new Typed("t");
    const result = toResult(Exit.fail(error), undefined);
    expect(!result.ok && "error" in result && result.error).toBe(error);
  });
});

function catchOf(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}
