/**
 * `createApp` — the user-facing factory. Returns an `AppHarness` after
 * awaiting the substrate readiness signals. This is the path most
 * applications use:
 *
 * ```ts
 * const app = await createApp(() => [system("You are terse."), timeline()], {
 *   model: openai("gpt-4o"),
 * });
 *
 * const session = await app.createSession();
 * const handle = await session.send({ messages: [{ role: "user", content: "Hello" }] });
 * console.log((await handle.result).response);
 * await app.closeApp();
 * ```
 *
 * Async so the substrate's inbox registrations are complete before the
 * first session command. React agents use `@agentick/app/react`.
 *
 * **Cluster integration.** Pass a `cluster: ClusterFactory` (from any
 * of the `defineXCluster` factories) to wrap the app's local substrate
 * with cluster-aware bus + inbox routing. createApp owns the
 * lifecycle: `app.closeApp()` tears down the cluster.
 *
 * One cluster per process. Multiple `createApp` calls with the same
 * `ClusterFactory` produce INDEPENDENT clusters (double connections,
 * double-delivery). For multi-app deployments, use a gateway — the
 * gateway owns the cluster and apps inherit. See ADR 38 (cluster
 * lifecycle & ownership).
 */

import type { ClusterFactory, ClusterParent } from "@agentick/cluster";
import { functionCompiler } from "@agentick/compiler";
import type { AgentFn, CompilerFactory, CompilerProtocol } from "@agentick/spec";
import { generateId } from "@agentick/utils";

import { AppHarness, type AppHarnessOptions } from "./harness.js";

export type { AppHarnessOptions };

/**
 * Options for {@link createApp}. Extends {@link AppHarnessOptions}
 * with a `cluster` slot that wraps the local substrate before the
 * app constructs its sub-harnesses.
 *
 * TODO(define-app): this bag will likely want a `defineApp(...)` twin — the
 * app-level member of the ADR 93 definition family (`defineTimeline`,
 * `defineSkills`, `definePrompts`, `defineCompiler`, …). The pull is the
 * FILE-GRAMMAR use case: an adopter whose directory tree mirrors its config
 * exports one app composition per directory (`apps/<name>/index.ts` default-
 * exporting the options bag) and imports them to build a gateway. A plain
 * object already satisfies that today — the dichotomy says inline options ARE
 * the declarative form — so `defineApp` earns its keep only for what a plain
 * object cannot do: carry a brand (so a mistyped composition fails at the
 * import site rather than at construction), be recognized by `isAppDefinition`
 * when a gateway sorts a heterogeneous list, and give the composition a stable
 * identity to name in diagnostics. Deliberately NOT built yet: no consumer has
 * hit those three walls. Revisit with the metapackage / D4, and with the first
 * real multi-app file-grammar tree as the evidence.
 */
export interface CreateAppOptions<P = unknown, R = AgentFn<P>> extends Omit<
  AppHarnessOptions<P, R>,
  "root" | "compiler"
> {
  /** Defaults to `functionCompiler()`. */
  readonly compiler?: CompilerProtocol | CompilerFactory<R>;
  /**
   * Optional cluster factory — produced by `defineUnixCluster`,
   * `defineTcpCluster`, `defineWsCluster`, `defineRedisCluster`,
   * or any custom `ClusterFactory`. When set, the app's substrate
   * (`bus`, `inbox`, `journal`) is replaced with the cluster's
   * wrapped substrate. `app.closeApp()` closes the cluster.
   *
   * For multi-app processes, prefer wiring the cluster at the
   * gateway level — independent clusters per app double-deliver.
   * See ADR 35 §10.
   */
  readonly cluster?: ClusterFactory;
}

/**
 * Construct an `AppHarness` and wait until it (and its shared
 * sub-harnesses) are ready to serve commands.
 *
 * @param root The agent: `(ctx) => nodes` under the default function
 *   compiler, or whatever root a custom `compiler` mounts.
 */
export function createApp<P = unknown>(
  root: AgentFn<P>,
  options?: CreateAppOptions<P>,
): Promise<AppHarness<P, AgentFn<P>>>;
export function createApp<P = unknown, R = unknown>(
  root: R,
  options: CreateAppOptions<P, R> & { readonly compiler: CompilerProtocol | CompilerFactory<R> },
): Promise<AppHarness<P, R>>;
export async function createApp<P, R>(
  root: R,
  options: CreateAppOptions<P, R> = {},
): Promise<AppHarness<P, R>> {
  const { cluster, ...rest } = options;

  // Substrate slot resolution: if the adopter supplied instances,
  // use them as the local substrate; otherwise the AppHarness
  // constructor's defaults stand in. Cluster wrapping only
  // happens here when cluster is set.
  let appOptions = rest;
  let clusterClose: (() => Promise<void>) | undefined;

  if (cluster) {
    // The cluster needs concrete substrate instances to wrap. If the
    // adopter passed factories (functions), we can't resolve them
    // here without constructing them ourselves — that path is
    // intentionally unsupported. Adopters who need cluster + custom
    // substrate factories should resolve the factories themselves
    // and pass instances.
    if (
      typeof rest.bus === "function" ||
      typeof rest.inbox === "function" ||
      typeof rest.journal === "function"
    ) {
      throw new Error(
        "createApp({ cluster }) requires substrate instances (not factories) " +
          "for bus / inbox / journal. Resolve the factories yourself before " +
          "passing to createApp, or omit them entirely to use defaults.",
      );
    }
    const localBus = rest.bus;
    const localInbox = rest.inbox;
    const localJournal = rest.journal;

    // Build a ClusterParent shell from the local substrate. Defaults
    // mirror what AppHarness uses internally so the cluster wraps a
    // consistent base regardless of whether the adopter supplied
    // explicit instances.
    const closeHandlers: Array<() => Promise<void> | void> = [];
    const { LocalEventBus, LocalInbox, MemoryJournal } = await import("@agentick/runtime");
    const parent: ClusterParent = {
      id: rest.appId ?? `app:${generateId()}:cluster-parent`,
      bus: localBus ?? new LocalEventBus(),
      inbox: localInbox ?? new LocalInbox(),
      journal: localJournal ?? new MemoryJournal({ capacity: 10_000 }),
      onClose: (h) => {
        closeHandlers.push(h);
      },
    };

    // Run the cluster factory. Factories can return sync or Promise;
    // collapse via Promise.resolve.
    const resolved = await Promise.resolve(cluster(parent));

    // Use the wrapped substrate as the app's substrate.
    appOptions = {
      ...rest,
      bus: resolved.bus,
      inbox: resolved.inbox,
      journal: resolved.journal,
    };

    // Lifecycle: when app.closeApp() fires, run the cluster's
    // parent.onClose handlers in registration order.
    clusterClose = async () => {
      for (const h of closeHandlers) {
        try {
          await h();
        } catch {
          // best effort — cluster teardown errors don't block app close
        }
      }
    };
  }

  const app = new AppHarness<P, R>({
    ...appOptions,
    root,
    compiler:
      appOptions.compiler ?? (functionCompiler() as CompilerFactory<unknown> as CompilerFactory<R>),
  });

  if (clusterClose) {
    app.addInternalCloseHandler(clusterClose);
  }

  await app.appReady;
  return app;
}
