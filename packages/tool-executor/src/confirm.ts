/**
 * `tool:confirm` — the step inside dispatch that decides whether to ask the
 * user and, if so, asks. A command, `exposure: "internal"`: reachable
 * only from the dispatch body, hookable like any other. The body is dumb —
 * `ask: false` resolves as approved without asking, `ask: true` elicits — and
 * everything a deployment wants to decide about confirmation is a hook on it.
 */
import type {
  ToolAnnotations,
  ToolConfirmationResolution,
  ToolDeclaration,
  ToolHandlerCtx,
} from "@agentick/spec";

import type { ToolConfirmationReply } from "./confirmation-schema.js";

declare module "@agentick/runtime" {
  interface CommandRegistry {
    "tool:confirm": { input: ToolConfirmInput; output: ToolConfirmationResolution };
  }
}

export interface ToolConfirmInput {
  readonly declaration: ToolDeclaration;
  /** Validated arguments. */
  readonly input: unknown;
  /**
   * The model's tool call id — the op id and the resolution key off it, and
   * how the body finds the in-flight dispatch it belongs to (its abort
   * controller settles a pending ask; the harness tracks it, not the input).
   */
  readonly toolCallId: string;
  /** Work-path coordinates for the op's scope. */
  readonly sessionId?: string;
  readonly executionId?: string;
  readonly tickId?: string;
  /** Projected from the tool's annotations; a hook may rewrite it. */
  readonly ask: boolean;
  /** The tool itself asked (`requiresConfirmation`); the hints did not decide this. */
  readonly declared: boolean;
  /** A steer into the execution answers a pending ask with a denial. A hook sets `false` to keep waiting. */
  readonly declineOnSteer: boolean;
  /**
   * What the user sees. These three fields ARE the elicitation the body
   * sends: `message` is its prompt, `preview` rides under `metadata.preview`
   * (a diff, a cost, whatever the UI renders beside the arguments),
   * `timeoutMs` bounds the wait. Resolved from `confirmationMessage` /
   * `confirmationPreview` before any hook runs, so a hook rewrites them like
   * any other field and the body sends what it was handed.
   */
  readonly message?: string;
  readonly preview?: unknown;
  readonly timeoutMs?: number;
}

/**
 * The tool's own word, projected. `requiresConfirmation` if declared — boolean
 * or predicate on the validated input + ctx — else the advisory hints:
 * read-only never asks, destructive asks, read-only wins when a server sends
 * both (MCP scopes `destructiveHint` to writes).
 */
export async function askFromAnnotations(
  declaration: ToolDeclaration,
  input: unknown,
  ctx: ToolHandlerCtx,
): Promise<{ readonly ask: boolean; readonly declared: boolean }> {
  const declared = declaration.annotations?.requiresConfirmation;
  if (declared === undefined) {
    return { ask: hintedVerdict(declaration.annotations), declared: false };
  }
  if (typeof declared === "function") {
    return { ask: await declared(input, ctx), declared: true };
  }
  return { ask: declared === true, declared: true };
}

export function hintedVerdict(annotations: ToolAnnotations | undefined): boolean {
  if (annotations?.readOnlyHint === true) return false;
  return annotations?.destructiveHint === true;
}

/** The record every resolution starts from: canonical name, session, the arguments asked about. */
export function confirmationBase(
  confirm: ToolConfirmInput,
  fallbackSessionId: string,
): Pick<ToolConfirmationResolution, "toolUseId" | "toolName" | "sessionId" | "arguments"> {
  return {
    toolUseId: confirm.toolCallId,
    toolName: confirm.declaration.name,
    sessionId: confirm.sessionId ?? fallbackSessionId,
    arguments: confirm.input as Record<string, unknown>,
  };
}

export const DECLINED_BY_STEER = "superseded by a new message";

/** A denial a hook returns instead of calling `next`: nobody is asked, the dispatch is refused. */
export function denied(confirm: ToolConfirmInput, reason?: string): ToolConfirmationResolution {
  return {
    toolUseId: confirm.toolCallId,
    toolName: confirm.declaration.name,
    sessionId: confirm.sessionId ?? "",
    arguments: confirm.input as Record<string, unknown>,
    outcome: "denied",
    asked: false,
    ...(reason !== undefined ? { reason } : {}),
  };
}

export type ConfirmationElicitResult =
  | { readonly outcome: "accepted"; readonly value: ToolConfirmationReply }
  | { readonly outcome: "declined"; readonly reason?: string }
  | { readonly outcome: "cancelled"; readonly reason?: string }
  | {
      readonly outcome: "failed";
      readonly failure: { readonly kind: string; readonly reason?: string };
    };

/** The validated reply out of an `accepted` result; `undefined` for any other outcome. */
export function extractReply(result: ConfirmationElicitResult): ToolConfirmationReply | undefined {
  return result.outcome === "accepted" ? result.value : undefined;
}

/** Torn down rather than answered — an abort or a host cancel. Distinct from a decline, which IS an answer. */
export function wasAborted(result: ConfirmationElicitResult): boolean {
  return (
    result.outcome === "cancelled" ||
    (result.outcome === "failed" && result.failure.kind === "aborted")
  );
}

/** The user's reason on a refusal, else the failure label. */
export function denialReason(
  result: ConfirmationElicitResult,
  reply: ToolConfirmationReply | undefined,
): string | undefined {
  if (reply !== undefined) return reply.reason;
  if (result.outcome === "declined" || result.outcome === "cancelled") return result.reason;
  if (result.outcome === "failed") return result.failure.reason ?? result.failure.kind;
  return undefined;
}
