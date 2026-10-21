import type { Ledger, StreamName } from "../contract.js";
import { bind, type BindOptions, type Bound, type RunOptions, type RunResult } from "./bind.js";
import { decider, type CommandOf, type Decider, type Handlers } from "./decider.js";
import {
  assertScope,
  events,
  type Codec,
  type Constructors,
  type Event,
  type EventDefs,
  type Known,
  type Redacted,
  type StreamType,
  type Unknown,
} from "./events.js";
import { fold, type Fold } from "./fold.js";
import type { Folded } from "./load.js";
import type { FeedItem, FollowOptions, HistoryItem, ProjectionItem } from "./read.js";

/** `apply` keyed by event name; `redacted` and `unknown` are optional and default to the state unchanged. */
export type Appliers<S, D extends EventDefs> = {
  readonly [K in keyof D & string]: (state: NoInfer<S>, event: Known<D, K>) => NoInfer<S>;
} & {
  readonly redacted?: (state: NoInfer<S>, event: Redacted<keyof D & string>) => NoInfer<S>;
  readonly unknown?: (state: NoInfer<S>, event: Unknown) => NoInfer<S>;
};

export interface ModelSpec<S, D extends EventDefs, H extends Handlers<S, D>> {
  readonly events: D;
  readonly state: () => S;
  readonly apply: Appliers<S, D>;
  readonly commands: H;
  /** Default 1. Bump when `apply` changes meaning. */
  readonly version?: number;
  readonly codec?: Codec;
}

/** Events, fold and decider as one declaration over the streams `name/<id>`. */
export type Model<S, D extends EventDefs, H extends Handlers<S, D>> = Constructors<D> & {
  readonly name: string;
  readonly events: StreamType<D>;
  readonly fold: Fold<S, D>;
  readonly decider: Decider<S, D, H>;
  /** The stream of an id, under a scope when given: `acme/order/17`. */
  stream(id: string, scope?: string): StreamName;
};

/** Event names a model cannot use: its own members, and the two applier keys that are not events. */
const TAKEN = new Set(["name", "events", "fold", "decider", "stream", "redacted", "unknown"]);

/**
 * `model(name, spec)` infers the state from `state()`; `model<S>()(name, spec)` pins it,
 * which keeps literal unions in the state.
 */
export function model<S>(): <const D extends EventDefs, const H extends Handlers<S, D>>(
  name: string,
  spec: ModelSpec<S, D, H>,
) => Model<S, D, H>;
export function model<S, const D extends EventDefs, const H extends Handlers<S, D>>(
  name: string,
  spec: ModelSpec<S, D, H>,
): Model<S, D, H>;
export function model<S, D extends EventDefs, H extends Handlers<S, D>>(
  name?: string,
  spec?: ModelSpec<S, D, H>,
): unknown {
  if (name === undefined) return (n: string, f: ModelSpec<S, D, H>) => makeModel(n, f);
  return makeModel(name, spec!);
}

function makeModel<S, D extends EventDefs, H extends Handlers<S, D>>(
  name: string,
  spec: ModelSpec<S, D, H>,
): Model<S, D, H> {
  if (name.length === 0 || name.includes("/")) throw new TypeError(`model name ${name}: no "/"`);
  for (const event of Object.keys(spec.events)) {
    if (TAKEN.has(event)) throw new TypeError(`model ${name}: event name ${event} is taken`);
  }
  const type = events(`${name}/*`, spec.events, spec.codec ? { codec: spec.codec } : {});
  const appliers = spec.apply as Record<string, ((s: S, e: Event<D>) => S) | undefined>;
  const folded = fold<S, D>(type, {
    name,
    version: spec.version ?? 1,
    init: spec.state,
    apply: (state, event) => {
      const applier = event.unknown
        ? appliers.unknown
        : event.redacted
          ? appliers.redacted
          : appliers[event.type];
      return applier ? applier(state, event) : state;
    },
  });
  const decided = decider(folded, spec.commands);
  const constructors = Object.fromEntries(
    Object.keys(spec.events).map((k) => [k, type[k as keyof D & string]]),
  );
  return Object.freeze({
    ...constructors,
    name,
    events: type,
    fold: folded,
    decider: decided,
    stream: (id: string, scope?: string) =>
      scope === undefined ? `${name}/${id}` : `${assertScope(scope)}/${name}/${id}`,
  }) as Model<S, D, H>;
}

/** A model over a ledger, addressed by id: the aggregate repository. */
export interface Repository<S, D extends EventDefs, H extends Handlers<S, D>> {
  readonly ledger: Ledger;
  readonly model: Model<S, D, H>;
  readonly bound: Bound<S, D, H>;
  run<K extends keyof H & string>(
    id: string,
    command: K,
    payload: CommandOf<H, K>,
    options: RunOptions,
  ): Promise<RunResult<S>>;
  load(id: string): Promise<Folded<S>>;
  history(
    id: string,
    options?: { readonly from?: number; readonly limit?: number },
  ): AsyncIterable<HistoryItem<D>>;
  follow(options?: FollowOptions): AsyncIterable<FeedItem<D>>;
  project(options?: FollowOptions): AsyncIterable<ProjectionItem<S>>;
}

export function use<S, D extends EventDefs, H extends Handlers<S, D>>(
  ledger: Ledger,
  model: Model<S, D, H>,
  options: BindOptions<S> = {},
): Repository<S, D, H> {
  const bound = bind(ledger, model.decider, options);
  const stream = (id: string) => model.stream(id, options.scope);
  return {
    ledger,
    model,
    bound,
    run: (id, command, payload, o) => bound.run(stream(id), command, payload, o),
    load: (id) => bound.load(stream(id)),
    history: (id, o) => bound.history(stream(id), o),
    follow: (o) => bound.follow(o),
    project: (o) => bound.project(o),
  };
}
