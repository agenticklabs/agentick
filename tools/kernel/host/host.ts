import { randomUUID } from "node:crypto";
import type { Compiler } from "../compiler/ir.ts";
import { renderFixpoint, type PostCollection } from "../compiler/fixpoint.ts";
import { Harness } from "../harness/harness.ts";
import { InterceptorRegistry } from "../harness/registry.ts";
import {
  drive,
  dispatchTool,
  eventTopic,
  type DriveHost,
  type ExecutionResult,
} from "../loop/drive.ts";
import { Execution, stopWhenNoToolCalls } from "../loop/lifecycle.ts";
import { ExecutionHandle } from "../loop/step.ts";
import type { ModelAdapter } from "../model/adapter.ts";
import { Context } from "../runtime/context.ts";
import { operation } from "../runtime/operation.ts";
import { Owner } from "../runtime/owner.ts";
import { fields } from "../runtime/schema.ts";
import {
  memoryStores,
  type SessionRecord,
  type Stores,
  type TimelineDraft,
} from "../stores/index.ts";
import { memorySubstrate, rootContext, type MemorySubstrate } from "../substrate/memory.ts";
import { Tool } from "../tools/tool.ts";
import { text } from "../types/content.ts";
import type { StreamEvent } from "../types/stream.ts";

export interface ReceiveInput {
  readonly messages: string;
}

export interface Turn {
  readonly executionId: string;
  readonly events: ReadableStream<StreamEvent>;
  readonly result: Promise<ExecutionResult>;
}

export const Session = {
  Receive: operation("session:receive", {
    input: fields<ReceiveInput>({ messages: "string" }),
    output: fields<Turn>({ executionId: "string" }),
    boundary: "always",
  }),
};

export class SessionClosed extends Error {
  override readonly name = "SessionClosed";
}

export class ExecutionNotFound extends Error {
  override readonly name = "ExecutionNotFound";
}

export interface HostOptions {
  readonly agent: Compiler;
  readonly model: ModelAdapter;
  readonly stores?: Stores;
  readonly maxTicks?: number;
  readonly postCollection?: readonly PostCollection[];
}

/** The app-level harness: its interceptors run outside every session's. Single host this phase. */
export class Host extends Harness {
  readonly substrate: MemorySubstrate;
  readonly stores: Stores;
  readonly context: Context;
  readonly options: HostOptions;
  readonly #sessions = new Map<string, SessionHarness>();

  constructor(options: HostOptions, substrate = memorySubstrate()) {
    super("host", {
      owner: new Owner("root"),
      registry: new InterceptorRegistry(),
      inbox: substrate.inbox,
    });
    this.options = options;
    this.substrate = substrate;
    this.stores = options.stores ?? memoryStores();
    this.context = rootContext(this.owner, substrate);
  }

  async hydrate(
    sessionId: string,
    init: Omit<SessionRecord, "id"> = { metadata: {} },
  ): Promise<SessionHarness> {
    const open = this.#sessions.get(sessionId);
    if (open) return open;
    const record = (await this.stores.sessions.get(sessionId)) ?? { id: sessionId, ...init };
    await this.stores.sessions.put(record);
    const session = new SessionHarness(this, record);
    this.#sessions.set(sessionId, session);
    session.owner.defer(() => void this.#sessions.delete(sessionId));
    return session;
  }

  async abort(executionId: string): Promise<void> {
    for (const session of this.#sessions.values()) {
      await session.drives.get(executionId)?.[Symbol.asyncDispose]();
    }
  }
}

export class SessionHarness extends Harness implements DriveHost {
  readonly id: string;
  readonly context: Context;
  readonly stores: Stores;
  readonly model: ModelAdapter;
  readonly maxTicks: number;
  readonly drives = new Map<string, Owner>();
  readonly ops;
  readonly #host: Host;
  #ended = false;

  constructor(host: Host, record: SessionRecord) {
    super(`session:${record.id}`, {
      owner: host.owner,
      registry: host.registry,
      inbox: host.substrate.inbox,
    });
    this.#host = host;
    this.id = record.id;
    this.stores = host.stores;
    this.model = host.options.model;
    this.maxTicks = host.options.maxTicks ?? 10;
    this.context = Context.child(host.context, {
      owner: this.owner,
      session: { id: record.id },
      ...(record.principal === undefined ? {} : { principal: record.principal }),
    });
    this.ops = {
      start: this.define(Execution.Start, async () => null),
      tick: this.define(Execution.Tick, stopWhenNoToolCalls),
      end: this.define(Execution.End, async () => null),
      dispatch: this.define(Tool.Dispatch, dispatchTool),
    };
    this.define(Session.Receive, (input) => this.#receive(input));
  }

  render(ctx: Context) {
    const scope = { stores: this.stores, sessionId: this.id };
    return renderFixpoint(ctx, scope, this.#host.options.agent, this.#host.options.postCollection);
  }

  async send(input: ReceiveInput): Promise<Turn> {
    if (this.#ended) throw new SessionClosed(`session ${this.id} has ended`);
    const message = { id: randomUUID(), op: Session.Receive.name, input, ctx: this.context };
    return (await this.#host.substrate.inbox.deliver(this.address, message)) as Turn;
  }

  async appendEntry(...drafts: TimelineDraft[]): Promise<{ appendedEntryIds: string[] }> {
    const appended = [];
    for (const draft of drafts) appended.push(await this.stores.timeline.put(this.id, draft));
    return { appendedEntryIds: appended.map((entry) => entry.id) };
  }

  /** Starts a drive of a stored execution; events cover this drive only. */
  async drive(executionId: string): Promise<Turn> {
    const record = await this.stores.executions.get(executionId);
    if (!record) throw new ExecutionNotFound(executionId);
    const exec = new ExecutionHandle(this.stores.executions, record);
    let close = () => {};
    const events = new ReadableStream<StreamEvent>({
      start: (controller) => {
        const subscription = this.#host.substrate.bus.subscribe<StreamEvent>(
          eventTopic(executionId),
          (event) => controller.enqueue(event),
        );
        close = () => {
          subscription[Symbol.dispose]();
          controller.close();
        };
      },
    });
    const result = this.owner.run(() => drive(this, exec)).finally(() => close());
    return { executionId, events, result };
  }

  async end(): Promise<void> {
    this.#ended = true;
    await this[Symbol.asyncDispose]();
  }

  async #receive(input: ReceiveInput): Promise<Turn> {
    const executionId = `exec:${randomUUID()}`;
    await this.stores.timeline.put(this.id, {
      id: `user:${executionId}`,
      kind: "user",
      content: [text(input.messages)],
      metadata: { executionId },
    });
    await this.stores.executions.put({
      id: executionId,
      sessionId: this.id,
      status: "running",
      tick: 0,
      steps: {},
    });
    const session = await this.stores.sessions.get(this.id);
    await this.stores.sessions.put({ ...session!, currentExecutionId: executionId });
    return this.drive(executionId);
  }
}
