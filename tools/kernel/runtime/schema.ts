import type {
  StandardSchemaIssue,
  StandardSchemaV1 as Schema,
} from "../types/spec/standard-schema.ts";

export type {
  StandardSchemaV1 as Schema,
  StandardSchemaIssue as SchemaIssue,
  StandardSchemaResult as SchemaResult,
} from "../types/spec/standard-schema.ts";

export class SchemaViolation extends Error {
  override readonly name = "SchemaViolation";
  readonly issues: readonly StandardSchemaIssue[];
  constructor(issues: readonly StandardSchemaIssue[]) {
    super(issues.map((issue) => issue.message).join("; "));
    this.issues = issues;
  }
}

/** A handler's output failed its operation's `output` schema: the handler's fault, not the caller's. */
export class OutputInvalid extends Error {
  override readonly name = "OutputInvalid";
  readonly issues: readonly StandardSchemaIssue[];
  constructor(issues: readonly StandardSchemaIssue[]) {
    super(issues.map((issue) => issue.message).join("; "));
    this.issues = issues;
  }
}

export async function validate<T>(
  schema: Schema<T>,
  value: unknown,
  Violation: new (issues: readonly StandardSchemaIssue[]) => Error = SchemaViolation,
): Promise<T> {
  const result = await schema["~standard"].validate(value);
  if (result.issues) throw new Violation(result.issues);
  return result.value;
}

export const predicate = <T>(
  accepts: (value: unknown) => value is T,
  expected: string,
): Schema<T> => ({
  "~standard": {
    version: 1,
    vendor: "kernel",
    validate: (value) =>
      accepts(value) ? { value } : { issues: [{ message: `expected ${expected}` }] },
  },
});

type FieldType = "string" | "number" | "boolean" | "object" | "array";

/** An object schema checking only the named fields' runtime types. */
export const fields = <T>(spec: Readonly<Record<string, FieldType>>): Schema<T> =>
  predicate(
    (v): v is T =>
      typeof v === "object" &&
      v !== null &&
      Object.entries(spec).every(([key, type]) => {
        const field = (v as Record<string, unknown>)[key];
        return type === "array" ? Array.isArray(field) : typeof field === type && field !== null;
      }),
    `{ ${Object.keys(spec).join(", ")} }`,
  );
