import { omitUndefined } from "@agentick/utils";
import { randomUUID } from "node:crypto";
import type { Compiler } from "../compiler/ir.ts";
import { renderFixpoint, type PostCollection } from "../compiler/fixpoint.ts";
import {
  ConnectorsHarness,
  hostConnector,
  type Connector,
  type Inbound,
} from "../connector/connector.ts";
import { Harness } from "../harness/harness.ts";
import {
  commitAnswer,
  lingerKey,
  pendingAsks,
  settleLinger,
  type Lingering,
} from "../loop/asks.ts";
import {
  cancelled,
  drive,
  dispatchTool,
  driveTicks,
  endTurn,
  eventTopic,
  tick,
  toolResultEntry,
  turnEnd,
  type DriveHost,
} from "../loop/drive.ts";
import {
  Loop,
  Model,
  Session,
  type AnswerInput,
  type AnswerOutput,
  type ReceiveInput,
  type Turn,
  type WakeInput,
} from "../loop/lifecycle.ts";
import type { ExecutionHandle } from "../loop/step.ts";
import { generateStream, type LanguageModelAdapter } from "@agentick/model";
import { Context } from "../runtime/context.ts";
import { AgentickError, registerAgentickError } from "../runtime/errors.ts";
import { proceed, veto } from "../runtime/outcome.ts";
import { Owner } from "../runtime/owner.ts";
import { Scope } from "../runtime/scope.ts";
import {
  MemorySchedulerStore,
  schedulerConnector,
  type SchedulerStore,
} from "../scheduler/scheduler.ts";
import {
  entryId,
  memoryStores,
  messageEntry,
  type SessionRecord,
  type Stores,
  type TimelineEntry,
} from "../stores/index.ts";
import { memorySubstrate, type MemorySubstrate } from "../substrate/memory.ts";
import { Tool } from "../tools/tool.ts";
import { SessionClosedError, StreamFailed, type ToolUseBlock } from "@agentick/spec";
import { text } from "@agentick/spec/blocks";
import type { StreamEvent } from "../types/stream.ts";
import { armExpiry, claim, type ExecutionNotFound, type LeaseHeld } from "./lease.ts";

export { Session, type ReceiveInput, type Turn } from "../loop/lifecycle.ts";
export { ExecutionNotFound, LeaseHeld } from "./lease.ts";

export class EventsOverflow extends AgentickError {
  readonly _tag = "EventsOverflow" as const;
  readonly executionId: string;
  readonly highWaterMark: number;
  constructor(args: { readonly executionId: string; readonly highWaterMark: number }) {
    super(`${args.executionId}: the events reader fell ${args.highWaterMark} events behind`);
    this.executionId = args.executionId;
    this.highWaterMark = args.highWaterMark;
  }
}
registerAgentickError("EventsOverflow", EventsOverflow);

export type HostErrorChannel = LeaseHeld | ExecutionNotFound | SessionClosedError | EventsOverflow;

export interface HostOptions {
  readonly agent: Compiler;
  readonly model: LanguageModelAdapter;
  readonly id?: string;
  readonly stores?: Stores;
  readonly scheduler?: SchedulerStore;
  readonly connectors?: readonly Connector[];
  readonly maxTicks?: number;
  readonly leaseMs?: number;
  readonly graceMs?: number;
  /** Unread events an execution handle holds before its `events` stream errors. */
  readonly eventsHighWaterMark?: number;
  readonly postCollection?: readonly PostCollection[];
}

/** The app-level harness: its interceptors run outside every session's. */
export class Host extends Harness {
  readonly id: string;
  readonly substrate: MemorySubstrate;
  readonly stores: Stores;
  readonly options: HostOptions;
  readonly connectors: ConnectorsHarness;
  readonly scheduler: ReturnType<typeof schedulerConnector>;
  readonly host = hostConnector();
  readonly #sessions = new Map<string, SessionHarness>();

  constructor(options: HostOptions, substrate = memorySubstrate()) {
    const grace = omitUndefined({ graceMs: options.graceMs });
    super(Scope.root({ address: "host", owner: new Owner("host", grace), substrate }));
    this.id = options.id ?? randomUUID();
    this.options = options;
    this.substrate = substrate;
    this.stores = options.stores ?? memoryStores();
    this.connectors = new ConnectorsHarness(this.scope.child("connectors"), (s, m) =>
      this.#door(s, m),
    );
    this.scheduler = schedulerConnector(options.scheduler ?? new MemorySchedulerStore());
  }

