import type { Log } from "@agentick/spec";
import { Harness } from "../harness/harness.ts";
import { AgentickError, registerAgentickError } from "../runtime/errors.ts";
import type { Owner } from "../runtime/owner.ts";
import type { Scope } from "../runtime/scope.ts";

declare module "../runtime/context.ts" {
  interface ContextExtensions {
    /** The connector a message entered through. */
    readonly source?: string;
  }
}

export interface Inbound {
  readonly sessionId: string;
  /** Defaults to `session:receive`. */
  readonly op?: string;
  readonly input: unknown;
  readonly principal?: string;
  /** Deduplicates delivery at the session's inbox. */
  readonly id?: string;
}

export interface Outbound {
  readonly sessionId: string;
  readonly executionId: string;
  readonly response: string;
}

export type ConnectorStatus = "starting" | "running" | "stopped" | "failed";

export interface ConnectorContext {
  readonly owner: Owner;
  readonly log: Log;
  inbound(message: Inbound): Promise<unknown>;
  status(status: ConnectorStatus): void;
}

export interface Connector {
  readonly name: string;
  start(ctx: ConnectorContext): void | Promise<void>;
  deliver?(message: Outbound): Promise<void>;
}

export const defineConnector = <C extends Connector>(connector: C): C => Object.freeze(connector);

export type Door = (source: string, message: Inbound) => Promise<unknown>;

export class ConnectorExists extends AgentickError {
  readonly _tag = "ConnectorExists" as const;
  readonly connector: string;
  constructor(args: { readonly connector: string }) {
    super(`a connector named ${args.connector} is already registered`);
    this.connector = args.connector;
  }
}
registerAgentickError("ConnectorExists", ConnectorExists);

export class ConnectorStopped extends AgentickError {
  readonly _tag = "ConnectorStopped" as const;
  readonly connector: string;
  constructor(args: { readonly connector: string }) {
    super(`connector ${args.connector} is not running`);
    this.connector = args.connector;
  }
}
registerAgentickError("ConnectorStopped", ConnectorStopped);

export type ConnectorErrorChannel = ConnectorExists | ConnectorStopped;

export class ConnectorsHarness extends Harness {
  readonly #door: Door;
  readonly #connectors = new Map<string, Connector>();
  readonly #status = new Map<string, ConnectorStatus>();
  #started = false;

  constructor(scope: Scope, door: Door) {
    super(scope);
    this.#door = door;
  }

  async register(connector: Connector): Promise<void> {
    if (this.#connectors.has(connector.name))
      throw new ConnectorExists({ connector: connector.name });
    this.#connectors.set(connector.name, connector);
    if (this.#started) await this.#start(connector);
  }

  async start(): Promise<void> {
    this.#started = true;
    for (const connector of this.#connectors.values()) await this.#start(connector);
  }

  status(name: string): ConnectorStatus | undefined {
    return this.#status.get(name);
  }

  async deliver(name: string, message: Outbound): Promise<void> {
    await this.#connectors.get(name)?.deliver?.(message);
  }

  async #start(connector: Connector): Promise<void> {
    const { name } = connector;
    const { owner, ctx } = this.scope.child(`connector:${name}`);
    owner.defer(() => void this.#status.set(name, "stopped"));
    this.#status.set(name, "starting");
    try {
      await connector.start({
        owner,
        log: ctx.log,
        inbound: (message) => this.#door(name, message),
        status: (status) => void this.#status.set(name, status),
      });
    } catch (error) {
      await owner[Symbol.asyncDispose]();
      this.#status.set(name, "failed");
      throw error;
    }
    if (this.#status.get(name) === "starting") this.#status.set(name, "running");
  }
}

/** The in-process source: `session.send(...)` is `host.inbound({ sessionId, input })`. */
export function hostConnector() {
  let door: ConnectorContext["inbound"] | undefined;
  return defineConnector({
    name: "host",
    start(ctx) {
      door = ctx.inbound;
      ctx.owner.defer(() => void (door = undefined));
    },
    inbound(message: Inbound): Promise<unknown> {
      if (!door) return Promise.reject(new ConnectorStopped({ connector: "host" }));
      return door(message);
    },
  });
}
