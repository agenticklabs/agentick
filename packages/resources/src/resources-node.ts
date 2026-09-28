import type { AgentDeferred, AgentNodes } from "@agentick/spec";
import { deferred, element } from "@agentick/spec";

import { resourcesCatalog, type ResourcesCatalog } from "./catalog.js";

export interface ResourcesOptions {
  readonly title?: string;
  /** Replaces the default catalog text; returning `null` places nothing. */
  readonly render?: (placed: ResourcesCatalog) => AgentNodes;
}

/** Places the resource catalog here, under the `resources` placement key. */
export function resources(options: ResourcesOptions = {}): AgentDeferred {
  return deferred("resources", (ctx) => {
    const placed = resourcesCatalog(ctx.bridges.resources?.snapshot());
    const body = options.render ? options.render(placed) : placed.catalog;
    if (body === undefined || body === null || body === "") {
      return element("project", { projectionKey: "resources" });
    }
    return element(
      "project",
      { projectionKey: "resources" },
      element(
        "section",
        {
          id: "resources-catalog",
          title: options.title ?? "Available resources",
        },
        body,
      ),
    );
  });
}

/** `resources()` as an agentick JSX component; `children` is the render callback. */
export function Resources({
  children,
  ...options
}: Omit<ResourcesOptions, "render"> & {
  readonly children?: ResourcesOptions["render"];
}): AgentDeferred {
  return resources(children === undefined ? options : { ...options, render: children });
}
