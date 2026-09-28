/**
 * `<project projectionKey="timeline">…</project>` places a framework content
 * source. Its entry-level children (messages, sections) fold into one
 * `placement` fragment; other fragments from the subtree pass through unchanged.
 */

import type { ElementInstance } from "../../host/host-instance.js";
import type { CollectContext, Contributor } from "../contributor.js";
import type { EntryFragment, IRFragment } from "../fragments.js";

export interface ProjectProps {
  /** The placement key. Not `key`, which React reserves. */
  readonly projectionKey?: string;
}

export const projectContributor: Contributor = {
  type: "project",
  contribute(instance: ElementInstance, ctx: CollectContext): readonly IRFragment[] {
    const props = instance.props as unknown as ProjectProps;
    if (!props.projectionKey) {
      return [
        {
          kind: "diagnostic",
          diagnostic: {
            severity: "warning",
            message: `<project> without projectionKey at ${ctx.scope.path.join("/")}`,
            code: "MISSING_PROJECTION_KEY",
          },
        },
      ];
    }

    const contents: EntryFragment[] = [];
    const passthrough: IRFragment[] = [];
    for (const child of instance.children) {
      for (const frag of ctx.walk(child)) {
        if (frag.kind === "context-entry" || frag.kind === "section-content") {
          contents.push(frag);
        } else {
          passthrough.push(frag);
        }
      }
    }

    return [
      {
        kind: "placement",
        key: props.projectionKey,
        contents,
      },
      ...passthrough,
    ];
  },
};
