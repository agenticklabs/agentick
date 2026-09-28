/**
 * The formatter pass: `collect` produces semantic blocks, this lowers every
 * entry through its formatter so a `RenderedTree` leaves the compiler
 * wire-shaped (ADR 22 §D2, §D5).
 */

import type {
  FormatterRef,
  ReconcileDiagnostic,
  RenderedTree,
  SemanticContentBlock,
} from "@agentick/spec";
import {
  declaredFormatterResolver,
  describeUnresolvedFormatter,
  resolveFormatterRef,
  type DefinedFormatter,
  type FormatterResolution,
} from "@agentick/formatters";
import { omitUndefined } from "@agentick/utils";

export interface ApplyFormattersInput {
  readonly formatters: ReadonlyMap<string, DefinedFormatter>;
  readonly defaultFormatterId: string;
  /** The ref an entry without `renderedWith` renders with. */
  readonly fallback: FormatterRef;
  /** Renders every entry, whatever `renderedWith` says, and disables formatter islands. */
  readonly pinned?: DefinedFormatter;
  /** When given, receives one `formatter-unresolved` warning per distinct unresolvable ref. */
  readonly diagnostics?: ReconcileDiagnostic[];
}

export function applyFormatters(tree: RenderedTree, input: ApplyFormattersInput): RenderedTree {
  const { formatters, defaultFormatterId, fallback, pinned, diagnostics } = input;
  const reported = new Set<string>();
  const resolve = (ref: FormatterRef): DefinedFormatter => {
    if (pinned !== undefined) return pinned;
    const resolution = resolveFormatterFromMap(formatters, ref, defaultFormatterId);
    if (resolution.match === "fallback" && diagnostics !== undefined) {
      const key = `${ref.id}\0${ref.format ?? ""}`;
      if (!reported.has(key)) {
        reported.add(key);
        diagnostics.push(unresolvedFormatterDiagnostic(ref, resolution.formatter));
      }
    }
    return resolution.formatter;
  };
  // ADR 94 §islands: a section that declared its own dialect is lowered in it,
  // unless a pinned formatter was asked to render everything.
  const islands = pinned !== undefined ? undefined : declaredFormatterResolver(formatters);

  const entries = tree.context.entries.map((entry) => ({
    ...entry,
    content: resolve(entry.renderedWith ?? fallback)(
      entry.content as readonly SemanticContentBlock[],
      islands,
    ),
  }));
  const content =
    tree.content && tree.content.length > 0
      ? resolve(tree.renderedWith ?? fallback)(
          tree.content as readonly SemanticContentBlock[],
          islands,
        )
      : tree.content;
  return {
    ...tree,
    context: {
      ...tree.context,
      entries,
    },
    ...omitUndefined({ content }),
  };
}

/**
 * `resolveFormatterRef` with the compiler's fallback: the formatter registered
 * under `defaultId`, or a pass-through standing in for markdown. A
 * `"fallback"` match means the ref asked for a formatter the registry lacks.
 */
export function resolveFormatterFromMap(
  formatters: ReadonlyMap<string, DefinedFormatter>,
  ref: FormatterRef,
  defaultId: string,
): FormatterResolution {
  const fallback =
    formatters.get(defaultId) ??
    (Object.assign((blocks: readonly SemanticContentBlock[]) => blocks, {
      __identity: {
        id: "formatter.markdown",
        format: "markdown" as const,
      },
    }) as DefinedFormatter);
  return resolveFormatterRef(formatters, ref, fallback);
}

export function unresolvedFormatterDiagnostic(
  ref: FormatterRef,
  used: DefinedFormatter,
): ReconcileDiagnostic {
  return {
    severity: "warning",
    code: "formatter-unresolved",
    message: describeUnresolvedFormatter(ref, used),
    metadata: {
      requestedId: ref.id,
      ...(ref.format !== undefined ? { requestedFormat: ref.format } : {}),
      usedId: used.__identity.id,
      usedFormat: used.__identity.format,
    },
  };
}

export function mimeForFormatter(formatter: FormatterRef): string {
  const format = formatter.format ?? "markdown";
  if (format === "markdown") return "text/markdown";
  if (format === "xml") return "application/xml";
  if (format === "json") return "application/json";
  return "text/plain";
}
