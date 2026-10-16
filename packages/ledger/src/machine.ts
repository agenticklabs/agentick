import type { AppendResult, LedgerMisuse } from "./contract.js";
import { isHead } from "./head.js";
import type { HeadId, Loaded, Receipt, Write } from "./store.js";

/**
 * The append machine, as `specs/EngineOverStore.tla` has it: `load`, decide, `commit`, and
 * again; at the deadline, `settle` or stop. `step` is pure and total over its table — the
 * store, the clock and the errors are the interpreter's (`engine.ts` `run`), and an input a
 * phase cannot take is a programming error — so every transition is a row in a table, and a
 * recorded run is a behaviour TLC can check against the model (`specs/EngineTrace.tla`).
 *
 * A receipt answers whether a commit landed. A head that moved, or an epoch that changed,
 * without one means it never can. Nothing else does — not even `false`, which a duplicate of
 * a commit that landed returns.
 */
export type Machine = Loading | Committing | Settling | Done;

export interface Loading extends Round {
  readonly phase: "load";
}

export interface Committing extends Round {
  readonly phase: "commit";
  readonly planned: PlannedCommit;
}

export interface Settling extends Round {
  readonly phase: "settle";
  readonly unresolved: HeadId;
}

export interface Done {
  readonly phase: "done";
}

interface Round {
  /** In `load`, the rounds completed; in `commit`, the round in progress; in `settle`, the last round. */
  readonly attempt: number;
  /** A commit whose outcome is unknown, and the world it was conditional on. */
  readonly unresolved: HeadId | undefined;
  /** The last store failure, for the error a run that gives up throws. */
  readonly cause: unknown;
}

export interface PlannedCommit {
  readonly ifHead: HeadId;
  readonly write: Write;
  readonly result: AppendResult;
}

/** A result, a commit to send, or the one refusal a read can reveal: the writeId wrote something else. */
export type Decision =
  | AppendResult
  | { readonly commit: PlannedCommit }
  | { readonly misuse: LedgerMisuse };

/** What the machine needs from the engine: the contract's decision, and whether the append is fenced. */
export interface Rules {
  /** The decision over one consistent read; pure. */
  readonly decide: (loaded: Loaded, byEarlierCall: boolean) => Decision;
  /** The result for a receipt found at settle, after the deadline; pure. */
  readonly replay: (loaded: Loaded, receipt: Receipt) => Exclude<Decision, { commit: unknown }>;
  /** An unfenced append contends at the tail, so a `false` reply waits before another round. */
  readonly unfenced: boolean;
}

export type Input =
  | { readonly kind: "loaded"; readonly loaded: Loaded }
  | { readonly kind: "loadFailed"; readonly cause: unknown }
  | { readonly kind: "replied"; readonly applied: boolean }
  /** The store said the commit was certainly not sent. */
  | { readonly kind: "refused"; readonly cause: unknown }
  /** No answer: the commit may have landed. */
  | { readonly kind: "unknown"; readonly cause: unknown }
  /** The deadline passed, or the ledger is closing, before another round. */
  | { readonly kind: "deadline" };

/** What the interpreter performs next. `round` is the round it serves; the settle load serves the last. */
export type Effect =
  | { readonly kind: "load"; readonly round: number }
  /** Another round: ask the clock first, wait if `backoff`, then load. */
  | { readonly kind: "again"; readonly round: number; readonly backoff: boolean }
  | { readonly kind: "commit"; readonly round: number; readonly planned: PlannedCommit }
  | { readonly kind: "return"; readonly result: AppendResult }
  | {
      readonly kind: "fail";
      readonly outcome: "unavailable" | "ambiguous";
      readonly attempts: number;
      /** The epoch of the commit left unresolved, when there was one. */
      readonly epoch?: number;
      readonly cause: unknown;
    }
  /** The read in `round` revealed misuse; the interpreter tags and throws it. */
  | { readonly kind: "raise"; readonly round: number; readonly error: LedgerMisuse };

/**
 * What the machine says about a transition, in order; the engine adds the call's identity.
 * These are the actions of `specs/EngineOverStore.tla` as `env.observe` sees them.
 */
export type Said =
  /** `next` is the head's, 0 for a stream never appended to: with `epoch`, the world the load saw. */
  | {
      readonly kind: "loaded";
      readonly attempt: number;
      readonly epoch: number;
      readonly next: number;
    }
  | { readonly kind: "loadFailed"; readonly attempt: number }
  | {
      readonly kind: "decided";
      readonly attempt: number;
      readonly epoch: number;
      readonly decision: Decided;
    }
  | { readonly kind: "commitSent"; readonly attempt: number; readonly epoch: number }
  | {
      readonly kind: "commitReplied";
      readonly attempt: number;
      readonly epoch: number;
      readonly applied: boolean;
    }
  | {
      readonly kind: "commitFailed";
      readonly attempt: number;
      readonly epoch: number;
      readonly outcome: "unsent" | "unknown";
    }
  | {
      readonly kind: "settled";
      readonly outcome: Settled;
      /** Rounds completed. */
      readonly attempts: number;
      /** The world the settle load saw; absent when there was no load, or it failed. */
      readonly epoch?: number;
      readonly next?: number;
    };

export type Decided = AppendResult["kind"] | "write";
export type Settled = "ok" | "unavailable" | "ambiguous";

export interface Step {
  readonly state: Machine;
  readonly effect: Effect;
  readonly said: readonly Said[];
}

export const START: Loading = {
  phase: "load",
  attempt: 0,
  unresolved: undefined,
  cause: undefined,
};

/** The first effect: the first round's load. */
export const FIRST: Effect = { kind: "load", round: START.attempt + 1 };

