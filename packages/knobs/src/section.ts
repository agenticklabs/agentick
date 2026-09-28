/**
 * The knobs section and `knob_set`, shared by `knobs()` and `<Knobs>`.
 *
 * `knob_set` validation (exactly one of name/group, existence, type, options,
 * bounds, length/pattern, custom `validate`) lives on `KnobsHarness.dispatch`.
 */

import type {
  KnobDescriptor,
  KnobPrimitive,
  KnobSemanticType,
  KnobsDispatchInput,
  KnobsHarnessProtocol,
} from "@agentick/spec";
import { jsonSchema } from "@agentick/spec";
import { defineTool, type ToolSpec } from "@agentick/tool";

/**
 * Read-only snapshot of a knob for rendering. Combines the bridge's
 * `KnobDescriptor` with a derived `semanticType` for knob_set UX.
 */
export interface KnobInfo extends KnobDescriptor {
  readonly semanticType: KnobSemanticType;
}

export interface KnobGroup {
  /** Group name; `""` for ungrouped knobs (rendered first, no heading). */
  readonly name: string;
  readonly knobs: readonly KnobInfo[];
}

function inferSemanticType(desc: KnobDescriptor): KnobSemanticType {
  if (desc.valueType === "boolean") return "toggle";
  if (desc.valueType === "number" && (desc.min !== undefined || desc.max !== undefined))
    return "range";
  if (desc.valueType === "number") return "number";
  if (desc.valueType === "string" && desc.options && desc.options.length > 0) return "select";
  return "text";
}

// ============================================================================
// Grouping
// ============================================================================

export interface KnobGroups {
  readonly groups: readonly KnobGroup[];
  readonly hasInlineKnobs: boolean;
}

export function buildGroups(descriptors: readonly KnobDescriptor[]): KnobGroups {
  const ungrouped: KnobInfo[] = [];
  const grouped = new Map<string, KnobInfo[]>();
  let hasInlineKnobs = false;

  for (const desc of descriptors) {
    if (desc.inline === true) {
      hasInlineKnobs = true;
      continue;
    }
    const info: KnobInfo = { ...desc, semanticType: inferSemanticType(desc) };
    if (desc.group) {
      const list = grouped.get(desc.group);
      if (list) list.push(info);
      else grouped.set(desc.group, [info]);
    } else {
      ungrouped.push(info);
    }
  }

  const groups: KnobGroup[] = [];
  if (ungrouped.length > 0) groups.push({ name: "", knobs: ungrouped });
  for (const [name, knobs] of grouped) groups.push({ name, knobs });
  return { groups, hasInlineKnobs };
}

// ============================================================================
// Model-facing formatter
// ============================================================================

function formatValue(value: unknown): string {
  return typeof value === "string" ? `"${value}"` : String(value);
}

function formatKnobLine(knob: KnobInfo): string {
  const typeLabel = knob.momentary ? `momentary ${knob.semanticType}` : knob.semanticType;
  const head = `${knob.id} [${typeLabel}]: ${formatValue(knob.value)}${
    knob.description ? ` — ${knob.description}` : ""
  }`;
  const hints: string[] = [];
  if (knob.options && knob.options.length > 0) {
    hints.push(`options: ${knob.options.map(formatValue).join(", ")}`);
  }
  if (knob.min !== undefined || knob.max !== undefined) {
    hints.push(`${knob.min ?? "*"} - ${knob.max ?? "*"}`);
  }
  if (knob.step !== undefined) hints.push(`step ${knob.step}`);
  if (knob.maxLength !== undefined) hints.push(`max ${knob.maxLength} chars`);
  if (knob.pattern !== undefined) hints.push(`pattern: ${knob.pattern}`);
  if (knob.required) hints.push("required");
  if (knob.momentary) hints.push("resets after use");
  if (knob.readOnly) hints.push("read-only");
  return hints.length > 0 ? `${head} (${hints.join(", ")})` : head;
}

/** The knobs section's text: one line per knob, `### group` headings, ungrouped knobs first. */
export function formatKnobs({ groups, hasInlineKnobs }: KnobGroups): string {
  const lines: string[] = [
    "Knobs are adjustable parameters you can modify using the knob_set tool.",
    "",
  ];
  let first = true;
  for (const group of groups) {
    if (group.name === "") {
      for (const k of group.knobs) lines.push(formatKnobLine(k));
    } else {
      if (!first || lines.length > 2) lines.push("");
      lines.push(`### ${group.name}`);
      for (const k of group.knobs) lines.push(formatKnobLine(k));
    }
    first = false;
  }
  if (hasInlineKnobs) {
    lines.push("");
    lines.push(
      "Inline knobs (e.g., per-message collapse state) are not listed here. " +
        "Set them by name when needed.",
    );
  }
  return lines.join("\n").trimEnd();
}

// ============================================================================
// knob_set input schema (hand-rolled Standard Schema validator)
// ============================================================================

const knobSetSchema = jsonSchema<KnobsDispatchInput>(
  {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Name of the knob to set (mutually exclusive with group)",
      },
      group: {
        type: "string",
        description: "Group name — sets all knobs in the group (mutually exclusive with name)",
      },
      value: {
        anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }],
        description: "New value for the knob(s)",
      },
    },
    required: ["value"],
    additionalProperties: false,
  },
  {
    vendor: "agentick-knobs",
    validator: (raw) => {
      if (raw === null || typeof raw !== "object") {
        return { issues: [{ message: "knob_set input must be an object" }] };
      }
      const input = raw as Record<string, unknown>;
      const name = input.name;
      const group = input.group;
      const value = input.value;
      const issues: { message: string; path?: PropertyKey[] }[] = [];
      if (name !== undefined && typeof name !== "string") {
        issues.push({ message: "name must be a string", path: ["name"] });
      }
      if (group !== undefined && typeof group !== "string") {
        issues.push({ message: "group must be a string", path: ["group"] });
      }
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
        issues.push({ message: "value must be string, number, or boolean", path: ["value"] });
      }
      if (issues.length > 0) return { issues };
      return {
        value: {
          ...(typeof name === "string" ? { name } : {}),
          ...(typeof group === "string" ? { group } : {}),
          value: value as KnobPrimitive,
        },
      };
    },
  },
);

export type KnobSetDeps = {
  readonly knobs: KnobsHarnessProtocol;
};

// TODO(knob-set-capability): register through the handler ctx like other capability tools instead of `use`.
export const knobSetSpec: ToolSpec<KnobsDispatchInput, KnobSetDeps> = {
  name: "knob_set",
  description:
    "Set a knob value by name, or set every knob in a group at once. " +
    "Provide either name or group, not both. " +
    "Use this to adjust agent behavior knobs surfaced in the Knobs section.",
  inputSchema: knobSetSchema,
  handler: async (input, { use }) => use.knobs.dispatch(input),
};

export const knobSetTool = defineTool(knobSetSpec);