  /** Registers `host`, `scheduler` and the options' connectors, then starts them in that order. */
  static async start(options: HostOptions, substrate?: MemorySubstrate): Promise<Host> {
    const host = new Host(options, substrate);
    for (const connector of [host.host, host.scheduler, ...(options.connectors ?? [])]) {
      await host.connectors.register(connector);
    }
    await host.connectors.start();
    return host;
  }

  async hydrate(
    sessionId: string,
    init: Omit<SessionRecord, "id"> = { metadata: {} },
  ): Promise<SessionHarness> {
    const open = this.#sessions.get(sessionId);
    if (open) return open;
    const record = (await this.stores.sessions.get(sessionId)) ?? { id: sessionId, ...init };
    await this.stores.sessions.put(record);
    const raced = this.#sessions.get(sessionId);
    if (raced) return raced;
    const principal = omitUndefined({ principal: record.principal });
    const scope = this.scope.child(`session:${sessionId}`, { sessionId, ...principal });
    const session = new SessionHarness(scope, this, record);
    this.#sessions.set(sessionId, session);
    scope.owner.defer(() => void this.#sessions.delete(sessionId));
    return session;
  }

  async abort(executionId: string): Promise<void> {
    for (const session of this.#sessions.values()) {
      await session.drives.get(executionId)?.[Symbol.asyncDispose]();
    }
  }

  /** Connectors stop before any session closes: nothing new enters while the rest drains. */
  override async [Symbol.asyncDispose](): Promise<void> {
    await this.connectors[Symbol.asyncDispose]();
    await super[Symbol.asyncDispose]();
  }

  async #door(source: string, message: Inbound): Promise<unknown> {
    const session = await this.hydrate(message.sessionId);
    const principal = omitUndefined({ principal: message.principal });
    return this.substrate.inbox.deliver(session.scope.address, {
      id: message.id ?? randomUUID(),
      op: message.op ?? Session.Receive.name,
      input: message.input,
      ctx: Context.derive(session.scope.ctx, { source, ...principal }),
    });
  }
}

interface LiveDrive {
  readonly handle: Promise<ExecutionHandle>;
  readonly turn: Promise<Turn>;
}

export class SessionHarness extends Harness implements DriveHost {
  readonly id: string;
  readonly stores: Stores;
  readonly model: LanguageModelAdapter;
  readonly maxTicks: number;
  readonly hostId: string;
  readonly leaseMs: number;
  readonly scheduler: Host["scheduler"];
  readonly drives = new Map<string, Owner>();
  readonly lingering: Lingering = new Map();
  readonly ops;
  readonly #host: Host;
  readonly #live = new Map<string, LiveDrive>();
  #answers: Promise<unknown> = Promise.resolve();

