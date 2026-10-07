/**
 * Reduce an unknown error value to a single-line reason string.
 *
 * Resolution order, first match wins:
 *
 *   1. Already a `string` → returned verbatim.
 *   2. `Error` instance → `.message`.
 *   3. Object with a `_tag: string` (the Effect tagged-error shape) →
 *      the tag.
 *   4. Anything `JSON.stringify`-able → JSON.
 *   5. Fallback: `String(value)`.
 *
 * The result is a single line — callers that want richer detail
 * should reach for `reasonOfCause` in `@agentick/utils/effect`.
 */
export function reasonOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  if (
    typeof value === "object" &&
    value !== null &&
    "_tag" in value &&
    typeof (value as { _tag: unknown })._tag === "string"
  ) {
    return (value as { _tag: string })._tag;
  }
  try {
    const json = JSON.stringify(value);
    // JSON.stringify returns `undefined` for `undefined`, functions, and
    // symbols — fall back to String() so reasonOf always returns a string.
    if (json !== undefined) return json;
  } catch {
    // Cyclic structures throw — drop to String().
  }
  return String(value);
}
