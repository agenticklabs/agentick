/**
 * IRFragment — discriminated-union pieces that contributors produce.
 *
 * The collector walks the host tree, dispatches to a Contributor per
 * element instance, and folds the resulting fragments into a
 * `RenderedTree`. This split keeps the collector small (~50 lines of
 * dispatch) and primitive logic local (one contributor per JSX type).
 *
 * @see docs/proposals/v2/blueprint/21-reconciler-implementation.md §Layer B
 */

import type {
  ContentBlock,
  FormatDiagnostic,
  FormatterRef,
  MessageEntry,
  MessageRole,
  MCPDeclaration,
  ModelDeclaration,
  OutputDeclaration,
  ProviderOptions,
  ProviderToolDeclaration,
  ResourceDeclaration,
  SemanticContentBlock,
  SemanticNode,
  SpecConfig,
  ToolDeclaration,
} from "@agentick/spec";

export type IRFragment = EntryFragment | OtherFragment;

/** A fragment that lands as one context entry at entry level. */
export type EntryFragment =
  | { readonly kind: "context-entry"; readonly entry: MessageEntry }
  /**
   * A `<section>`'s content blocks — one `sectionNode` carrier holding the
   * section's structure, still unlowered (ADR 94). NOT an entry: where these
   * land is the CONTAINER's call — spliced into the content of the
   * `<message>` that contains them, or, at entry level, wrapped in an
   * anonymous `role: "grounding"` message at this tree position. WHICH
   * DIALECT they read in is the formatter pass's call.
   */
  | {
      readonly kind: "section-content";
      readonly id: string;
      readonly blocks: readonly SemanticContentBlock[];
      /**
       * Author's override of the anonymous box's default `grounding` role.
       * Meaningful ONLY at entry level — inside a message the container has
       * already decided the role, and the collector raises a diagnostic
       * rather than ignoring it.
       */
      readonly role?: MessageRole;
      readonly renderedWith?: FormatterRef;
      readonly metadata?: Record<string, unknown>;
    };

type OtherFragment =
  /** A placement of the framework content source `key` (the `<project>` intrinsic). */
  | {
      readonly kind: "placement";
      readonly key: string;
      readonly contents: readonly EntryFragment[];
    }
  | { readonly kind: "tool-declaration"; readonly tool: ToolDeclaration }
  /**
   * A PROVIDER-EXECUTED tool request (Pass D). Unlike `tool-declaration`
   * (a dispatchable tool surfaced in `declarations.tools`), this bypasses
   * the tool executor entirely — the collector folds it straight onto
   * `RenderedTree.declarations.providerTools`, which the loop threads to
   * the executor's `project` phase. Emitted by the `<provider-tool>`
   * contributor.
   */
  | { readonly kind: "provider-tool-declaration"; readonly providerTool: ProviderToolDeclaration }
  | {
      readonly kind: "model-declaration";
      readonly model: ModelDeclaration;
      readonly path: readonly string[];
    }
  | { readonly kind: "resource-declaration"; readonly resource: ResourceDeclaration }
  | { readonly kind: "output-declaration"; readonly output: OutputDeclaration }
  | { readonly kind: "mcp-declaration"; readonly mcp: MCPDeclaration }
  | { readonly kind: "free-root-content"; readonly blocks: readonly ContentBlock[] }
  | { readonly kind: "spec-config"; readonly partial: Partial<SpecConfig> }
  | { readonly kind: "provider-options"; readonly partial: ProviderOptions }
  | { readonly kind: "diagnostic"; readonly diagnostic: FormatDiagnostic }
  | { readonly kind: "metadata"; readonly key: string; readonly value: unknown }
  | { readonly kind: "content-block"; readonly block: ContentBlock }
  /**
   * Semantic node produced by JSX semantic-HTML contributors (`<strong>`,
   * `<h1>`, `<ul>`, etc.). The grouping pass in `foldContentBlocks`
   * coalesces contiguous semantic-node + text contributions into a
   * single `TextBlock` (with `semanticNode` sidecar). Native ContentBlock
   * fragments (Image, Code, etc.) break the run.
   *
   * @see docs/proposals/v2/blueprint/22-state-formatters-reconciler-shape.md §D5
   */
  | { readonly kind: "semantic-node"; readonly node: SemanticNode };

/**
 * Convenience: produce an empty fragment array. Useful for contributors
 * that no-op on certain props.
 */
export const NO_FRAGMENTS: readonly IRFragment[] = Object.freeze([]);
