/**
 * The agent intrinsics (`<message>`, `<tool>`, `<json>`, …) for React-compiler
 * agent files. Exported, never declared globally: only files whose JSX import
 * source is `@agentick/compiler-react` (`agentick/react`) see them, so DOM
 * components in the same program don't (L17).
 *
 * Per-prop shapes mirror each contributor's props in
 * `packages/compiler/src/collect/contributors/`.
 *
 * @see docs/site/specs/jsx-runtime.md §5
 */

import type {
  ContentBlock,
  MCPTransport,
  MediaSource,
  ProviderOptions,
  ProviderToolOptions,
  ResponseFormat,
  SessionMessageRole,
  ToolAnnotations,
  ToolChoice,
  ToolExposure,
} from "@agentick/spec";

type ReactChildren = import("react").ReactNode;
type ReactKey = import("react").Key | null;

export interface AgentIntrinsicElements {
  // ────────── Top-level structural intrinsics ──────────

  /**
   * Conversation message. Compiles to a `MessageEntry` on
   * `RenderedTree.context.entries`. Adopters typically use the
   * uppercase `<Message>` wrapper from `@agentick/compiler-react`.
   */
  message: {
    readonly id?: string;
    readonly role: SessionMessageRole;
    /** Pre-built content blocks — used when this element has no children. */
    readonly content?: readonly ContentBlock[];
    readonly cache?: Record<string, unknown>;
    readonly providerMetadata?: Record<string, unknown>;
    readonly metadata?: Record<string, unknown>;
    readonly children?: ReactChildren;
    readonly key?: ReactKey;
  };

  // NOTE: `<section>` is omitted — collides with HTML's `<section>`.
  // Adopters use `<Section>` (the uppercase wrapper).

  /** Places the framework content source `projectionKey` here. Adopters use `<Project>`. */
  project: {
    readonly projectionKey: string;
    readonly children?: ReactChildren;
    readonly key?: ReactKey;
  };

  /**
   * Tool declaration. Compiles to a `ToolDeclaration` on
   * `RenderedTree.declarations.tools`.
   */
  tool: {
    readonly id?: string;
    readonly name: string;
    readonly description?: string;
    /** ONE sentence: what the tool does — `ToolDeclaration.summary`. */
    readonly summary?: string;
    /** Capability-tree path — `ToolDeclaration.group`. */
    readonly group?: readonly string[];
    readonly inputSchema?: Record<string, unknown>;
    readonly outputSchema?: Record<string, unknown>;
    readonly exposure?: readonly ToolExposure[];
    /** Alternate dispatch names — `ToolDeclaration.aliases`. */
    readonly aliases?: readonly string[];
    readonly handlerRef?: string;
    readonly annotations?: ToolAnnotations;
    readonly providerOptions?: ProviderToolOptions;
    readonly metadata?: Record<string, unknown>;
    readonly children?: ReactChildren;
    readonly key?: ReactKey;
  };

  /**
   * Provider-EXECUTED tool (Pass D) — OpenAI `web_search`, Anthropic
   * `server_tool_use`, Google grounding. Compiles to
   * `RenderedTree.declarations.providerTools`; bypasses the tool
   * executor entirely. Adopters use the `<ProviderTool>` wrapper.
   */
  "provider-tool": {
    /** Routing key — which adapter owns this tool (`"openai"`, …). */
    readonly provider: string;
    /** Provider-native tool type, verbatim (`"web_search_preview"`, …). */
    readonly type: string;
    /** Stable id + model-facing name; defaults to `type`. */
    readonly name?: string;
    /** Provider-native config, passed through verbatim. */
    readonly config?: Record<string, unknown>;
    readonly key?: ReactKey;
  };

  /**
   * The host element `<Model>` renders: the step's model (`modelRef`, a
   * ref on the mount's model bridge) and its generation settings.
   */
  model: {
    readonly modelRef?: string;
    readonly responseFormat?: ResponseFormat;
    readonly toolChoice?: ToolChoice;
    readonly temperature?: number;
    readonly maxOutputTokens?: number;
    readonly topP?: number;
    readonly frequencyPenalty?: number;
    readonly presencePenalty?: number;
    readonly stopSequences?: readonly string[];
    readonly providerOptions?: ProviderOptions;
    readonly metadata?: Record<string, unknown>;
    readonly key?: ReactKey;
  };

  /**
   * Resource declaration. Compiles to
   * `RenderedTree.declarations.resources`.
   */
  resource: {
    readonly id?: string;
    readonly uri?: string;
    readonly name?: string;
    readonly description?: string;
    readonly mimeType?: string;
    readonly handlerRef?: string;
    readonly metadata?: Record<string, unknown>;
    readonly children?: ReactChildren;
    readonly key?: ReactKey;
  };

  // NOTE: `<output>` is also omitted — it collides with HTML's
  // form-`<output>` element. `<text>` is omitted — collides with
  // SVG's `<text>` element. Tests for these contributors use
  // React.createElement directly, and adopters use the uppercase
  // wrappers (`<Output>`, `<Text>`).

  /**
   * MCP server declaration. Compiles to
   * `RenderedTree.declarations.mcp`.
   */
  mcp: {
    readonly id?: string;
    readonly serverName: string;
    /** Spec `MCPTransport` — `stdio` | `http` | `sse` | `streamable-http`. */
    readonly transport: MCPTransport;
    readonly config?: Record<string, unknown>;
    readonly exposes?: readonly ("tools" | "resources" | "prompts")[];
    readonly metadata?: Record<string, unknown>;
    readonly key?: ReactKey;
  };

