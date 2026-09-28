/**
 * `<Project projectionKey>` places a framework content source (`<Timeline>`,
 * `<Resources>`, `<Knobs>`, `<McpServers>`) at this position in the tree.
 */

import * as React from "react";
import type { ReactNode } from "react";

export interface ProjectProps {
  /** The placement key. Not `key`, which React reserves. */
  readonly projectionKey: string;
  /** The placed content. */
  readonly children?: ReactNode;
}

export function Project(props: ProjectProps): React.JSX.Element {
  return React.createElement("project", { projectionKey: props.projectionKey }, props.children);
}
Project.displayName = "Project";
