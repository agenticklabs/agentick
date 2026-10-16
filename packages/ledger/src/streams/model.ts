import type { Ledger, StreamName } from "../contract.js";
import { bind, type BindOptions, type Bound, type RunOptions, type RunResult } from "./bind.js";
import { decider, type CommandOf, type Decider, type Handlers } from "./decider.js";
import {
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
import type { Loaded } from "./load.js";
import type { FollowOptions, Followed, Projected, Tailed } from "./read.js";

/** `apply` keyed by event name; `redacted` and `unknown` are optional and default to the state unchanged. */
export type Appliers<S, D extends EventDefs> = {
  readonly [K in keyof D & string]: (state: S, event: Known<D, K>) => S;
} & {
  readonly redacted?: (state: S, event: Redacted<keyof D & string>) => S;
  readonly unknown?: (state: S, event: Unknown) => S;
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
  /** The stream of an id. */
  stream(id: string): StreamName;
};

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
    stream: (id: string) => `${name}/${id}`,
  }) as Model<S, D, H>;
}

/** A model over a ledger, addressed by id. */
export interface Using<S, D extends EventDefs, H extends Handlers<S, D>> {
  readonly ledger: Ledger;
  readonly model: Model<S, D, H>;
  readonly bound: Bound<S, D, H>;
  run<K extends keyof H & string>(
    id: string,
    command: K,
    payload: CommandOf<H, K>,
    options: RunOptions,
  ): Promise<RunResult<S>>;
  load(id: string): Promise<Loaded<S>>;
  tail(
    id: string,
    options?: { readonly from?: number; readonly limit?: number },
  ): AsyncIterable<Tailed<D>>;
  follow(options?: FollowOptions): AsyncIterable<Followed<D>>;
  project(options?: FollowOptions): AsyncIterable<Projected<S>>;
}

export function use<S, D extends EventDefs, H extends Handlers<S, D>>(
  ledger: Ledger,
  model: Model<S, D, H>,
  options: BindOptions<S> = {},
): Using<S, D, H> {
  const bound = bind(ledger, model.decider, options);
  return {
    ledger,
    model,
    bound,
    run: (id, command, payload, o) => bound.run(model.stream(id), command, payload, o),
    load: (id) => bound.load(model.stream(id)),
    tail: (id, o) => bound.tail(model.stream(id), o),
    follow: (o) => bound.follow(o),
    project: (o) => bound.project(o),
  };
}