export function step(rules: Rules, state: Machine, input: Input): Step {
  switch (state.phase) {
    case "load":
      return loading(rules, state, input);
    case "commit":
      return committing(rules, state, input);
    case "settle":
      return settling(rules, state, input);
    case "done":
      throw new TypeError(`the machine is done; it was given ${input.kind}`);
  }
}

function loading(rules: Rules, state: Loading, input: Input): Step {
  const attempt = state.attempt + 1;
  switch (input.kind) {
    case "loaded": {
      const { loaded } = input;
      const { epoch } = loaded;
      // A receipt found while a commit of this call is unresolved is this call's own landing.
      const byEarlierCall = state.unresolved === undefined;
      const unresolved =
        state.unresolved && isWorld(loaded, state.unresolved) ? state.unresolved : undefined;
      const said: Said[] = [{ kind: "loaded", attempt, epoch, next: nextOf(loaded) }];
      const decision = rules.decide(loaded, byEarlierCall);
      if ("misuse" in decision) {
        return {
          state: DONE,
          effect: { kind: "raise", round: attempt, error: decision.misuse },
          said,
        };
      }
      if (!("commit" in decision)) {
        said.push({ kind: "decided", attempt, epoch, decision: decision.kind });
        return { state: DONE, effect: { kind: "return", result: decision }, said };
      }
      said.push(
        { kind: "decided", attempt, epoch, decision: "write" },
        { kind: "commitSent", attempt, epoch },
      );
      return {
        state: { ...state, phase: "commit", attempt, unresolved, planned: decision.commit },
        effect: { kind: "commit", round: attempt, planned: decision.commit },
        said,
      };
    }
    case "loadFailed":
      return again({ ...state, attempt, cause: input.cause }, true, [
        { kind: "loadFailed", attempt },
      ]);
    case "deadline": {
      const attempts = state.attempt;
      if (state.unresolved) {
        return {
          state: { ...state, phase: "settle", unresolved: state.unresolved },
          effect: { kind: "load", round: attempts },
          said: [],
        };
      }
      return {
        state: DONE,
        effect: { kind: "fail", outcome: "unavailable", attempts, cause: state.cause },
        said: [{ kind: "settled", outcome: "unavailable", attempts }],
      };
    }
    default:
      return misfed(state, input);
  }
}

function committing(rules: Rules, state: Committing, input: Input): Step {
  const { attempt, planned, unresolved, cause } = state;
  const { epoch } = planned.ifHead;
  const round: Loading = { phase: "load", attempt, unresolved, cause };
  switch (input.kind) {
    case "replied":
      if (input.applied) {
        return {
          state: DONE,
          effect: { kind: "return", result: planned.result },
          said: [{ kind: "commitReplied", attempt, epoch, applied: true }],
        };
      }
      // A fenced `false` reads as `conflict` next round; only tail contention waits.
      return again({ ...round, unresolved: planned.ifHead }, rules.unfenced, [
        { kind: "commitReplied", attempt, epoch, applied: false },
      ]);
    case "refused":
      return again({ ...round, cause: input.cause }, true, [
        { kind: "commitFailed", attempt, epoch, outcome: "unsent" },
      ]);
    case "unknown":
      return again({ ...round, unresolved: planned.ifHead, cause: input.cause }, true, [
        { kind: "commitFailed", attempt, epoch, outcome: "unknown" },
      ]);
    default:
      return misfed(state, input);
  }
}

/** One more load after the deadline: a receipt is `ok`; a moved head or epoch is `unavailable`; otherwise `ambiguous`. */
function settling(rules: Rules, state: Settling, input: Input): Step {
  const { attempt: attempts, unresolved } = state;
  switch (input.kind) {
    case "loaded": {
      const { loaded } = input;
      const world = { epoch: loaded.epoch, next: nextOf(loaded) };
      if (loaded.receipt) {
        const replayed = rules.replay(loaded, loaded.receipt);
        if ("misuse" in replayed) {
          return {
            state: DONE,
            effect: { kind: "raise", round: attempts, error: replayed.misuse },
            said: [],
          };
        }
        return {
          state: DONE,
          effect: { kind: "return", result: replayed },
          said: [{ kind: "settled", outcome: "ok", attempts, ...world }],
        };
      }
      if (!isWorld(loaded, unresolved)) {
        return {
          state: DONE,
          effect: {
            kind: "fail",
            outcome: "unavailable",
            attempts,
            epoch: unresolved.epoch,
            cause: state.cause,
          },
          said: [{ kind: "settled", outcome: "unavailable", attempts, ...world }],
        };
      }
      return ambiguous(state, world);
    }
    case "loadFailed":
      return ambiguous({ ...state, cause: input.cause });
    default:
      return misfed(state, input);
  }
}

function ambiguous(state: Settling, world?: { epoch: number; next: number }): Step {
  const { attempt: attempts, cause } = state;
  const { epoch } = state.unresolved;
  return {
    state: DONE,
    effect: { kind: "fail", outcome: "ambiguous", attempts, epoch, cause },
    said: [{ kind: "settled", outcome: "ambiguous", attempts, ...world }],
  };
}

const nextOf = (loaded: Loaded): number => loaded.head?.next ?? 0;

function again(round: Loading, backoff: boolean, said: Said[]): Step {
  return { state: round, effect: { kind: "again", round: round.attempt + 1, backoff }, said };
}

const DONE: Done = { phase: "done" };

const misfed = (state: Machine, input: Input): never => {
  throw new TypeError(`the machine in ${state.phase} was given ${input.kind}`);
};

/** Whether `loaded` is still the world and head that `id` names. */
export const isWorld = (loaded: Loaded, id: HeadId): boolean =>
  loaded.epoch === id.epoch && isHead(loaded.head, id);
