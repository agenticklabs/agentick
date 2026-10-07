import { AgentickError, registerAgentickError } from "./errors.ts";
import type { Outcome } from "./outcome.ts";
import type { StandardSchemaIssue, StandardSchemaV1 } from "@agentick/spec";
export type {
  StandardSchemaIssue as SchemaIssue,
  StandardSchemaResult as SchemaResult,
} from "@agentick/spec";

/** A validator from any Standard Schema library: it accepts anything and yields a `T`. */
export type Schema<T = unknown> = StandardSchemaV1<unknown, T>;

type Issues = { readonly issues: readonly StandardSchemaIssue[] };
const describe = ({ issues }: Issues) => issues.map((issue) => issue.message).join("; ");

export class SchemaViolation extends AgentickError {
  readonly _tag = "SchemaViolation" as const;
  readonly issues: readonly StandardSchemaIssue[];
  constructor(args: Issues) {
    super(describe(args));
    this.issues = args.issues;
  }
}
registerAgentickError("SchemaViolation", SchemaViolation);

/** A handler's output failed its operation's `output` schema: the handler's fault, not the caller's. */
export class OutputInvalid extends AgentickError {
  readonly _tag = "OutputInvalid" as const;
  readonly issues: readonly StandardSchemaIssue[];
  constructor(args: Issues) {
    super(describe(args));
    this.issues = args.issues;
  }
}
registerAgentickError("OutputInvalid", OutputInvalid);

export async function validate<T>(
  schema: Schema<T>,
  value: unknown,
): Promise<Exclude<Outcome<T, SchemaViolation>, { kind: "interrupted" }>> {
  const result = await schema["~standard"].validate(value);
  if (result.issues) return { kind: "failed", error: new SchemaViolation(result) };
  return { kind: "succeeded", value: result.value };
}
