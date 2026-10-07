import { describe, expect, it, vi } from "vitest";
import { echoTool, messagesOf, setup } from "../../__conformance__/fixtures.ts";
import { ExecutionHandle, LeaseLost } from "../../loop/step.ts";
import { call, finish, say } from "../../model/scripted.ts";
import { tick, untilAborted } from "../../runtime/__tests__/fixtures.ts";
import { MemorySchedulerStore } from "../../scheduler/scheduler.ts";
import { memoryStores, type Stores } from "../../stores/index.ts";
import { claim, LeaseHeld, type LeaseHolder } from "../lease.ts";

const record = { id: "e1", sessionId: "s1", status: "running" as const, tick: 0, steps: {} };

function holders(leaseMs = 20) {
  const stores = memoryStores();
  const scheduler = new MemorySchedulerStore();
  const holder = (hostId: string): LeaseHolder => ({ hostId, leaseMs, stores, scheduler });
  return { stores, a: holder("A"), b: holder("B") };
}

/** Stores whose writes fail once the process "dies"; reads still see what landed before. */
function crashable(stores: Stores) {
  let dead = false;
  const gone = () => Promise.reject(new Error("host A is dead"));
  const wrapped: Stores = {
    sessions: stores.sessions,
    executions: {
      get: (id) => stores.executions.get(id),
      put: (r) => (dead ? gone() : stores.executions.put(r)),
      putIf: (r, expected) => (dead ? gone() : stores.executions.putIf(r, expected)),
    },
    timeline: {
      read: (id) => stores.timeline.read(id),
      put: (id, draft) => (dead ? gone() : stores.timeline.put(id, draft)),
    },
  };
  return { stores: wrapped, die: () => void (dead = true) };
}

describe("leases", () => {
  it("a drive holds a lease on its execution record, renews it while it runs, and releases it when it ends", async () => {
    const release = Promise.withResolvers<void>();
    const { host, session, stores } = await setup({
      turns: [
        [...call("c1", "slow"), finish("tool_use")],
        [say("ok"), finish()],
      ],
      tools: [echoTool("slow", async () => (await release.promise, "done"))],
      host: { id: "A", leaseMs: 30 },
    });
    const turn = await session.send({ messages: "go" });
    await vi.waitFor(async () =>
      expect((await stores.executions.get(turn.executionId))?.lease?.host).toBe(host.id),
    );
    const first = (await stores.executions.get(turn.executionId))!.lease!.until;
    await tick(40);
    const renewed = (await stores.executions.get(turn.executionId))!.lease!;
    expect(renewed.until).toBeGreaterThan(first);
    expect(renewed.until).toBeGreaterThan(Date.now());
    release.resolve();
    await turn.result;
    expect((await stores.executions.get(turn.executionId))?.lease).toBeUndefined();
  });

  it("claim refuses an unexpired lease held by another host and takes an expired one", async () => {
    const { stores, a, b } = holders(20);
    await stores.executions.put(record);
    await claim(a, "e1");
    await expect(claim(b, "e1")).rejects.toBeInstanceOf(LeaseHeld);
    await tick(25);
    const taken = await claim(b, "e1");
    expect(taken.record.lease?.host).toBe("B");
    expect((await stores.executions.get("e1"))?.lease?.host).toBe("B");
  });

  it("a stale host's late commit is rejected and the claimant's record stands", async () => {
    const { stores, a, b } = holders(20);
    await stores.executions.put(record);
    const stale = await claim(a, "e1");
    await tick(25);
    const current = await claim(b, "e1");
    await current.setStep("tool:0:c1", { status: "done", value: "from B", at: 1 });
    await expect(
      stale.setStep("tool:0:c1", { status: "done", value: "from A", at: 2 }),
    ).rejects.toBeInstanceOf(LeaseLost);
    await expect(stale.update({ status: "completed" })).rejects.toBeInstanceOf(LeaseLost);
    const stored = await stores.executions.get("e1");
    expect(stored?.steps["tool:0:c1"]).toMatchObject({ value: "from B" });
    expect(stored?.status).toBe("running");
  });

  it("a claim that read the record before the holder's last commit cannot overwrite it: the fence is the revision, not the lease value", async () => {
    const { stores, a } = holders(20);
    await stores.executions.put(record);
    const holder = await claim(a, "e1");
    await tick(25);
    const snapshot = (await stores.executions.get("e1"))!;
    await holder.setStep("tool:0:c1", { status: "started", at: 1 });
    const claimant = new ExecutionHandle(stores.executions, snapshot);
    await expect(
      claimant.update({ lease: { host: "B", until: Date.now() + 20 } }),
    ).rejects.toBeInstanceOf(LeaseLost);
    expect((await stores.executions.get("e1"))?.steps["tool:0:c1"]).toMatchObject({
      status: "started",
    });
  });

  it("an answer delivered to a host that does not hold the lease is refused with LeaseHeld", async () => {
    const stores = memoryStores();
    const scheduler = new MemorySchedulerStore();
    const asking = echoTool(
      "approve",
      async (_input, ctx) => (await ctx.elicit.form({ title: "approve?", lingerMs: 5_000 })).action,
    );
    const a = await setup({
      turns: [
        [...call("c1", "approve"), finish("tool_use")],
        [say("ok"), finish()],
      ],
      tools: [asking],
      host: { id: "A", stores, scheduler, leaseMs: 1_000 },
    });
    const b = await setup({
      turns: [[finish()]],
      tools: [asking],
      host: { id: "B", stores, scheduler },
    });
    const turn = await a.session.send({ messages: "approve" });
    await vi.waitFor(async () =>
      expect((await stores.executions.get(turn.executionId))?.asks?.["ask:0:c1"]).toBeDefined(),
    );
    const answer = { executionId: turn.executionId, askId: "ask:0:c1", action: "accept" } as const;
    const refused = await b.session
      .answer(answer)
      .catch((error: { cause?: unknown }) => error.cause);
    expect(refused).toBeInstanceOf(LeaseHeld);
    await a.session.answer(answer);
    expect(await turn.result).toMatchObject({ status: "completed" });
  });
});

