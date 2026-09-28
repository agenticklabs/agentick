import { section } from "@agentick/compiler";
import type { AgentDeferred, AgentNodes } from "@agentick/spec";
import { deferred, element } from "@agentick/spec";
import { tool } from "@agentick/tool";

import { buildGroups, formatKnobs, knobSetTool, type KnobGroup } from "./section.js";

export interface KnobsOptions {
  /** What goes in the knobs placement. Omitted, the knobs section. */
  readonly render?: (placed: { readonly groups: readonly KnobGroup[] }) => AgentNodes;
}

/** Places the knobs section at this position and gives the model `knob_set`. Nothing while no knob is registered. */
export function knobs(options: KnobsOptions = {}): AgentDeferred {
  return deferred("knobs", (ctx) => {
    const descriptors = ctx.bridges.knobs.list();
    if (descriptors.length === 0) return null;
    const grouped = buildGroups(descriptors);
    return [
      tool(knobSetTool, {
        use: {
          knobs: ctx.bridges.knobs,
        },
      }),
      element(
        "project",
        { projectionKey: "knobs" },
        options.render === undefined
          ? section(
              {
                id: "knobs",
                title: "Knobs",
              },
              formatKnobs(grouped),
            )
          : options.render({ groups: grouped.groups }),
      ),
    ];
  });
}

/** `knobs()` as an agentick JSX component; `children` is the render callback. */
export function Knobs({ children }: { readonly children?: KnobsOptions["render"] }): AgentDeferred {
  return knobs(children === undefined ? {} : { render: children });
}
