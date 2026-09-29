/**
 * Type guards for `@agentick/spec` data shapes.
 *
 * Zero runtime cost beyond a property check. Used to narrow union
 * types at the consumer level (`isTextBlock(block)` narrows
 * `ContentBlock` to `TextBlock`, etc.).
 *
 * Strict runtime validation (with issue collection, error paths) lives
 * separately in `@agentick/spec-validator` (opt-in, ajv-backed) — out
 * of scope for these guards.
 */

import type {
  AudioBlock,
  BlockType,
  CodeBlock,
  CodeExecutionResultBlock,
  ContentBlock,
  CsvBlock,
  CustomContentBlock,
  DataBlock,
  DocumentBlock,
  EventBlock,
  EventEnvelope,
  EventPhase,
  ExecutableCodeBlock,
  ExecutionResult,
  ExecutorError,
  ExecutorTerminal,
  FormatterRef,
  GeneratedFileBlock,
  GeneratedImageBlock,
  HtmlBlock,
  ImageBlock,
  JsonBlock,
  LifecycleError,
  LifecycleEvent,
  LifecycleExecutionEnd,
  LifecycleExecutionStart,
  LifecycleProjectionTarget,
  TreeInterceptionSource,
  LifecycleTickEnd,
  LifecycleTickStart,
  MCPDeclaration,
  MediaBlock,
  OutputDeclaration,
  ProtocolEvent,
  ReasoningBlock,
  RenderedTree,
  ResourceBlock,
  ResourceDeclaration,
  SectionNode,
  SemanticContentBlock,
  SemanticNode,
  SessionStatus,
  SpecFeatureName,
  StateChangeBlock,
  SystemEventBlock,
  TaskRefBlock,
  TaskStatus,
  TerminalEvent,
  TextBlock,
  ToolBlock,
  ToolDeclaration,
  ToolResultBlock,
  ToolUseBlock,
  UserActionBlock,
  VideoBlock,
  XmlBlock,
} from "../index.js";

// ============================================================================
// ContentBlock — narrow on the `type` discriminator
// ============================================================================

const BLOCK_TYPES: Readonly<Record<BlockType, true>> = {
  text: true,
  reasoning: true,
  image: true,
  document: true,
  audio: true,
  video: true,
  tool_use: true,
  tool_result: true,
  task_ref: true,
  resource: true,
  json: true,
  xml: true,
  csv: true,
  html: true,
  code: true,
  generated_image: true,
  generated_file: true,
  executable_code: true,
  code_execution_result: true,
  user_action: true,
  system_event: true,
  state_change: true,
  custom: true,
};

export function isContentBlock(value: unknown): value is ContentBlock {
  if (typeof value !== "object" || value === null) return false;
  const type = (value as { readonly type?: unknown }).type;
  return typeof type === "string" && Object.hasOwn(BLOCK_TYPES, type);
}

