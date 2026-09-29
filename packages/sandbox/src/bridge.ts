/**
 * `SandboxBridge` — factory + registry for `SandboxHarness` instances.
 *
 * The bridge is created at extension install time (`withSandbox()`),
 * which is when the AppHarness's substrate (journal / bus / inbox) is
 * accessible. The bridge closes over the substrate and exposes
 * `createHarness(init)` so React components — which never see the
 * substrate — can construct harnesses that publish into the app's bus.
 *
 * Without this pattern, sandbox events would land in an isolated bus
 * the rest of the app can't read; `app.events({ surface: "sandbox" })`
 * would return nothing. Routing creation through the bridge keeps the
 * audit trail unified — the load-bearing reason sandbox is a harness
 * in the first place.
 */

import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import type {
  AppSubstrate,
  ElicitationHarnessProtocol,
  SandboxACL,
  Unsubscribe,
} from "@agentick/spec";
import type { SandboxCreateOptions, SandboxProvider } from "./contract.js";
import { createNotifier } from "@agentick/pubsub";

import { SandboxAlreadyExistsError } from "./errors.js";
import { SandboxHarness } from "./harness.js";
import { omitUndefined } from "@agentick/utils";

export interface SandboxRegistration {
  readonly id: string;
  readonly workspacePath: string;
  readonly status: "creating" | "ready" | "degraded" | "failed" | "destroyed";
}

export interface CreateSandboxHarnessInput {
  readonly sandboxId: string;
  readonly provider: SandboxProvider;
  readonly options: SandboxCreateOptions;
  readonly acl?: SandboxACL;
  readonly permissionTimeoutDecision?: "allow-once" | "deny";
  readonly permissionTimeoutMs?: number;
  /**
   * Elicitation harness used by the new sandbox harness's permission
   * gate. Required: every permission round-trip routes through this
   * (one wire shape, one channel). The session-scoped elicitation
   * harness is the canonical source — pull it from
   * `useBridges().elicitation` in React, or thread it through
   * explicitly from the constructing context.
   */
  readonly elicitation: ElicitationHarnessProtocol;
}

export interface SandboxBridge {
  /**
   * Construct a `SandboxHarness` wired into the app's shared
   * substrate. The harness's events flow into `app.events()` and its
   * operations journal into the same store as everything else.
   *
   * Auto-registers the harness with the bridge — callers do not need
   * to also call `register`. Throws `SandboxAlreadyExistsError` when the
   * id is live or being created; the existing sandbox is kept.
   */
  createHarness(input: CreateSandboxHarnessInput): Promise<SandboxHarness>;

  /**
   * Manually register a harness — useful when adopters build a
   * harness outside the bridge's factory and want it visible to
   * consumers via `get()` / `list()`. Throws `SandboxAlreadyExistsError`
   * when the id is taken.
   */
  register(harness: SandboxHarness): Unsubscribe;
  unregister(id: string): void;
  get(id: string): SandboxHarness | undefined;
  list(): readonly SandboxRegistration[];
  /** Notify when an entry is registered / unregistered. */
  subscribe(listener: () => void): Unsubscribe;
}

/**
 * The sandbox a consumer means when it doesn't say which — the default
 * `<Sandbox id="primary">`, or the sole registered sandbox when no
 * "primary" exists.
 *
 * Returns `undefined` rather than guessing when the choice is genuinely
 * ambiguous (several sandboxes, none primary), so a caller reports that
 * instead of silently reaching into the wrong jail. Passing `id` is an
 * exact lookup with NO fallback: an explicit name that isn't registered
 * must not resolve to a different sandbox.
 */
export function activeSandbox(
  bridge: SandboxBridge | undefined,
  id?: string,
): SandboxHarness | undefined {
  if (!bridge) return undefined;
  if (id !== undefined) return bridge.get(id);
  const primary = bridge.get("primary");
  if (primary) return primary;
  const only = bridge.list();
  return only.length === 1 && only[0] ? bridge.get(only[0].id) : undefined;
}

export interface CreateSandboxBridgeOptions {
  readonly substrate: AppSubstrate;
}

export function createSandboxBridge(options: CreateSandboxBridgeOptions): SandboxBridge {
  const harnesses = new Map<string, SandboxHarness>();
  const creating = new Set<string>();
  const listeners = createNotifier();
  const notify = (): void => listeners.notify();
  const claim = (id: string): void => {
    const holder = harnesses.get(id);
    if ((holder && holder.status !== "destroyed") || creating.has(id))
      throw new SandboxAlreadyExistsError({ sandboxId: id });
  };

  const bridge: SandboxBridge = {
    async createHarness(input): Promise<SandboxHarness> {
      claim(input.sandboxId);
      creating.add(input.sandboxId);
      try {
        const harness = await SandboxHarness.fromProvider(
          options.substrate.journal,
          options.substrate.bus,
          options.substrate.inbox,
          {
            sandboxId: input.sandboxId,
            provider: input.provider,
            options: input.options,
            elicitation: input.elicitation,
            ...omitUndefined({
              acl: input.acl,
              permissionTimeoutDecision: input.permissionTimeoutDecision,
              permissionTimeoutMs: input.permissionTimeoutMs,
            }),
          },
        );
        await harness.ready;
        harnesses.set(input.sandboxId, harness);
        notify();
        return harness;
      } finally {
        creating.delete(input.sandboxId);
      }
    },
    register(harness): Unsubscribe {
      claim(harness.sandboxId);
      harnesses.set(harness.sandboxId, harness);
      notify();
      return () => {
        if (harnesses.get(harness.sandboxId) === harness) {
          harnesses.delete(harness.sandboxId);
          notify();
        }
      };
    },
    unregister(id) {
      if (harnesses.delete(id)) notify();
    },
    get(id) {
      return harnesses.get(id);
    },
    list(): readonly SandboxRegistration[] {
      const out: SandboxRegistration[] = [];
      for (const [id, h] of harnesses) {
        out.push({ id, workspacePath: h.workspacePath, status: h.status });
      }
      return out;
    },
    subscribe(listener): Unsubscribe {
      return listeners.subscribe(listener);
    },
  };
  return bridge;
}

/**
 * Convenience for tests + small-scope adopters: an in-memory bridge
 * not wired to a real `AppSubstrate`. The harnesses it manufactures
 * use local substrate, so events don't flow into a real
 * `app.events()` — fine for unit tests, not for production. Adopters
 * who want unified observability use `createSandboxBridge({ substrate })`
 * from inside an `AppExtension.install()` hook.
 */
export function inMemorySandboxBridge(): SandboxBridge {
  return createSandboxBridge({
    substrate: {
      journal: new MemoryJournal(),
      bus: new LocalEventBus(),
      inbox: new LocalInbox(),
    },
  });
}
