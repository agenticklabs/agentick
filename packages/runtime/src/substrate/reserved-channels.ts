/**
 * Session channels a framework harness publishes on. A client may not publish
 * on one (`session/publish`), so a frame there is always the harness's own.
 * Each harness module reserves its channels at load, the same side-effect
 * registration `registerNamespaceSlot` uses, so no layer names another
 * package's channels.
 */

const reserved = new Set<string>();

export function reserveChannel(name: string): void {
  reserved.add(name);
}

export function isReservedChannel(name: string): boolean {
  return reserved.has(name);
}
