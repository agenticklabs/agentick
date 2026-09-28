import type { ResourcesSnapshot } from "@agentick/spec";

/** One catalog line's source: a fixed resource, or a template under its `uriTemplate`. */
export interface CatalogEntry {
  readonly uri: string;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly mimeType?: string | undefined;
}

export interface ResourcesCatalog {
  /** The default catalog text, or `undefined` when nothing is registered. */
  readonly catalog: string | undefined;
  readonly resources: readonly CatalogEntry[];
}

/**
 * The model-facing index of what can be read: uris, names and one-line
 * glosses, never the content (the model reads a uri with `resource_read`).
 */
export function resourcesCatalog(snapshot: ResourcesSnapshot | undefined): ResourcesCatalog {
  const resources: CatalogEntry[] = [
    ...(snapshot?.resources ?? []).map((r) => ({
      uri: r.uri,
      name: r.name,
      description: r.description,
      mimeType: r.mimeType,
    })),
    ...(snapshot?.templates ?? []).map((t) => ({
      uri: t.uriTemplate,
      name: t.name,
      description: t.description,
      mimeType: t.mimeType,
    })),
  ];
  return {
    catalog:
      resources.length === 0
        ? undefined
        : `Readable resources the application exposes on request (by uri):\n\n${groupByPrefix(resources).join("\n")}`,
    resources,
  };
}

// An index, not a summary: on a measured 106-resource prompt, 77% of the catalog was descriptions.
const CATALOG_GLOSS_MAX = 100;

/** First sentence, capped at a sentence or word boundary. */
function gloss(description: string): string {
  const trimmed = description.trim().replace(/\s+/g, " ");
  if (trimmed.length <= CATALOG_GLOSS_MAX) return trimmed;
  const stop = trimmed.slice(0, CATALOG_GLOSS_MAX).lastIndexOf(". ");
  if (stop > CATALOG_GLOSS_MAX / 2) return trimmed.slice(0, stop + 1);
  const space = trimmed.slice(0, CATALOG_GLOSS_MAX).lastIndexOf(" ");
  return `${trimmed.slice(0, space > 0 ? space : CATALOG_GLOSS_MAX)}…`;
}

function stemOf(uri: string): string {
  const cut = uri.lastIndexOf("/");
  return cut <= 0 ? "" : uri.slice(0, cut + 1);
}

/** A shallow tree grouped by uri stem; a group of one is inlined. */
function groupByPrefix(entries: readonly CatalogEntry[]): string[] {
  const groups = new Map<string, CatalogEntry[]>();
  for (const entry of entries) {
    const stem = stemOf(entry.uri);
    const bucket = groups.get(stem) ?? [];
    bucket.push(entry);
    groups.set(stem, bucket);
  }
  const out: string[] = [];
  for (const [stem, bucket] of groups) {
    const grouped = stem !== "" && bucket.length > 1;
    // A list item, not a bare line: markdown would glue a bare line onto the previous bullet.
    if (grouped) out.push(`- ${stem}`);
    for (const entry of bucket) out.push(formatCatalogLine(entry, grouped ? stem : ""));
  }
  return out;
}

function formatCatalogLine(entry: CatalogEntry, stem: string): string {
  const shown =
    stem !== "" && entry.uri.startsWith(stem) ? entry.uri.slice(stem.length) : entry.uri;
  let line = `${stem !== "" ? "  " : ""}- ${shown}`;
  if (entry.name !== undefined && entry.name !== entry.uri && entry.name !== shown) {
    line += ` (${entry.name})`;
  }
  if (entry.description !== undefined) line += ` — ${gloss(entry.description)}`;
  return line;
}
