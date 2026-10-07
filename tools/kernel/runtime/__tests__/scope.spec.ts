import { describe, expect, it } from "vitest";
import { memorySubstrate } from "../../substrate/memory.ts";
import { operation } from "../operation.ts";
import { Owner } from "../owner.ts";
import { procedure, runChain } from "../procedure.ts";
import { Scope } from "../scope.ts";
import { anything } from "./fixtures.ts";

const Probe = operation("test:probe", { surface: "test", input: anything, output: anything });

function root() {
  const substrate = memorySubstrate();
  return { substrate, host: Scope.root({ address: "host", owner: new Owner("host"), substrate }) };
}

describe("Scope", () => {
  it("child() addresses the sub-scope by path under its parent", () => {
    const { host } = root();
    const timeline = host.child("session:s1").child("timeline");
    expect(timeline.address).toBe("host/session:s1/timeline");
    expect(timeline.ctx.address).toBe("host/session:s1/timeline");
  });

  it("a sub-scope's owner closes before its parent's resources", async () => {
    const { host } = root();
    const order: string[] = [];
    host.owner.defer(() => void order.push("parent resource"));
    host.child("session:s1").owner.defer(() => void order.push("sub-scope closed"));
    await host[Symbol.asyncDispose]();
    expect(order).toEqual(["sub-scope closed", "parent resource"]);
  });

  it("child() derives the context: the patch applies, the signal follows the new owner, the parent is unchanged", () => {
    const { host } = root();
    const before = { ...host.ctx };
    const session = host.child("session:s1", { sessionId: "s1", principal: "owner" });
    expect(session.ctx).toMatchObject({ sessionId: "s1", principal: "owner" });
    expect(session.ctx.signal).toBe(session.owner.signal);
    expect(host.ctx).toEqual(before);
  });

  it("extend() keeps parent interceptors outermost across scopes", async () => {
    const { host } = root();
    const session = host.child("session:s1");
    const order: string[] = [];
    host.interceptors.add(Probe.name, (input, _ctx, next) => (order.push("host"), next(input)));
    session.interceptors.add(
      Probe.name,
      (input, _ctx, next) => (order.push("session"), next(input)),
    );
    const probe = procedure(Probe, async () => order.push("handler")).use((input, ctx, next) =>
      runChain(session.interceptors.chainFor(Probe.name), input, ctx, next),
    );
    await probe(null, session.ctx);
    expect(order).toEqual(["host", "session", "handler"]);
  });

  it("closing a scope closes its bus node and nothing the parent owns", async () => {
    const { host } = root();
    const session = host.child("session:s1");
    const seen: string[] = [];
    host.bus.subscribe("t", (payload) => seen.push(`host:${String(payload)}`));
    session.bus.subscribe("t", (payload) => seen.push(`session:${String(payload)}`));
    await session[Symbol.asyncDispose]();
    session.bus.publish("t", "late");
    host.bus.publish("t", "after");
    expect(seen).toEqual(["host:after"]);
    expect(host.owner.signal.aborted).toBe(false);
    expect(session.bus.hasSubscriberFor("t")).toBe(false);
  });

  it("journal.scoped returns only records whose context carries the scope's ids", async () => {
    const { host } = root();
    const a = host.child("session:a");
    const b = host.child("session:b");
    const probe = procedure(Probe, async () => null);
    await probe("host", host.ctx);
    await probe("a", a.ctx);
    await probe("a-drive", a.child("drive:e1").ctx);
    await probe("b", b.ctx);
    const addresses = (scope: Scope) =>
      scope.journal
        .scoped(scope)
        .read()
        .map((e) => e.address);
    expect(addresses(a)).toEqual(["host/session:a", "host/session:a/drive:e1"]);
    expect(addresses(b)).toEqual(["host/session:b"]);
    expect(addresses(host)).toHaveLength(4);
  });
});
