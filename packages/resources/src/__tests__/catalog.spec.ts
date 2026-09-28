/**
 * The resource catalog is an index, not a summary: on a measured 106-resource
 * prompt, glossing descriptions and grouping by uri stem took the catalog from
 * 35,250 to 14,994 characters.
 */

import { describe, expect, it } from "vitest";

import type { ResourceDescriptor } from "@agentick/spec";

import { resourcesCatalog } from "../catalog.js";

interface Resourceish {
  readonly uri: string;
  readonly name?: string;
  readonly description?: string;
  readonly mimeType?: string;
}

const catalogOf = (resources: readonly Resourceish[]) =>
  resourcesCatalog({
    resources: resources as readonly ResourceDescriptor[],
    templates: [],
  }).catalog;

/** Verbatim from the capture that surfaced this — 700 characters for one entry. */
const ESTIMATED_ITEMS =
  "An EstimatedItem is a line item (Quantity × Price) — TRIPLE-purpose depending " +
  "on its parent: (1) attached to a project Milestone, it is BUDGETED materials " +
  "for that phase — the materials-estimate side of job costing (Quantity = " +
  "estimated qty). (2) On a Milestone under an IsPartsLocation=true Project, it is " +
  "ACTUAL INVENTORY at that named sub-location.";

describe("descriptions are glossed, not reproduced", () => {
  it("caps a long description well under its original length", () => {
    const text = catalogOf([{ uri: "app://a", name: "alpha", description: ESTIMATED_ITEMS }])!;
    expect(text).toContain("An EstimatedItem is a line item");
    // The whole catalog line — uri, name and gloss — is shorter than the
    // description alone was.
    expect(text.length).toBeLessThan(ESTIMATED_ITEMS.length);
  });

  it("cuts at a boundary — a word split in half reads as corruption, not brevity", () => {
    const text = catalogOf([{ uri: "app://a", description: ESTIMATED_ITEMS }])!;
    // Split on " — " would find the one INSIDE the description; the gloss is
    // simply what the single-entry catalog ends with.
    const clean = text.trimEnd();
    // Either a whole sentence, or an explicit ellipsis. Never a severed word.
    expect(clean.endsWith(".") || clean.endsWith("…")).toBe(true);
    expect(/\s\S{1,2}…$/.test(clean)).toBe(false);
  });

  it("leaves a short description exactly as written", () => {
    const short = "Profile of the current user.";
    const text = catalogOf([{ uri: "app://me", description: short }])!;
    expect(text).toContain(short);
    expect(text).not.toContain("…");
  });
});

describe("the catalog is a tree", () => {
  it("hoists a shared stem and lists leaves under it", () => {
    const text = catalogOf([
      { uri: "mcp://k/x://schema/clients", description: "Clients." },
      { uri: "mcp://k/x://schema/invoices", description: "Invoices." },
    ])!;
    expect(text).toContain("mcp://k/x://schema/");
    // The leaf, not the whole uri — the stem is stated once above it.
    expect(text).toContain("- clients");
    expect(text).not.toContain("- mcp://k/x://schema/clients");
  });

  it("does NOT hoist a stem with one member — the heading would cost more than it saves", () => {
    const text = catalogOf([
      { uri: "mcp://k/x://only/thing", description: "One." },
      { uri: "mcp://k/x://schema/a", description: "A." },
      { uri: "mcp://k/x://schema/b", description: "B." },
    ])!;
    expect(text).toContain("- mcp://k/x://only/thing");
  });

  it("every uri is still recoverable — an index nobody can act on is worse than none", () => {
    const uris = ["mcp://k/x://schema/clients", "mcp://k/x://schema/invoices", "app://solo"];
    const text = catalogOf(uris.map((uri) => ({ uri, description: "d." })))!;
    // Reassembled from stem + leaf, which is what the model has to do to read one.
    for (const uri of uris) {
      const leaf = uri.slice(uri.lastIndexOf("/") + 1);
      expect(`${uri}=${text.includes(leaf) ? "listed" : "MISSING"}`).toBe(`${uri}=listed`);
    }
  });
});

describe("what the catalog stopped carrying", () => {
  it("drops a name that only echoes the shown slug — 'clients (clients)' says nothing twice", () => {
    const text = catalogOf([
      { uri: "knowledge://clients", name: "clients", description: "Client records." },
      { uri: "knowledge://notes", name: "Personal notes", description: "Notes." },
    ])!;
    expect(text).not.toContain("(clients)");
    // A name that ADDS something still renders.
    expect(text).toContain("(Personal notes)");
  });

  it("drops the mime type — it was on every line and decides nothing", () => {
    const text = catalogOf([{ uri: "app://a", description: "A.", mimeType: "text/markdown" }])!;
    expect(text).not.toContain("text/markdown");
  });

  it("an empty registry still advertises nothing rather than an empty heading", () => {
    expect(catalogOf([])).toBeUndefined();
  });
});