export function isTextBlock(b: ContentBlock): b is TextBlock {
  return b.type === "text";
}
export function isReasoningBlock(b: ContentBlock): b is ReasoningBlock {
  return b.type === "reasoning";
}
export function isImageBlock(b: ContentBlock): b is ImageBlock {
  return b.type === "image";
}
export function isDocumentBlock(b: ContentBlock): b is DocumentBlock {
  return b.type === "document";
}
export function isAudioBlock(b: ContentBlock): b is AudioBlock {
  return b.type === "audio";
}
export function isVideoBlock(b: ContentBlock): b is VideoBlock {
  return b.type === "video";
}
export function isToolUseBlock(b: ContentBlock): b is ToolUseBlock {
  return b.type === "tool_use";
}
export function isToolResultBlock(b: ContentBlock): b is ToolResultBlock {
  return b.type === "tool_result";
}
export function isTaskRefBlock(b: ContentBlock): b is TaskRefBlock {
  return b.type === "task_ref";
}
export function isResourceBlock(b: ContentBlock): b is ResourceBlock {
  return b.type === "resource";
}
export function isJsonBlock(b: ContentBlock): b is JsonBlock {
  return b.type === "json";
}
export function isXmlBlock(b: ContentBlock): b is XmlBlock {
  return b.type === "xml";
}
export function isCsvBlock(b: ContentBlock): b is CsvBlock {
  return b.type === "csv";
}
export function isHtmlBlock(b: ContentBlock): b is HtmlBlock {
  return b.type === "html";
}
export function isCodeBlock(b: ContentBlock): b is CodeBlock {
  return b.type === "code";
}
export function isGeneratedImageBlock(b: ContentBlock): b is GeneratedImageBlock {
  return b.type === "generated_image";
}
export function isGeneratedFileBlock(b: ContentBlock): b is GeneratedFileBlock {
  return b.type === "generated_file";
}
export function isExecutableCodeBlock(b: ContentBlock): b is ExecutableCodeBlock {
  return b.type === "executable_code";
}
export function isCodeExecutionResultBlock(b: ContentBlock): b is CodeExecutionResultBlock {
  return b.type === "code_execution_result";
}
export function isUserActionBlock(b: ContentBlock): b is UserActionBlock {
  return b.type === "user_action";
}
export function isSystemEventBlock(b: ContentBlock): b is SystemEventBlock {
  return b.type === "system_event";
}
export function isStateChangeBlock(b: ContentBlock): b is StateChangeBlock {
  return b.type === "state_change";
}
export function isCustomBlock(b: ContentBlock): b is CustomContentBlock {
  return b.type === "custom";
}

// Block-category guards
export function isMediaBlock(b: ContentBlock): b is MediaBlock {
  return b.type === "image" || b.type === "document" || b.type === "audio" || b.type === "video";
}
export function isToolBlock(b: ContentBlock): b is ToolBlock {
  return b.type === "tool_use" || b.type === "tool_result";
}
export function isDataBlock(b: ContentBlock): b is DataBlock {
  return (
    b.type === "json" ||
    b.type === "xml" ||
    b.type === "csv" ||
    b.type === "html" ||
    b.type === "code"
  );
}
export function isEventBlock(b: ContentBlock): b is EventBlock {
  return b.type === "user_action" || b.type === "system_event" || b.type === "state_change";
}

// ============================================================================
// EventEnvelope / ProtocolEvent — phase + outcome narrowing
// ============================================================================

export function isPhase<P extends EventPhase>(
  event: ProtocolEvent,
  phase: P,
): event is ProtocolEvent & { readonly phase: P } {
  return event.phase === phase;
}
export function isRequestedEvent(event: ProtocolEvent): event is EventEnvelope {
  return event.phase === "requested";
}
export function isBeforeEvent(event: ProtocolEvent): event is EventEnvelope {
  return event.phase === "before";
}
export function isDeltaEvent(event: ProtocolEvent): event is EventEnvelope {
  return event.phase === "delta";
}
export function isTerminalEvent(event: ProtocolEvent): event is EventEnvelope {
  return event.phase === "terminal";
}

/**
 * Combined phase + outcome guards — narrow to terminal events with a
 * specific outcome (e.g., `isSucceededTerminal(event)` narrows to
 * `{ phase: "terminal"; outcome: "succeeded" }`).
 */
export function isSucceededTerminal(
  event: ProtocolEvent,
): event is EventEnvelope & { readonly phase: "terminal"; readonly outcome: "succeeded" } {
  return event.phase === "terminal" && event.outcome === "succeeded";
}
export function isFailedTerminal(
  event: ProtocolEvent,
): event is EventEnvelope & { readonly phase: "terminal"; readonly outcome: "failed" } {
  return event.phase === "terminal" && event.outcome === "failed";
}

// ============================================================================
// TerminalEvent — narrow on outcome
// ============================================================================

