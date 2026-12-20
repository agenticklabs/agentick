/**
 * `fakeStateStore()` — a working in-memory {@link CodeStateStore}. Its `states` map is the
 * store's whole contents, so a test removes an entry to lose a state or replaces one to corrupt
 * it.
 */

import { generateId } from "@agentick/utils";

import type { CodeEngineState, CodeStateMeta, CodeStateStore } from "../contract.js";

export interface FakeStateStore extends CodeStateStore {
  readonly states: Map<string, CodeEngineState>;
  /** What each `put` was told, in order. */
  readonly puts: CodeStateMeta[];
}

export function fakeStateStore(): FakeStateStore {
  const states = new Map<string, CodeEngineState>();
  const puts: CodeStateMeta[] = [];
  return {
    states,
    puts,
    put: async (state, meta) => {
      const ref = `state-${generateId()}`;
      states.set(ref, state);
      puts.push(meta);
      return ref;
    },
    get: async (reference) => {
      const state = states.get(reference.ref);
      if (state === undefined) throw new Error(`fakeStateStore: nothing under ${reference.ref}`);
      return state;
    },
  };
}
