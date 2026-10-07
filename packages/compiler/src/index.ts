// Load the compile verbs' `CommandRegistry` rows (ADR 80/83) for every consumer
// of this package. See `./augment.ts` on why they are not in an implementation.
import "./augment.js";

/**
 * `@agentick/compiler` — compiler-agnostic base.
 *
 * Owns:
 *   - Layer A: generic host tree shapes (HostInstance, HostScope,
 *     CompilerContainer) — the contract concrete compilers
 *     (React, Angular, …) build against.
 *   - Layer B: the contributor protocol + collect walker + built-in
 *     contributors that turn a host tree into the spec's RenderedTree IR.
 *   - Bridges: reference `InMemoryDataBridge` + protocol mocks
 *     (`fakeBridges`, `fakeTimelineHarness`, etc.) for tests.
 *   - `LifecycleDispatch` — the compiler's half of the lifecycle
 *     projection: per-mount handler dispatch + the
 *     tick-start/execution-start catch-up cache used by `useOnX` hooks
 *     in any compiler. The events come from the session's
 *     command-hook forwarders.
 *   - `defineCompiler` — callback-style `CompilerProtocol` factory.
 *
 * What does NOT live here:
 *   - React-specific binding (`react-reconciler`'s HostConfig, JSX
 *     runtime, hooks, components). Those live in
 *     `@agentick/compiler-react`.
 */

// Layer A — host tree shapes
export type {
  HostInstance,
  ElementInstance,
  TextInstance,
  HostType,
  Props,
} from "./host/host-instance.js";
export {
  createElementInstance,
  createTextInstance,
  isElementInstance,
  isTextInstance,
} from "./host/host-instance.js";

export type { HostScope, FormatterScope, FormatterBinding } from "./host/host-context.js";
export {
  createHostScope,
  withFormatter,
  withPath,
  resolveFormatter,
  rootScope,
} from "./host/host-context.js";

export type { CompilerContainer, CreateContainerInput } from "./host/container.js";
export { createContainer } from "./host/container.js";

// Layer B — Contributor protocol + collect walker
export type { CollectContext, Contributor } from "./collect/contributor.js";
export type { IRFragment } from "./collect/fragments.js";
export { NO_FRAGMENTS } from "./collect/fragments.js";
export { ContributorRegistry } from "./collect/registry.js";
export { collect } from "./collect/collect.js";
export type { CollectInput, CollectResult } from "./collect/collect.js";
export { createBuiltInRegistry } from "./collect/contributors/built-ins.js";
// Contributor conformance helper (contributors + producing packages derive
// from spec; this is the compile-time drift gate — see README §Contributor
// ownership).
export type {
  Exhausted,
  UnhandledSpecKeys,
  BaseBlockKey,
} from "./collect/contributors/spec-conformance.js";
export { sectionContributor } from "./collect/contributors/section.js";
export type { SectionProps } from "./collect/contributors/section.js";
export { messageContributor } from "./collect/contributors/message.js";
export type { MessageProps } from "./collect/contributors/message.js";
export { projectContributor } from "./collect/contributors/project.js";
export type { ProjectProps } from "./collect/contributors/project.js";
export { toolContributor } from "./collect/contributors/tool.js";
export type { ToolProps } from "./collect/contributors/tool.js";
export { providerToolContributor } from "./collect/contributors/provider-tool.js";
export type { ProviderToolProps } from "./collect/contributors/provider-tool.js";
export { resourceContributor } from "./collect/contributors/resource.js";
export type { ResourceProps } from "./collect/contributors/resource.js";
export { outputContributor } from "./collect/contributors/output.js";
export type { OutputProps } from "./collect/contributors/output.js";
export { mcpContributor } from "./collect/contributors/mcp.js";
export type { MCPProps } from "./collect/contributors/mcp.js";
export { modelContributor } from "./collect/contributors/model.js";
export type { GenerationSettings, ModelProps } from "./collect/contributors/model.js";
export {
  imageContributor,
  documentContributor,
  audioContributor,
  videoContributor,
} from "./collect/contributors/media.js";
export type {
  ImageProps,
  DocumentProps,
  AudioProps,
  VideoProps,
} from "./collect/contributors/media.js";
export {
  textBlockContributor,
  codeContributor,
  jsonContributor,
  xmlBlockContributor,
  csvContributor,
  htmlContributor,
  reasoningContributor,
} from "./collect/contributors/textual-blocks.js";
export type {
  TextBlockProps,
  CodeProps,
  JsonProps,
  XmlBlockProps,
  CsvProps,
  HtmlProps,
  ReasoningProps,
} from "./collect/contributors/textual-blocks.js";
export { toolResultContributor } from "./collect/contributors/tool-result.js";
export type { ToolResultProps } from "./collect/contributors/tool-result.js";
export {
  userActionContributor,
  systemEventContributor,
  stateChangeContributor,
} from "./collect/contributors/event-blocks.js";
export type {
  UserActionProps,
  SystemEventProps,
  StateChangeProps,
} from "./collect/contributors/event-blocks.js";
export { customBlockContributor } from "./collect/contributors/custom-block.js";
export type { CustomProps } from "./collect/contributors/custom-block.js";
export { contentPassthroughContributor } from "./collect/contributors/content-passthrough.js";
export type { ContentProps } from "./collect/contributors/content-passthrough.js";
// The standard semantic-HTML element set. A GROUP factory (one contributor per
// tag would be dozens of exports), hence the plural — `createBuiltInRegistry`
// registers it like every other built-in.
export { semanticHtmlContributors } from "./collect/contributors/semantic-html.js";