export function isSucceeded<R>(
  t: TerminalEvent<R>,
): t is { readonly outcome: "succeeded"; readonly result: R } {
  return t.outcome === "succeeded";
}
export function isFailed<R, E>(
  t: TerminalEvent<R, E>,
): t is { readonly outcome: "failed"; readonly error: E } {
  return t.outcome === "failed";
}
export function isCanceled<R, E>(
  t: TerminalEvent<R, E>,
): t is { readonly outcome: "canceled"; readonly reason?: string } {
  return t.outcome === "canceled";
}
export function isVetoed<R, E>(
  t: TerminalEvent<R, E>,
): t is { readonly outcome: "vetoed"; readonly reason?: string } {
  return t.outcome === "vetoed";
}
export function isReplaced<R, E>(
  t: TerminalEvent<R, E>,
): t is { readonly outcome: "replaced"; readonly result: R; readonly reason?: string } {
  return t.outcome === "replaced";
}
export function isDeferred<R, E>(
  t: TerminalEvent<R, E>,
): t is { readonly outcome: "deferred"; readonly retryAfter?: number } {
  return t.outcome === "deferred";
}

// ============================================================================
// ExecutorTerminal — narrow on outcome (no "deferred" — defer is a
// pre-execution handler verdict, not a terminal outcome for executors)
// ============================================================================

export function isExecutorSucceeded<R extends ExecutionResult>(
  t: ExecutorTerminal<R>,
): t is { readonly outcome: "succeeded"; readonly result: R } {
  return t.outcome === "succeeded";
}
export function isExecutorFailed<R extends ExecutionResult>(
  t: ExecutorTerminal<R>,
): t is { readonly outcome: "failed"; readonly error: ExecutorError } {
  return t.outcome === "failed";
}

// ============================================================================
// LifecycleEvent — narrow on kind
// ============================================================================

export function isLifecycleTickStart(e: LifecycleEvent): e is LifecycleTickStart {
  return e.kind === "tick-start";
}
export function isLifecycleTickEnd(e: LifecycleEvent): e is LifecycleTickEnd {
  return e.kind === "tick-end";
}
export function isLifecycleExecutionStart(e: LifecycleEvent): e is LifecycleExecutionStart {
  return e.kind === "execution-start";
}
export function isLifecycleExecutionEnd(e: LifecycleEvent): e is LifecycleExecutionEnd {
  return e.kind === "execution-end";
}
export function isLifecycleError(e: LifecycleEvent): e is LifecycleError {
  return e.kind === "error";
}

// ============================================================================
// LifecycleProjectionTarget — feature detection (ADR 89 §4)
// ============================================================================

/**
 * Returns true when `value` (typically a `CompilerProtocol` impl)
 * exposes the OPTIONAL `LifecycleProjectionTarget` capability — the
 * per-mount lifecycle dispatch the session's command-hook forwarders
 * route projected events into. A compiler without it gets no
 * lifecycle projection (its trees have no `useOn*` surface).
 */
export function supportsLifecycleProjection(value: unknown): value is LifecycleProjectionTarget {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { dispatchLifecycle?: unknown }).dispatchLifecycle === "function"
  );
}

// ============================================================================
// TreeInterceptionSource — feature detection (ADR 89 §4)
// ============================================================================

/**
 * Returns true when `value` (typically a `CompilerProtocol` impl) exposes
 * the OPTIONAL {@link TreeInterceptionSource} capability — the pull the
 * session's tree-interceptor forwarder issues to run a mount's in-tree
 * `guard`/`transform` interceptors in the operation's critical path. A
 * compiler without it gets no tree-side interception (its trees have no
 * `useGuardToolDispatch` / `useTransform*` / `useCommandInterceptor`
 * effect).
 */
export function supportsTreeInterception(value: unknown): value is TreeInterceptionSource {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { collectTreeInterceptors?: unknown }).collectTreeInterceptors === "function"
  );
}

// ============================================================================
// RenderedTree — feature detection
// ============================================================================

/**
 * Returns true when `tree.features` includes `feature`. Returns false
 * when `features` is undefined (an absent features list is treated as
 * "no features declared").
 */
export function hasFeature(tree: RenderedTree, feature: SpecFeatureName): boolean {
  return tree.features?.includes(feature) ?? false;
}

// ============================================================================
// Declarations — narrow on top-level kind
// ============================================================================

