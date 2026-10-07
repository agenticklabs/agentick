import { omitUndefined } from "@agentick/utils";
import type { Context } from "../runtime/context.ts";
import { AgentickError, registerAgentickError } from "../runtime/errors.ts";
import type { Scheduler } from "../scheduler/scheduler.ts";
import type { AskRecord, ExecutionRecord } from "../stores/index.ts";
import { Session } from "./lifecycle.ts";
import { Parked, step, type ExecutionHandle } from "./step.ts";

export interface AskRequest {
  readonly title: string;
  readonly schema?: Readonly<Record<string, unknown>>;
  readonly kind?: AskRecord["kind"];
  readonly address?: AskRecord["address"];
  readonly lingerMs?: number;
  /** With `deadline`, the scheduler declines on the addressee's behalf when it passes. */
  readonly required?: boolean;
  readonly deadline?: number;
}

export interface Answer {
  readonly action: "accept" | "decline";
  readonly content?: Readonly<Record<string, unknown>>;
}

export interface Elicit {
  form(request: AskRequest): Promise<Answer>;
}

export interface Parking {
  readonly elicit: Elicit;
  sleep(until: number): Promise<void>;
}

/** Connector-routed asks (the execution came in through anything but `host`) linger 0. */
export const LINGER_MS: Readonly<Record<AskRecord["kind"], number>> = {
  elicit: 2_000,
  confirm: 30_000,
  "client-tool": 30_000,
};

/** The drives lingering on an ask, by `lingerKey`; whoever takes an entry settles it. */
export type Lingering = Map<string, (answer: Answer | undefined) => void>;

export const lingerKey = (executionId: string, askId: string): string =>
  `${executionId}\u0001${askId}`;

export function settleLinger(lingering: Lingering, key: string, answer?: Answer): boolean {
  const settle = lingering.get(key);
  lingering.delete(key);
  settle?.(answer);
  return settle !== undefined;
}

export class AskClosed extends AgentickError {
  readonly _tag = "AskClosed" as const;
  readonly askId: string;
  readonly status?: string;
  constructor(args: { readonly askId: string; readonly status?: string }) {
    super(`${args.askId} is ${args.status ?? "unknown"}; the first answer won`);
    this.askId = args.askId;
    if (args.status !== undefined) this.status = args.status;
  }
}
registerAgentickError("AskClosed", AskClosed);

export const pendingAsks = (record: ExecutionRecord): AskRecord[] =>
  Object.values(record.asks ?? {}).filter((ask) => ask.status === "pending");

/** First answer wins: one write commits the ask's status and its step together. */
export async function commitAnswer(
  exec: ExecutionHandle,
  askId: string,
  answer: Answer,
): Promise<void> {
  const ask = exec.record.asks?.[askId];
  if (ask?.status !== "pending") {
    throw new AskClosed(ask ? { askId, status: ask.status } : { askId });
  }
  const asks = {
    ...exec.record.asks,
    [askId]: { ...ask, status: answer.action === "decline" ? "declined" : "answered" } as const,
  };
  const resumable =
    exec.record.status === "input_required" && !pendingAsks({ ...exec.record, asks }).length;
  await exec.update({
    asks,
    steps: { ...exec.record.steps, [askId]: { status: "done", value: answer, at: Date.now() } },
    ...(resumable ? { status: "running" } : {}),
  });
}

export interface ParkingScope {
  readonly exec: ExecutionHandle;
  readonly tick: number;
  readonly callId: string;
  readonly ctx: Context;
  readonly scheduler: Scheduler;
  readonly lingering: Lingering;
  readonly raised: (ask: AskRecord) => void;
}

/** `ctx.elicit` and `ctx.sleep` for one call; positional ids let a re-run find its memo. */
export function parking(scope: ParkingScope): Parking {
  const { exec, tick, callId, ctx } = scope;
  const toolStep = `tool:${tick}:${callId}`;
  let asked = 0;
  let slept = 0;

  const later = (id: string, dueAt: number, op: string, input: object) =>
    scope.scheduler.schedule({
      id: `${exec.id}:${id}`,
      dueAt,
      sessionId: exec.record.sessionId,
      op,
      input: { executionId: exec.id, ...input },
      ...omitUndefined({ principal: ctx.principal }),
    });

  const raise = async (askId: string, request: AskRequest): Promise<AskRecord> => {
    const kind = request.kind ?? "elicit";
    const routed = exec.record.source !== undefined && exec.record.source !== "host";
    const linger = request.lingerMs ?? (routed ? 0 : LINGER_MS[kind]);
    const ask: AskRecord = {
      id: askId,
      kind,
      status: "pending",
      address: request.address ?? omitUndefined({ principal: ctx.principal }),
      request: { title: request.title, ...(request.schema ? { schema: request.schema } : {}) },
      lingerUntil: Date.now() + linger,
    };
    await exec.update({
      asks: { ...exec.record.asks, [askId]: ask },
      steps: { ...exec.record.steps, [toolStep]: { status: "parked", at: Date.now() } },
    });
    scope.raised(ask);
    if (request.required === false && request.deadline !== undefined) {
      const decline = { askId, action: "decline" };
      await later(`decline:${askId}`, request.deadline, Session.Answer.name, decline);
    }
    return ask;
  };

  const form = async (request: AskRequest): Promise<Answer> => {
    const askId = `ask:${tick}:${callId}${++asked > 1 ? `:${asked}` : ""}`;
    const memo = exec.record.steps[askId];
    if (memo?.status === "done") return memo.value as Answer;
    const key = lingerKey(exec.id, askId);
    const arrived = new Promise<Answer | undefined>((resolve) => scope.lingering.set(key, resolve));
    try {
      const prior = exec.record.asks?.[askId];
      if (prior) await exec.setStep(toolStep, { status: "parked", at: Date.now() });
      const ask = prior ?? (await raise(askId, request));
      if (ask.lingerUntil > Date.now()) {
        await later(`linger:${askId}`, ask.lingerUntil, Session.Wake.name, { askId });
      } else settleLinger(scope.lingering, key);
      const answer = await orAbort(arrived, ctx.signal);
      if (!answer) throw new Parked({ reason: "ask" });
      await exec.setStep(toolStep, { status: "started", at: Date.now() });
      return answer;
    } finally {
      scope.lingering.delete(key);
    }
  };

  /** The first call's deadline holds across re-runs. */
  const sleep = async (until: number): Promise<void> => {
    const id = `sleep:${tick}:${callId}:${++slept}`;
    const deadline = await step(exec, `${id}:until`, async () => until);
    await step(exec, id, async () => {
      if (Date.now() >= deadline) return null;
      await later(id, deadline, Session.Wake.name, {});
      throw new Parked({ reason: "sleep" });
    });
  };

  return { elicit: { form }, sleep };
}

function orAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
