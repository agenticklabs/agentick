/**
 * A {@link CodeBindings} tree as a psychoscript run's names.
 *
 * Each top-level name lands one of two places, split on whether the program can CALL it:
 *
 *   - data — a value, or a namespace holding only values — is a program binding, copied into
 *     the run as JSON would copy it. It belongs to the run, so a suspended state keeps it;
 *   - everything callable is a host global, which the resuming runtime must provide again. A
 *     callable is a host function; a namespace of callables is a lazy `Host.namespace`, resolved
 *     at call time and refusing assignment natively; a namespace mixing calls and data is a plain
 *     object, which the program text freezes.
 *
 * The split is what a state pins. psychoscript refuses to resume under host globals with other
 * names, and keeps no members of a lazy namespace, so a parked program survives data added or
 * removed and a tool added under `tools`, and is refused only when a name it can call changes.
 */

import { Host, type Json } from "psychoscript";
import {
  BINDING_PATH_SEPARATOR,
  flattenBindings,
  resolveBindingPath,
  type CodeBindings,
  type FlatBindings,
} from "@agentick/code";

import { isJson } from "./ledger.js";
import { WRITE, type ProgramFrame } from "./program.js";

/** How one run reaches the host: a host function per callable path, and the narration sink. */
export interface RunHost {
  callable(path: string): Host.Fn | Host.DurableFn;
  readonly write: Host.Fn;
}

type Root =
  | { readonly kind: "callable"; readonly name: string }
  | { readonly kind: "catalog"; readonly name: string }
  | { readonly kind: "mixed"; readonly name: string }
  | { readonly kind: "data"; readonly name: string; readonly value: Json };

export class BindingPlan {
  readonly frame: ProgramFrame;
  /** The data roots, as psychoscript's program bindings. */
  readonly data: Readonly<Record<string, Json>>;

  private constructor(
    readonly flat: FlatBindings,
    private readonly roots: readonly Root[],
  ) {
    this.frame = {
      frozen: roots.filter(holdsData).map((root) => root.name),
      console: !roots.some((root) => root.name === "console"),
    };
    this.data = Object.fromEntries(
      roots.flatMap((root) => (root.kind === "data" ? [[root.name, root.value]] : [])),
    );
  }

  /**
   * @throws {TypeError} a data binding JSON cannot carry.
   * @throws {Error} a binding takes the name the program's `console` writes through.
   */
  static of(bindings: CodeBindings | undefined): BindingPlan {
    const flat = flattenBindings(bindings);
    const names = [...new Set(flat.names.map(rootOf))];
    if (names.includes(WRITE)) throw new Error(`psychoscript: "${WRITE}" is reserved`);
    return new BindingPlan(
      flat,
      names.map((name) => classify(flat, name)),
    );
  }

  globals(host: RunHost): Record<string, unknown> {
    const globals: Record<string, unknown> = { [WRITE]: host.write };
    for (const root of this.roots) {
      if (root.kind === "callable") globals[root.name] = host.callable(root.name);
      if (root.kind === "catalog") globals[root.name] = this.catalog(root.name, host);
      if (root.kind === "mixed") globals[root.name] = this.record(root.name, host);
    }
    return globals;
  }

  private catalog(name: string, host: RunHost): Host.Namespace {
    const members = leavesUnder(this.flat.names, name);
    return Host.namespace({
      keys: (path) => childrenOf(this.flat.names, joined(name, path)),
      resolve: (path) => {
        const full = joined(name, path);
        return this.flat.functions.has(full)
          ? host.callable(full)
          : Host.missing(`${full} is not a function`, members);
      },
    });
  }

  private record(prefix: string, host: RunHost): Record<string, unknown> {
    const record: Record<string, unknown> = {};
    for (const child of childrenOf(this.flat.names, prefix)) {
      const path = prefix + BINDING_PATH_SEPARATOR + child;
      if (this.flat.functions.has(path)) record[child] = host.callable(path);
      else if (this.flat.names.includes(path)) record[child] = valueAt(this.flat, path);
      else record[child] = this.record(path, host);
    }
    return record;
  }
}

function classify(flat: FlatBindings, name: string): Root {
  if (flat.functions.has(name)) return { kind: "callable", name };
  const leaves = leavesUnder(flat.names, name);
  const callable = leaves.filter((path) => flat.functions.has(path));
  if (leaves.length > 0 && callable.length === leaves.length) return { kind: "catalog", name };
  if (callable.length > 0) return { kind: "mixed", name };
  return { kind: "data", name, value: asJson(name, valueAt(flat, name)) };
}

function holdsData(root: Root): boolean {
  if (root.kind === "mixed") return true;
  return root.kind === "data" && typeof root.value === "object" && root.value !== null;
}

/** The value as JSON would copy it: a `Date` becomes its ISO string, `undefined` members drop. */
function asJson(name: string, value: unknown): Json {
  const text = JSON.stringify(value);
  const copied: unknown = text === undefined ? null : JSON.parse(text);
  if (!isJson(copied)) throw new TypeError(`psychoscript: binding "${name}" is not JSON data`);
  return copied;
}

function valueAt(flat: FlatBindings, path: string): unknown {
  return resolveBindingPath(flat.values, path).value;
}

function rootOf(path: string): string {
  return path.split(BINDING_PATH_SEPARATOR, 1)[0]!;
}

function joined(name: string, path: readonly string[]): string {
  return [name, ...path].join(BINDING_PATH_SEPARATOR);
}

function leavesUnder(names: readonly string[], prefix: string): string[] {
  return names.filter((path) => path.startsWith(prefix + BINDING_PATH_SEPARATOR));
}

/** The next segment below `prefix` of every leaf under it, in first-seen order. */
function childrenOf(names: readonly string[], prefix: string): string[] {
  const below = prefix + BINDING_PATH_SEPARATOR;
  const children = new Set<string>();
  for (const path of names) {
    if (path.startsWith(below)) {
      children.add(path.slice(below.length).split(BINDING_PATH_SEPARATOR, 1)[0]!);
    }
  }
  return [...children];
}