/**
 * `RuntimeDeclarations` is shaped as `{ tools?, resources?, outputs?,
 * mcp? }`. These guards check that an arbitrary value matches the
 * structural shape of a single declaration — useful when adopters
 * carry declarations through external pipelines without a static type.
 */
export function isToolDeclaration(value: unknown): value is ToolDeclaration {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { name?: unknown }).name === "string" &&
    typeof (value as { handlerRef?: unknown }).handlerRef === "string" &&
    typeof (value as { inputSchema?: unknown }).inputSchema === "object"
  );
}

export function isResourceDeclaration(value: unknown): value is ResourceDeclaration {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { uri?: unknown }).uri === "string"
  );
}

export function isOutputDeclaration(value: unknown): value is OutputDeclaration {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { mode?: unknown }).mode === "string"
  );
}

export function isMCPDeclaration(value: unknown): value is MCPDeclaration {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { transport?: unknown }).transport === "object"
  );
}

// ============================================================================
// Semantic content — detect the sidecar pattern from ADR 22
// ============================================================================

/**
 * True when a `ContentBlock` carries a `semanticNode` sidecar — i.e.,
 * the compiler's collect walker emitted a structured prose tree that
 * the formatter pass will resolve. Compiler-internal: nothing
 * downstream of the formatter pass should observe a `true` here.
 */
export function isSemanticContent(
  block: ContentBlock,
): block is SemanticContentBlock & { readonly semanticNode: SemanticNode } {
  return "semanticNode" in block && (block as { semanticNode?: unknown }).semanticNode != null;
}

/**
 * True when a `ContentBlock` carries a `sectionNode` sidecar — the section
 * STRUCTURE the collect walk emitted for the formatter pass to lower into the
 * in-scope dialect. Same contract as {@link isSemanticContent}: compiler-
 * internal, and nothing downstream of the formatter pass should observe a
 * `true` here.
 */
export function isSectionContent(
  block: ContentBlock,
): block is SemanticContentBlock & { readonly sectionNode: SectionNode } {
  return "sectionNode" in block && (block as { sectionNode?: unknown }).sectionNode != null;
}

/**
 * True for a structurally-valid `FormatterRef`. Used by the compiler's
 * formatter registry when accepting refs from the wire.
 */
export function isFormatterRef(value: unknown): value is FormatterRef {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string"
  );
}

// ============================================================================
// TaskStatus — the terminal partition (ADR 68)
// ============================================================================

/**
 * True for a task status the FSM cannot leave — `completed`, `failed`,
 * `cancelled`, `interrupted`. The complement (`working`, `input_required`) is
 * live work.
 *
 * Lives here rather than in `@agentick/tasks` because the partition is a
 * property of the spec union, and its readers are not all inside the tasks
 * package: the app reads it to find the still-running tasks a session destroy
 * must reap, and the child-process executor reads it to know when a reported
 * transition ends the stream.
 */
export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

// ============================================================================
// SessionStatus — the terminal partition
// ============================================================================

/**
 * True for a session status that ENDS the session — `closed` (hangup),
 * `completed`, `failed`. The complement is a session that still has a life to
 * return to, including `hibernated`: a paged-out session is dormant, not over.
 *
 * The partition the durable record is read through: the store prunes only
 * terminal records, and the app resumes only non-terminal ones. Both readers
 * must agree, or a record the reaper considers alive is one the GC deletes.
 */
export function isTerminalSessionStatus(status: SessionStatus): boolean {
  return status === "closed" || status === "completed" || status === "failed";
}

// ============================================================================
// ContentBlock extraction helpers
// ============================================================================

/**
 * Concatenate the `text` of every `TextBlock` in `blocks`, in order.
 * Non-text blocks (image, code, json, audio, video, …) contribute the
 * empty string. Used by tests and observability to get a flat text
 * preview of mixed-modality content.
 */
export function extractText(blocks: readonly ContentBlock[]): string {
  let out = "";
  for (const b of blocks) {
    if (isTextBlock(b)) out += b.text;
  }
  return out;
}
