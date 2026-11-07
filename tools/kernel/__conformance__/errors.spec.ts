import { describe, expect, it } from "vitest";
import { AskClosed } from "../loop/asks.ts";
import { LeaseLost, Parked } from "../loop/step.ts";
import { ConnectorExists, ConnectorStopped } from "../connector/connector.ts";
import { EventsOverflow } from "../host/host.ts";
import { ExecutionNotFound, LeaseHeld } from "../host/lease.ts";
import { UnknownOperation } from "../harness/harness.ts";
import { isTag } from "../runtime/errors.ts";
import { operation } from "../runtime/operation.ts";
import { OwnerClosed, Owner } from "../runtime/owner.ts";
import { Vetoed, veto } from "../runtime/outcome.ts";
import { asMiddleware, procedure } from "../runtime/procedure.ts";
import { OutputInvalid, SchemaViolation } from "../runtime/schema.ts";
import { anything, schema } from "../runtime/__tests__/fixtures.ts";
import { AddressInUse } from "../substrate/inbox.ts";
import { memorySubstrate, rootContext } from "../substrate/memory.ts";
import { ToolDefinitionInvalid } from "../tools/tool.ts";
import {
  AgentickError,
  deserializeAgentickError,
  registerAgentickError,
  UnknownAgentickError,
} from "@agentick/spec";

const issues = [{ message: "expected a string", path: ["text"] }];

const kernelErrors: readonly AgentickError[] = [
  new OwnerClosed({ label: "host/session:s1" }),
  new Vetoed({ reason: "not the owner", vetoCode: "E_ACTOR" }),
  new SchemaViolation({ issues }),
  new OutputInvalid({ issues }),
  new AddressInUse({ address: "host/session:s1" }),
  new UnknownOperation({ address: "host", op: "test:nope" }),
  new ToolDefinitionInvalid({ toolName: "charge" }),
  new AskClosed({ askId: "ask:0:c1", status: "answered" }),
  new LeaseLost({ executionId: "e1" }),
  new Parked({ reason: "sleep" }),
  new LeaseHeld({ executionId: "e1", holder: "B" }),
  new ExecutionNotFound({ executionId: "e1" }),
  new ConnectorExists({ connector: "host" }),
  new ConnectorStopped({ connector: "host" }),
  new EventsOverflow({ executionId: "e1", highWaterMark: 4 }),
];

describe("errors — every kernel error is an AgentickError", () => {
  it.each(kernelErrors.map((error) => [error._tag, error] as const))(
    "%s extends AgentickError with a literal _tag equal to its class name",
    (tag, error) => {
      expect(error).toBeInstanceOf(AgentickError);
      expect(tag).toBe(error.constructor.name);
      expect(error.name).toBe(tag);
    },
  );

  it.each(kernelErrors.map((error) => [error._tag, error] as const))(
    "%s round-trips through toJSON and the codec into the same class with the same payload",
    (_tag, error) => {
      const wire: unknown = JSON.parse(JSON.stringify(error));
      const back = deserializeAgentickError(wire);
      expect(back).toBeInstanceOf(error.constructor);
      expect(back.toJSON()).toEqual(error.toJSON());
      expect(back.message).toBe(error.message);
    },
  );

  it("payload is carried as fields, never parsed from the message", () => {
    const held = new LeaseHeld({ executionId: "e1", holder: "B" });
    expect(held.toJSON()).toMatchObject({ _tag: "LeaseHeld", executionId: "e1", holder: "B" });
  });

  it("an unknown tag deserializes to UnknownAgentickError, keeping the payload", () => {
    const back = deserializeAgentickError({ _tag: "FromTheFuture", message: "new", x: 1 });
    expect(back).toBeInstanceOf(UnknownAgentickError);
    expect(back.toJSON()).toEqual({ _tag: "FromTheFuture", message: back.message, x: 1 });
  });

  it("the registry rejects a second class on the same tag", () => {
    class Twin extends AgentickError {
      readonly _tag = "OwnerClosed" as const;
      constructor() {
        super("twin");
      }
    }
    expect(() => registerAgentickError("OwnerClosed", Twin)).toThrow(/already registered/);
  });
});

describe("errors — narrowing", () => {
  it("isTag narrows by _tag and rejects foreign values", () => {
    const error = new Vetoed({ reason: "no" }) as Vetoed | OwnerClosed;
    expect(isTag(error, "Vetoed")).toBe(true);
    expect(isTag(error, "OwnerClosed")).toBe(false);
    expect(isTag(new Error("plain") as unknown, "Error")).toBe(false);
    if (isTag(error, "Vetoed")) expect(error.reason).toBe("no");
  });

  it("a procedure's outcome face returns the failure as data: switch on outcome.error._tag", async () => {
    const substrate = memorySubstrate();
    const root = rootContext(new Owner("root"), substrate);
    const Echo = operation("test:echo", {
      surface: "test",
      input: schema((v): v is string => typeof v === "string"),
      output: anything,
      errors: [Vetoed],
    });
    const guarded = procedure(Echo, async (input) => input).use(
      asMiddleware((input) => (input === "no" ? veto("refused") : { kind: "proceed" })),
    );
    const tags: string[] = [];
    for (const input of ["yes", "no", 42 as unknown as string]) {
      const outcome = await guarded.outcome(input, root);
      if (outcome.kind !== "failed") tags.push(outcome.kind);
      else
        switch (outcome.error._tag) {
          case "Vetoed":
          case "SchemaViolation":
          case "OutputInvalid":
          case "OwnerClosed":
            tags.push(outcome.error._tag);
        }
    }
    expect(tags).toEqual(["succeeded", "Vetoed", "SchemaViolation"]);
  });
});
