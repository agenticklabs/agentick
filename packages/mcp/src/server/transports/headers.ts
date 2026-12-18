/** Headers as the wire delivers them: Node's `IncomingHttpHeaders`, the SDK's `IsomorphicHeaders`. */
export type WireHeaders = Readonly<Record<string, string | string[] | undefined>>;

/** Headers as the security pipeline reads them off `ctx.metadata.headers`. */
export type ConnectionHeaders = Readonly<Record<string, string | undefined>>;

/** Collapse a possibly-array header value to a single string. */
export function headerString(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value.join(", ") : value;
}

/** Headers as a fetch `Request` carries them, which is how the SDK hands a request's headers over. */
export function fetchHeaders(headers: WireHeaders): Headers {
  const out = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    for (const each of Array.isArray(value) ? value : value === undefined ? [] : [value])
      out.append(key, each);
  }
  return out;
}

export function flattenHeaders(headers: WireHeaders): ConnectionHeaders {
  const flat: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(headers)) flat[key] = headerString(value);
  return flat;
}