describe("two-host resume", () => {
  it("host B resumes host A's execution after A dies at tick 7: render and model memoized, the idempotent tool re-runs, the non-idempotent one is interrupted, tick 8 proceeds", async () => {
    const shared = memoryStores();
    const scheduler = new MemorySchedulerStore();
    const runs: string[] = [];
    const tools = (who: string) => [
      echoTool("noop", async () => "ok", { readOnlyHint: true }),
      echoTool(
        "weather",
        async (_input, ctx) => (
          runs.push(`${who}:weather`), who === "A" && (await untilAborted(ctx.signal)), "sunny"
        ),
        { idempotentHint: true },
      ),
      echoTool(
        "send_sms",
        async (_input, ctx) => (runs.push(`${who}:send_sms`), await untilAborted(ctx.signal)),
      ),
    ];
    const warmUp = Array.from({ length: 7 }, (_, t) => [
      ...call(`n${t}`, "noop"),
      finish("tool_use"),
    ]);
    const crash = crashable(shared);
    const a = await setup({
      turns: [...warmUp, [...call("c1", "weather"), ...call("c2", "send_sms"), finish("tool_use")]],
      tools: tools("A"),
      maxTicks: 20,
      host: { id: "A", stores: crash.stores, scheduler, leaseMs: 40, graceMs: 0 },
    });
    const turn = await a.session.send({ messages: "go" });
    const died = turn.result.catch((error: unknown) => error);
    await vi.waitFor(() => expect(runs.toSorted()).toEqual(["A:send_sms", "A:weather"]));
    const atCrash = (await shared.executions.get(turn.executionId))!;
    expect(atCrash).toMatchObject({
      tick: 7,
      lease: { host: "A" },
      steps: { "tool:7:c1": { status: "started" }, "tool:7:c2": { status: "started" } },
    });
    crash.die();
    await a.host[Symbol.asyncDispose]();
    expect(await died).toBeDefined();
    expect(await shared.executions.get(turn.executionId)).toEqual(atCrash);

    const b = await setup({
      turns: [[say("recovered"), finish()]],
      tools: tools("B"),
      maxTicks: 20,
      host: { id: "B", stores: shared, scheduler, leaseMs: 40 },
    });
    await vi.waitFor(
      async () => expect((await shared.executions.get(turn.executionId))?.status).toBe("completed"),
      { timeout: 2_000 },
    );
    expect(runs.toSorted()).toEqual(["A:send_sms", "A:weather", "B:weather"]);
    expect(b.model.requests).toHaveLength(1);
    expect((await shared.executions.get(turn.executionId))?.tick).toBe(8);
    const results = messagesOf(await shared.timeline.read("s1"))
      .filter((m) => m.metadata?.["tick"] === 7 && m.role === "tool")
      .map((m) => m.content[0]);
    expect(results).toMatchObject([
      { toolUseId: "c1", content: [{ text: "sunny" }] },
      {
        toolUseId: "c2",
        isError: true,
        content: [{ text: "interrupted: send_sms may or may not have run" }],
      },
    ]);
    const drives = b.host.substrate.journal.read({
      prefix: "loop:drive",
      executionId: turn.executionId,
    });
    expect(drives).toHaveLength(1);
  });
});
