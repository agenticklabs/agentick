/**
 * Render-context — the runtime-provided envelope of facts about THIS
 * render that the tree reads *synchronously while producing the IR*.
 *
 * This is the render-INPUT analogue of {@link HookBridges} (ADR 55). Where
 * `HookBridges` is the empty-seed envelope of runtime *implementations*
 * hooks call into, `RenderContext` is the empty-seed envelope of runtime
 * *facts* the current render is a function of. Both stay neutral in spec;
 * packages contribute slots via TypeScript module augmentation:
 *
 *   declare module "@agentick/spec" {
 *     interface RenderContext {
 *       readonly activeModel?: { readonly id: string; readonly provider: string };
 *     }
 *   }
 *
 * Spec does NOT hardcode foundational slots. The one seeded slot below
 * (`contextInfo`) is the render loop's own fact — the active model's
 * window for this render — because the loop/session is its producer and
 * has no package of its own to augment from. Future per-render facts
 * (active model #169, budget #186, principal/scopes from identity,
 * progress/last-stop) land as augmented slots, each a rider on the
 * session's resolver — no spec widening per fact.
 *
 * ## Why a render INPUT, not a lifecycle observation (ADR 54)
 *
 * A fact that must shape the current IR (the window, the active model)
 * MUST ride render-context: it is resolved by the session, threaded
 * through the loop into `renderTree`, and provided as a React context read
 * *synchronously* during the render. Routing it through the async
 * lifecycle projection (`dispatchLifecycle` → `setState`) races the
 * synchronous render and never reaches the IR. The two channels split by tense:
 * render-context is forward-looking ("what is true for the render I am
 * about to produce?"); the lifecycle bridge is backward-looking ("what
 * just happened?").
 *
 * @see docs/proposals/v2/blueprint/55-render-context-seam.md
 * @see docs/proposals/v2/blueprint/03-reconciler-harness.md §Hooks model
 */

import type { ExecutionTarget } from "../data/execution-target.js";
import type { ResponseFormat } from "../data/rendered-tree.js";
import type { ToolGroupInfo } from "../data/declarations.js";
import type { ToolInfo } from "./tool-executor.js";

export interface RenderContext {
  /**
   * The output shape THIS send is bound to (`SendInput.responseFormat`),
   * absent when the send carried none. A seeded core slot for the same reason
   * as the two below: the session resolves it and has no package to augment
   * from.
   *
   * An EXPOSURE, not a mechanism. The framework validates nothing and renders
   * nothing from it — an app reads it to render the bound schema at context
   * bottom, keeping the volatile shape out of the tools block, which is a
   * sacred cache prefix. Its handler-side twin is
   * {@link import("./tool-executor.js").DispatchContext.responseFormat}.
   */
  readonly responseFormat?: ResponseFormat;
  /**
   * The active model's window facts for THIS render (ADR 54/55).
   * Framework-produced by the loop/session; plain numbers, no
   * @agentick/model dep. `contextWindow` is a synchronous render input;
   * `usedTokens` is the prior turn's consumed tokens when the session
   * supplies it at render.
   */
  readonly contextInfo?: {
    readonly contextWindow?: number;
    readonly usedTokens?: number;
  };

  /**
   * The model the loop is about to call THIS render (ADR 55) — a
   * projection of the active {@link ExecutionTarget}. A seeded
   * framework-core slot (identity + capabilities are spec-resident, no
   * @agentick/model dep), so `compiler-react`'s `useActiveModel` reads it
   * with zero model-layer coupling — the same choice `contextInfo` made
   * for the window. Enables *rendering for the model you'll call*
   * (per-model tool descriptions / formatting / reasoning scaffolds).
   *
   * Today the model is construction-bound (`session.target`), so this is
   * stable across ticks. TODO(trail-per-tick-model): under #169 it's
   * IR-derived per tick and a change re-resolves this slot.
   */
  readonly activeModel?: Pick<ExecutionTarget, "provider" | "modelId" | "capabilities">;
  /**
   * The tools the session can reach at this tick — the model-exposed
   * registry (`session.tools.list({ exposure: "model" })`), NOT the tick's
   * allowlisted view: a prompt section that maps the territory must name the
   * tools an allowlist (a tool-search extension) hides from the request.
   * Each carries `summary` / `group` / `binding` for grouping and prose.
   */
  readonly tools?: readonly ToolInfo[];

  /**
   * The declared prose for the groups those tools file under —
   * {@link ToolGroupInfo} per group path, from the executor's `groups` handle.
   * A group a tool names without a declaration here still exists (the tree is
   * the set of paths); it just renders without prose.
   */
  readonly toolGroups?: readonly ToolGroupInfo[];
  /**
   * Where this render falls in its execution: the 1-based tick and the
   * execution's ceiling. Produced by the loop; absent outside a tick.
   */
  readonly tick?: { readonly index: number; readonly max: number };
}