  constructor(scope: Scope, host: Host, record: SessionRecord) {
    super(scope);
    this.#host = host;
    this.id = record.id;
    this.stores = host.stores;
    this.model = host.options.model;
    this.maxTicks = host.options.maxTicks ?? 10;
    this.hostId = host.id;
    this.leaseMs = host.options.leaseMs ?? 30_000;
    this.scheduler = host.scheduler;
    this.ops = {
      generate: this.define(Model.Generate, async (input, ctx) =>
        ReadableStream.from(
          typedFailures(generateStream({ model: this.model, ...input, signal: ctx.signal }).stream),
        ),
      ),
      drive: this.define(Loop.Drive, driveTicks),
      tick: this.define(Loop.Tick, tick),
      dispatch: this.define(Tool.Dispatch, dispatchTool),
    };
    this.define(Session.Receive, (input, ctx) => this.#receive(input, ctx));
    this.define(Session.Answer, (input) => this.#answer(input));
    this.define(Session.Wake, (input) => this.#wake(input));
    this.guard(Session.Answer, async (input, ctx) => {
      const ask = (await this.stores.executions.get(input.executionId))?.asks?.[input.askId];
      const addressee = ask?.address.principal;
      const admitted =
        ctx.principal === record.principal ||
        (addressee !== undefined && ctx.principal === addressee);
      return admitted ? proceed : veto("only the ask's addressee or the session owner may answer");
    });
  }

  render(ctx: Context) {
    const scope = { stores: this.stores, sessionId: this.id };
    return renderFixpoint(ctx, scope, this.#host.options.agent, this.#host.options.postCollection);
  }

  async send(input: ReceiveInput): Promise<Turn> {
    this.#open("send");
    return (await this.#host.host.inbound({ sessionId: this.id, input })) as Turn;
  }

  /** Answers through the host connector as `principal`; the session owner when omitted. */
  async answer(input: AnswerInput, principal?: string): Promise<AnswerOutput> {
    this.#open("answer");
    const message = { sessionId: this.id, op: Session.Answer.name, input };
    const inbound = principal === undefined ? message : { ...message, principal };
    return (await this.#host.host.inbound(inbound)) as AnswerOutput;
  }

  async appendEntry(...entries: TimelineEntry[]): Promise<{ appendedEntryIds: string[] }> {
    this.#open("appendEntry");
    const appended = [];
    for (const entry of entries) appended.push(await this.stores.timeline.put(this.id, entry));
    return { appendedEntryIds: appended.map(entryId) };
  }

  /** Claims the execution and starts a drive; a drive already live on this host is returned. */
  async drive(executionId: string): Promise<Turn> {
    this.#open("drive");
    const live = this.#live.get(executionId);
    if (live) return live.turn;
    const handle = claim(this, executionId);
    const turn = handle.then((exec) => this.#run(exec));
    this.#live.set(executionId, { handle, turn });
    turn.catch(() => this.#live.delete(executionId));
    return turn;
  }

  async end(): Promise<void> {
    await this[Symbol.asyncDispose]();
  }

  /** A closed harness refuses every door; it never half-works. */
  #open(attemptedCommand: string): void {
    if (this.scope.owner.signal.aborted) throw new SessionClosedError({ attemptedCommand });
  }

  #run(exec: ExecutionHandle): Turn {
    const events = this.#events(exec.id);
    const result = this.scope.owner
      .run(() => drive(this, exec))
      .finally(() => {
        events.close();
        this.#live.delete(exec.id);
      });
    const source = exec.record.source;
    result.then(
      (r) =>
        r.status === "completed" && source ? this.#deliver(source, exec.id, r.response) : undefined,
      () => {},
    );
    return { executionId: exec.id, events: events.stream, result };
  }

  /**
   * This drive's events, bounded. A reader `highWaterMark` events behind stops receiving; once it
   * has read what was buffered, the stream errors with EventsOverflow where the gap begins.
   */
  #events(executionId: string) {
    const highWaterMark = this.#host.options.eventsHighWaterMark ?? 1_000;
    let subscription: Disposable | undefined;
    let overflow: EventsOverflow | undefined;
    let controller!: ReadableStreamDefaultController<StreamEvent>;
    const stop = () => {
      subscription?.[Symbol.dispose]();
      subscription = undefined;
    };
    const drained = () => controller.desiredSize === highWaterMark;
    const stream = new ReadableStream<StreamEvent>(
      {
        start: (c) => {
          controller = c;
          subscription = this.scope.bus.subscribe<StreamEvent>(eventTopic(executionId), (event) => {
            if ((c.desiredSize ?? 0) > 0) return c.enqueue(event);
            overflow = new EventsOverflow({ executionId, highWaterMark });
            stop();
          });
        },
        pull: (c) => {
          if (overflow && drained()) c.error(overflow);
        },
        cancel: stop,
      },
      new CountQueuingStrategy({ highWaterMark }),
    );
    const close = () => {
      if (!subscription) return;
      stop();
      controller.close();
    };
    return { stream, close };
  }

  async #deliver(source: string, executionId: string, response: string): Promise<void> {
    const outbound = { sessionId: this.id, executionId, response };
    await this.#host.connectors.deliver(source, outbound).catch((error: unknown) => {
      this.scope.ctx.log.warning({ msg: `deliver via ${source} failed`, executionId, error });
    });
  }

  async #receive(input: ReceiveInput, ctx: Context): Promise<Turn> {
    const session = await this.stores.sessions.get(this.id);
    const current = session?.currentExecutionId;
    const prior = current === undefined ? undefined : await this.stores.executions.get(current);
    if (prior?.status === "input_required") await this.#supersede(prior.id);
    const executionId = `exec:${randomUUID()}`;
    const source = ctx.source ?? "host";
    const metadata = { executionId, source };
    const user = {
      id: `user:${executionId}`,
      role: "user",
      content: [text(input.messages)],
      metadata,
    };
    await this.stores.timeline.put(this.id, messageEntry(user));
    await this.stores.executions.put({
      id: executionId,
      sessionId: this.id,
      source,
      status: "running",
      tick: 0,
      steps: {},
    });
    await this.stores.sessions.put({ ...session!, currentExecutionId: executionId });
    return this.drive(executionId);
  }

  /** Every pending ask is abandoned and every open tool_use gets a result. */
  async #supersede(executionId: string): Promise<void> {
    const exec = await claim(this, executionId);
    const asks = Object.fromEntries(
      Object.entries(exec.record.asks ?? {}).map(([id, ask]) => [
        id,
        ask.status === "pending" ? { ...ask, status: "abandoned" as const } : ask,
      ]),
    );
    await exec.release({ status: "abandoned", stopReason: "superseded", asks });
    const messages = (await this.stores.timeline.read(this.id)).flatMap((e) =>
      e.kind === "message" ? [e.message] : [],
    );
    const answered = new Set(
      messages.flatMap((m) => (m.role === "tool" && m.toolCallId ? [m.toolCallId] : [])),
    );
    for (const message of messages) {
      const open = message.content.filter(
        (b): b is ToolUseBlock => b.type === "tool_use" && !answered.has(b.toolUseId),
      );
      const tick = message.metadata?.["tick"];
      for (const use of open) {
        const metadata = { executionId, tick, synthetic: true };
        await this.stores.timeline.put(this.id, toolResultEntry(cancelled(use), metadata));
      }
    }
    await endTurn(this.stores, exec, turnEnd(undefined, true));
  }

