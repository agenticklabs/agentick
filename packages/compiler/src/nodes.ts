/**
 * Node builders for the content kinds the compiler owns. Each produces the
 * same intrinsic its React component lowers to.
 */

import type {
  AgentDeferred,
  AgentElement,
  AgentNodes,
  MessageTimelineEntry,
  ModelSource,
  ProviderOptions,
  SessionMessage,
  TimelineEntry,
  Unsubscribe,
} from "@agentick/spec";
import { deferred, element, InvalidElement } from "@agentick/spec";
import { generateId } from "@agentick/utils";

import type { MessageProps } from "./collect/contributors/message.js";
import type { GenerationSettings } from "./collect/contributors/model.js";
import type { SectionProps } from "./collect/contributors/section.js";

export function message(props: MessageProps, ...children: AgentNodes[]): AgentElement {
  return element("message", { ...props }, ...children);
}

export function system(...children: AgentNodes[]): AgentElement {
  return element("message", { role: "system" }, ...children);
}

export function user(...children: AgentNodes[]): AgentElement {
  return element("message", { role: "user" }, ...children);
}

export function assistant(...children: AgentNodes[]): AgentElement {
  return element("message", { role: "assistant" }, ...children);
}

export function grounding(...children: AgentNodes[]): AgentElement {
  return element("message", { role: "grounding" }, element("section", {}, ...children));
}

export function section(options: SectionProps, ...children: AgentNodes[]): AgentElement {
  return element("section", { ...options }, ...children);
}

export type ApplicationTagName = `${string}-${string}`;

/** An application-defined tag, the function form of `<relevant-context source="rag">…</relevant-context>`. */
export function tag(
  name: ApplicationTagName,
  props: Readonly<Record<string, string | number | boolean>>,
  ...children: AgentNodes[]
): AgentElement {
  if (!name.includes("-")) {
    throw new InvalidElement({
      reason: `tag("${name}"): an application tag's name contains a hyphen, like "relevant-context"`,
    });
  }
  return element(name, { ...props }, ...children);
}

/** One `message` per message-kind timeline entry or session message; other entry kinds are skipped. */
export function messages(
  input: TimelineEntry | SessionMessage | readonly (TimelineEntry | SessionMessage)[],
): readonly AgentElement[] {
  const items: readonly (TimelineEntry | SessionMessage)[] = Array.isArray(input) ? input : [input];
  return items.flatMap((item) => {
    const message = isTimelineEntry(item)
      ? item.kind === "message"
        ? (item as MessageTimelineEntry).message
        : undefined
      : item;
    return message === undefined ? [] : [element("message", { ...message })];
  });
}

function isTimelineEntry(item: TimelineEntry | SessionMessage): item is TimelineEntry {
  return "kind" in item;
}

export type ModelOptions = GenerationSettings & {
  readonly model?: ModelSource;
  readonly providerOptions?: ProviderOptions;
};

/** Declares the step's model (the last one in tree order answers) and its generation settings; without `model`, only the settings. */
export function model({ model: source, ...settings }: ModelOptions = {}): AgentDeferred {
  return deferred(
    "model",
    (ctx, position) => {
      const models = ctx.bridges.models;
      if (source === undefined || models === undefined) return element("model", settings);
      const registration = position.keep(() => ({
        modelRef: generateId(),
        release: undefined as Unsubscribe | undefined,
      }));
      registration.release = models.register(registration.modelRef, source);
      position.onCommitOnce(() => () => registration.release?.());
      return element("model", {
        ...settings,
        modelRef: registration.modelRef,
      });
    },
    "model",
  );
}
