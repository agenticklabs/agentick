/**
 * `<Knobs />` — the React face of `knobs()`: the knobs section under the
 * `knobs` placement, plus `knob_set`.
 *
 *   1. `<Knobs />`                         the knobs section
 *   2. `<Knobs>{({ groups }) => …}</Knobs>`  your content in the placement
 *   3. `<Knobs.Provider>` + `<Knobs.Controls />` + `useKnobsContext()`
 *      for full custom rendering; the tool registers unconditionally.
 *
 * Renders nothing while no knob is registered (Provider mode excepted).
 *
 * @see ../knobs-node.ts
 */

import React, { createContext, useContext, useMemo, useSyncExternalStore } from "react";
import type { KnobDescriptor, KnobsDispatchInput } from "@agentick/spec";
import { Project, Section, Tool, useBridges } from "@agentick/compiler-react";

import {
  buildGroups,
  formatKnobs,
  knobSetTool,
  type KnobGroup,
  type KnobGroups,
  type KnobInfo,
  type KnobSetDeps,
} from "../section.js";

const h = React.createElement;

export interface KnobsContextValue extends KnobGroups {
  readonly knobs: readonly KnobInfo[];
  readonly get: (id: string) => KnobInfo | undefined;
}

export type KnobsRenderFn = (placed: { readonly groups: readonly KnobGroup[] }) => React.ReactNode;

export interface KnobsProps {
  readonly children?: KnobsRenderFn;
}

const KnobsContext = createContext<KnobsContextValue | null>(null);

function KnobSetTool(): React.ReactElement {
  const { knobs } = useBridges();
  return h(Tool<KnobsDispatchInput, KnobSetDeps>, {
    definition: knobSetTool,
    use: {
      knobs,
    },
  });
}

function KnobsPlacement({ children }: { readonly children: React.ReactNode }): React.ReactElement {
  return h(Project, { projectionKey: "knobs" }, children);
}

function knobsSection(grouped: KnobGroups): React.ReactElement {
  return h(Section, { id: "knobs", title: "Knobs" }, formatKnobs(grouped));
}

function useKnobsSnapshot(): KnobGroups & { readonly descriptors: readonly KnobDescriptor[] } {
  const { knobs } = useBridges();
  const subscribe = React.useCallback(
    (listener: () => void) => knobs.subscribeAll(listener),
    [knobs],
  );
  const getSnapshot = React.useCallback(() => knobs.list(), [knobs]);
  const descriptors = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useMemo(() => ({ descriptors, ...buildGroups(descriptors) }), [descriptors]);
}

interface KnobsComponent extends React.FC<KnobsProps> {
  Provider: React.FC<{ children: React.ReactNode }>;
  Controls: React.FC<KnobsControlsProps>;
}

function KnobsImpl(props: KnobsProps): React.ReactElement | null {
  const { descriptors, groups, hasInlineKnobs } = useKnobsSnapshot();
  if (descriptors.length === 0) return null;
  return h(
    React.Fragment,
    null,
    h(KnobSetTool, null),
    h(
      KnobsPlacement,
      null,
      props.children === undefined
        ? knobsSection({ groups, hasInlineKnobs })
        : props.children({ groups }),
    ),
  );
}

function KnobsProvider({ children }: { children: React.ReactNode }): React.ReactElement {
  const { descriptors, groups, hasInlineKnobs } = useKnobsSnapshot();
  const contextValue = useMemo((): KnobsContextValue => {
    const knobs = groups.flatMap((g) => g.knobs);
    return {
      knobs,
      groups,
      hasInlineKnobs,
      get: (id) => knobs.find((k) => k.id === id),
    };
  }, [groups, hasInlineKnobs]);

  return h(
    React.Fragment,
    null,
    h(KnobSetTool, null),
    descriptors.length === 0
      ? children
      : h(KnobsContext.Provider, { value: contextValue }, children),
  );
}

interface KnobsControlsProps {
  readonly renderKnob?: (knob: KnobInfo) => React.ReactNode;
  readonly renderGroup?: (group: KnobGroup) => React.ReactNode;
}

function KnobsControls(props: KnobsControlsProps): React.ReactElement | null {
  const ctx = useContext(KnobsContext);
  if (!ctx) return null;
  if (props.renderGroup) {
    return h(KnobsPlacement, null, ...ctx.groups.map((g) => props.renderGroup!(g)));
  }
  if (props.renderKnob) {
    return h(KnobsPlacement, null, ...ctx.knobs.map((k) => props.renderKnob!(k)));
  }
  return h(KnobsPlacement, null, knobsSection(ctx));
}

export function useKnobsContext(): KnobsContextValue {
  const ctx = useContext(KnobsContext);
  if (!ctx) throw new Error("useKnobsContext must be used inside <Knobs.Provider>");
  return ctx;
}

export function useKnobsContextOptional(): KnobsContextValue | null {
  return useContext(KnobsContext);
}

export const Knobs: KnobsComponent = Object.assign(KnobsImpl, {
  Provider: KnobsProvider,
  Controls: KnobsControls,
});