// Bridges — reference (production) impl
export { InMemoryDataBridge } from "./bridges/in-memory-data-bridge.js";
export type { InMemoryDataBridgeOptions } from "./bridges/in-memory-data-bridge.js";
export { InMemoryModelBridge } from "./bridges/in-memory-model-bridge.js";

// Test doubles — re-exported from the package root for ergonomics.
// Adopters writing new tests should prefer the `@agentick/compiler/testing`
// subpath import directly per the test-doubles convention.
export {
  fakeBridges,
  stubLoopBridge,
  stubSessionBridge,
  fakeTimelineHarness,
  fakeKnobsHarness,
  mockStateHarness,
} from "./testing/fake-bridges.js";
export type { FakeBridgesOptions } from "./testing/fake-bridges.js";

// Lifecycle dispatch — the per-mount projection half behind useOn* hooks and on* declarations
export { LifecycleDispatch } from "./lifecycle-dispatch.js";
export type {
  LifecycleEventOf,
  LifecycleHandler,
  LifecycleHandlerKind,
} from "./lifecycle-dispatch.js";
export { CommandInterceptorRegistry } from "./command-interceptor-registry.js";
export {
  interceptorCommandTag,
  type GuardDecision,
  type GuardFn,
  type InterceptorInput,
  type InterceptorOutput,
  type TransformFn,
  type TreeInterceptorFn,
  type TreeInterceptorKind,
} from "./tree-interceptors.js";
export {
  commandInterceptor,
  DeclarationTable,
  declarationOf,
  defineObserver,
  guardToolDispatch,
  onError,
  onExecutionEnd,
  onExecutionStart,
  onLifecycleCustom,
  onModelGenerateEnd,
  onModelGenerateStart,
  onTickEnd,
  onTickStart,
  onToolEnd,
  onToolStart,
  transformModelInput,
  transformToolDispatch,
  type Declaration,
  type DeclarationNode,
  type DeclarationTargets,
  type TreeObserver,
} from "./declarations.js";

// Callback-style factory
export { defineCompiler, type DefineCompilerInput } from "./define-compiler.js";

// The shared compile pipeline every compiler extends
export {
  BaseCompilerHarness,
  type BaseCompilerHarnessOptions,
  type CompilerMount,
  type HostRender,
} from "./harness/base-compiler-harness.js";
export {
  applyFormatters,
  mimeForFormatter,
  resolveFormatterFromMap,
  unresolvedFormatterDiagnostic,
  type ApplyFormattersInput,
} from "./harness/format-pass.js";
export { assembleAgentContext } from "./agent-context.js";
export { materialize, PositionTable, type Materialized } from "./materialize.js";
export { unplacedContent } from "./placement.js";
export { createRenderPass, type RecordingRenderPass } from "./render-pass.js";

// The function compiler and its node builders
export {
  functionCompiler,
  FunctionCompilerHarness,
  type FunctionCompilerOptions,
} from "./function/function-compiler.js";
export { component, type AgentComponent, type ComponentFactory } from "./component.js";
export {
  assistant,
  grounding,
  message,
  messages,
  model,
  section,
  system,
  tag,
  user,
  type ApplicationTagName,
  type ModelOptions,
} from "./nodes.js";
export {
  Assistant,
  Audio,
  Code,
  CommandInterceptor,
  componentFrom,
  GuardToolDispatch,
  Grounding,
  Image,
  Message,
  Model,
  OnError,
  OnExecutionEnd,
  OnExecutionStart,
  OnLifecycleCustom,
  OnModelGenerateEnd,
  OnModelGenerateStart,
  OnTickEnd,
  OnTickStart,
  OnToolEnd,
  OnToolStart,
  Section,
  System,
  Text,
  ToolResult,
  TransformModelInput,
  TransformToolDispatch,
  User,
  Video,
} from "./components.js";
