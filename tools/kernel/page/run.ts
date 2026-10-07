// One fixture execution, printed as JSON for the page: two drives of the same execution (an ask
// parks the first; the answer starts the second), the journal, the step memo, the lease writes.
import { echoTool, setup } from "../__conformance__/fixtures.ts";
import { call, finish, say } from "../model/scripted.ts";
import { memoryStores, type ExecutionRecord } from "../stores/index.ts";

const shared = memoryStores();
const writes: { at: number; revision: number; status: string; lease?: string; steps: number }[] =
  [];
const recorded = {
  ...shared,
  executions: {
    get: (id: string) => shared.executions.get(id),
    put: (record: ExecutionRecord) => shared.executions.put(record),
    putIf: async (record: ExecutionRecord, expected: number) => {
      const ok = await shared.executions.putIf(record, expected);
      if (ok) {
        writes.push({
          at: Date.now(),
          revision: expected + 1,
          status: record.status,
          ...(record.lease
            ? { lease: `${record.lease.host} until +${record.lease.until - Date.now()}ms` }
            : {}),
          steps: Object.keys(record.steps).length,
        });
      }
      return ok;
    },
  },
};

const { host, session } = await setup({
  turns: [
    [
      say("Checking. "),
      ...call("c1", "lookup", { city: "Oslo" }),
      ...call("c2", "approve"),
      finish("tool_use"),
    ],
    [say("Booked."), finish()],
  ],
  tools: [
    echoTool("lookup", async (_input, ctx) => ctx.tool.step("forecast", async () => "sunny"), {
      idempotentHint: true,
    }),
    echoTool("approve", async (_input, ctx) => {
      const answer = await ctx.elicit.form({ title: "Book the trip?", lingerMs: 0 });
      return answer.action;
    }),
  ],
  principal: "owner",
  host: { id: "host-A", stores: recorded },
});

const first = await session.send({ messages: "Book Oslo if it is sunny." });
const parked = await first.result;
const before = (await shared.executions.get(first.executionId))!;
const answered = await session.answer({
  executionId: first.executionId,
  askId: "ask:0:c2",
  action: "accept",
});
const done = await answered.turn!.result;
const after = (await shared.executions.get(first.executionId))!;
await host[Symbol.asyncDispose]();

const memoized = new Set(
  Object.entries(before.steps)
    .filter(([, s]) => s.status === "done")
    .map(([id]) => id),
);
const t0 = host.substrate.journal.entries[0]?.startedAt ?? 0;

console.log(
  JSON.stringify({
    executionId: first.executionId,
    drives: [
      { status: parked.status, stopReason: parked.stopReason, ticks: parked.ticks },
      {
        status: done.status,
        stopReason: done.stopReason,
        ticks: done.ticks,
        response: done.response,
      },
    ],
    journal: host.substrate.journal.entries.map((e) => ({
      seq: e.seq,
      id: e.op.id,
      parentId: e.op.parentId ?? null,
      name: e.op.name,
      address: e.address ?? null,
      executionId: e.executionId ?? null,
      at: e.startedAt - t0,
      outcome: e.outcome?.kind ?? "open",
      error:
        e.outcome?.kind === "failed"
          ? ((e.outcome.error as { _tag?: string })._tag ?? "foreign")
          : null,
    })),
    steps: Object.entries(after.steps).map(([id, step]) => ({
      id,
      status: step.status,
      secondDrive: memoized.has(id) ? "memoized" : "ran",
    })),
    asks: Object.values(after.asks ?? {}).map((ask) => ({
      id: ask.id,
      kind: ask.kind,
      title: ask.request["title"],
      address: ask.address,
      status: ask.status,
    })),
    lease: writes.map((w) => ({ ...w, at: w.at - (writes[0]?.at ?? 0) })),
  }),
);