  /**
   * Commits under the live drive's lease when there is one, else under a claim of its own. A
   * lingering drive continues with the answer; otherwise the last pending answer starts a drive.
   */
  async #answer(input: AnswerInput): Promise<AnswerOutput> {
    const { executionId, askId } = input;
    const wait = await this.#serially(async () => {
      const live = this.#live.get(executionId);
      const exec = live ? await live.handle : await claim(this, executionId);
      try {
        const answer = {
          action: input.action,
          ...(input.content ? { content: input.content } : {}),
        };
        await commitAnswer(exec, askId, answer);
        await this.scheduler.cancel(`${executionId}:decline:${askId}`);
        if (settleLinger(this.lingering, lingerKey(executionId, askId), answer)) return undefined;
        return { drive: live?.turn.then((turn) => turn.result) };
      } finally {
        if (!live) await exec.release();
      }
    });
    if (!wait) return {};
    await wait.drive?.catch(() => {});
    const record = await this.stores.executions.get(executionId);
    if (record?.status !== "running" || record.lease || pendingAsks(record).length) return {};
    return { turn: await this.drive(executionId) };
  }

  /** A live drive here is waited out first: the record it leaves decides. */
  async #wake({ executionId, askId }: WakeInput): Promise<null> {
    if (askId !== undefined) {
      settleLinger(this.lingering, lingerKey(executionId, askId));
      return null;
    }
    await this.#live
      .get(executionId)
      ?.turn.then((turn) => turn.result)
      .catch(() => {});
    const record = await this.stores.executions.get(executionId);
    if (record?.status !== "running") return null;
    if (record.lease && record.lease.until > Date.now()) {
      await armExpiry(this, this.id, executionId, record.lease.until);
    } else if (!this.#live.has(executionId)) {
      const turn = await this.drive(executionId);
      turn.result.catch((error: unknown) => {
        this.scope.ctx.log.error({ msg: `woken drive of ${executionId} failed`, error });
      });
    }
    return null;
  }

  #serially<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#answers.then(fn);
    this.#answers = run.catch(() => {});
    return run;
  }
}

/** A provider's failure is a StreamFailed; the kernel's own errors (an abort's OwnerClosed) pass. */
async function* typedFailures<C>(source: AsyncIterable<C>): AsyncGenerator<C> {
  try {
    yield* source;
  } catch (cause) {
    throw cause instanceof AgentickError ? cause : new StreamFailed({ cause });
  }
}
