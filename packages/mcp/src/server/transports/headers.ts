/** Headers as the wire delivers them: Node's `IncomingHttpHeaders`, the SDK's `IsomorphicHeaders`. */
export type WireHeaders = Readonly<Record<string, string | string[] | undefined>>;

/** Headers as the security pipeline reads them off `ctx.metadata.headers`. */
export type ConnectionHeaders = Readonly<Record<string, string | undefined>>;

/** Collapse a possibly-array header value to a single string. */
export function headerString(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value.join(", ") : value;
}

export function flattenHeaders(headers: WireHeaders): ConnectionHeaders {
  const flat: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(headers)) flat[key] = headerString(value);
  return flat;
}