  // ────────── Content block primitives ──────────

  /** Reasoning content block (thinking / chain-of-thought). */
  reasoning: {
    readonly id?: string;
    readonly text?: string;
    readonly isRedacted?: boolean;
    readonly children?: ReactChildren;
    readonly key?: ReactKey;
  };

  // NOTE: `<code>`, `<image>`, `<audio>`, `<video>`, `<section>`,
  // `<html>` are intentionally omitted. They collide with React's
  // pre-typed HTML/SVG intrinsics whose shape we cannot override via
  // declaration merging (TypeScript keeps the original definition
  // for already-defined keys). Adopters use the uppercase wrappers
  // (`<Code>`, `<Image>`, `<Audio>`, `<Section>`) — recommended path
  // — or `React.createElement("code", { language: "ts" }, ...)` with
  // a documented cast where the test needs the lowercase form.
  //
  // Renaming the contributors to non-HTML names (e.g. `agentick-code`,
  // `code-block`) would let us declare them here cleanly — flagged as
  // a separate design discussion.

  /** JSON data block. `data` takes JSON-shaped values; children fold
   *  into a stringified `text` fallback. */
  json: {
    readonly id?: string;
    readonly data?: unknown;
    readonly text?: string;
    readonly metadata?: Record<string, unknown>;
    readonly children?: ReactChildren;
    readonly key?: ReactKey;
  };

  /** XML data block — distinct from formatter-scope `<XML>`. Text folds
   *  from children when the `text` prop is absent. */
  "xml-block": {
    readonly id?: string;
    readonly text?: string;
    readonly children?: ReactChildren;
    readonly key?: ReactKey;
  };

  /** CSV data block. Text folds from children when `text` is absent. */
  csv: {
    readonly id?: string;
    readonly text?: string;
    readonly headers?: readonly string[];
    readonly children?: ReactChildren;
    readonly key?: ReactKey;
  };

  /** Custom content block — application-defined inline tag. */
  custom: {
    readonly id?: string;
    readonly tag: string;
    readonly content?: string;
    readonly attrs?: Record<string, string>;
    readonly selfClosing?: boolean;
    readonly children?: ReactChildren;
    readonly key?: ReactKey;
  };

  /** A tool result authored in JSX — children fold into `content`. */
  tool_result: {
    readonly id?: string;
    readonly toolUseId: string;
    readonly name: string;
    readonly isError?: boolean;
    readonly content?: readonly ContentBlock[];
    readonly metadata?: Record<string, unknown>;
    readonly children?: ReactChildren;
    readonly key?: ReactKey;
  };

  /** Rendered subtree — children reach the model as one formatted string. */
  formatted: {
    readonly children?: ReactChildren;
    readonly key?: ReactKey;
  };

  /**
   * Content passthrough — folds pre-built blocks into the parent's
   * content with no wrapping entry. Takes `blocks`, not children:
   * `<content>` re-emits spec-shape blocks verbatim.
   */
  content: {
    readonly blocks?: readonly ContentBlock[];
    readonly key?: ReactKey;
  };

  // ────────── Media blocks (only `document` declared) ──────────
  //
  // `<image>`, `<audio>`, `<video>` collide with React's HTML/SVG
  // intrinsics and can't be safely augmented (see omitted-elements
  // comment above). Adopters use `<Image>`, `<Audio>`, `<Video>`
  // wrappers from `@agentick/compiler-react`. Only `document`
  // (no HTML conflict) is declared here.

  /** Document attachment. */
  document: {
    readonly id?: string;
    readonly source: MediaSource;
    readonly title?: string;
    readonly mimeType?: string;
    readonly metadata?: Record<string, unknown>;
    readonly key?: ReactKey;
  };

  // ────────── Event blocks (snake_case per contributor names) ──────────

  user_action: {
    readonly id?: string;
    readonly action: string;
    readonly actor?: string;
    readonly target?: string;
    readonly details?: Record<string, unknown>;
    readonly text?: string;
    readonly metadata?: Record<string, unknown>;
    readonly children?: ReactChildren;
    readonly key?: ReactKey;
  };

  system_event: {
    readonly id?: string;
    readonly event: string;
    readonly source?: string;
    readonly data?: Record<string, unknown>;
    readonly text?: string;
    readonly metadata?: Record<string, unknown>;
    readonly children?: ReactChildren;
    readonly key?: ReactKey;
  };

  state_change: {
    readonly id?: string;
    readonly entity: string;
    readonly field?: string;
    readonly from: unknown;
    readonly to: unknown;
    readonly trigger?: string;
    readonly text?: string;
    readonly metadata?: Record<string, unknown>;
    readonly children?: ReactChildren;
    readonly key?: ReactKey;
  };

  // ────────── Application-defined tags (custom elements rule) ──────────

  /**
   * Any lowercase tag containing a hyphen is an application-defined
   * semantic tag — the web platform's custom-elements rule, imported:
   * hyphenated names can never collide with framework intrinsics, so
   * `<relevant-context source="rag">…</relevant-context>` typechecks
   * without ceremony and lowers to a `<custom tag="relevant-context">`
   * content block (attrs = the primitive props, stringified; object and
   * function props are ignored). Single-word tags stay reserved: a typo
   * like `<mesage>` is still a compile error.
   */
  readonly [customTag: `${string}-${string}`]: {
    readonly [attr: string]: unknown;
  };
}
