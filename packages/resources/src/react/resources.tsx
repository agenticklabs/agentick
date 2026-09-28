/** @jsxRuntime automatic */
import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import { Project, Section } from "@agentick/compiler-react";

import { resourcesCatalog, type ResourcesCatalog } from "../catalog.js";
import { useResourceBridge } from "./use-resource-bridge.js";

export interface ResourcesProps {
  readonly title?: string;
  /** Replaces the default catalog text; returning `null` places nothing. */
  readonly children?: (placed: ResourcesCatalog) => ReactNode;
}

/** Places the resource catalog here, under the `resources` placement key. */
export function Resources({ title, children }: ResourcesProps): ReactNode {
  const bridge = useResourceBridge();
  const subscribe = useCallback(
    (listener: () => void) => bridge?.subscribeAll(listener) ?? (() => undefined),
    [bridge],
  );
  const catalogText = () => resourcesCatalog(bridge?.snapshot()).catalog;
  useSyncExternalStore(subscribe, catalogText, catalogText);
  const placed = resourcesCatalog(bridge?.snapshot());
  const body = children ? children(placed) : placed.catalog;
  if (body === undefined || body === null || body === "") {
    return <Project projectionKey="resources" />;
  }
  return (
    <Project projectionKey="resources">
      <Section id="resources-catalog" title={title ?? "Available resources"}>
        {body}
      </Section>
    </Project>
  );
}
