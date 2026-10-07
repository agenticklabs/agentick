import type {
  KnobDescriptor,
  KnobPrimitive,
  KnobRegistration,
  KnobValueType,
  StandardSchemaV1,
} from "@agentick/spec";
import { omitUndefined } from "@agentick/utils";

export interface KnobOptions {
  readonly description?: string;
  readonly valueType?: KnobValueType;
  readonly group?: string;
  readonly options?: readonly KnobPrimitive[];
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly required?: boolean;
  readonly inline?: boolean;
  /** Model-visible but not model-settable: `knob_set` rejects writes; only application code sets it. */
  readonly readOnly?: boolean;
  readonly validate?: (value: KnobPrimitive) => true | string;
  readonly schema?: StandardSchemaV1;
}

/**
 * `ctx.knob(id, initial, options)`: declares the knob in this render and
 * returns its committed value, or `initial`. A literal `initial` reads as its
 * primitive type (`false` → `boolean`); name a union explicitly to narrow it.
 */
export interface KnobReader {
  (id: string, initial: boolean, options?: KnobOptions): boolean;
  (id: string, initial: number, options?: KnobOptions): number;
  (id: string, initial: string, options?: KnobOptions): string;
  <T extends KnobPrimitive>(id: string, initial: T, options?: KnobOptions): T;
  /** Committed knobs, and those this render declares before this point in tree order. */
  list(): readonly KnobDescriptor[];
}

// TODO(fn-momentary-knob): `momentary` resets on execution end, which only React's useKnob observes.
export function knobRegistration(
  initial: KnobPrimitive,
  options: KnobOptions & { readonly momentary?: boolean } = {},
): KnobRegistration {
  return {
    defaultValue: initial,
    valueType: options.valueType ?? (typeof initial as KnobValueType),
    ...omitUndefined({
      description: options.description,
      group: options.group,
      options: options.options,
      min: options.min,
      max: options.max,
      step: options.step,
      maxLength: options.maxLength,
      pattern: options.pattern,
      required: options.required,
      momentary: options.momentary,
      inline: options.inline,
      readOnly: options.readOnly,
      validate: options.validate,
      schema: options.schema,
    }),
  };
}
