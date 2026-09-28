export { FormatScope, Markdown, XML, PlainText } from "./format-scope.js";
export { Formatted } from "./formatted.js";
export type { FormattedProps } from "./formatted.js";
export type { FormatScopeProps, NamedFormatScopeProps } from "./format-scope.js";

export { Message } from "./message.js";
export type { MessageProps } from "./message.js";

export { Section } from "./section.js";
export type { SectionProps } from "./section.js";

export { Project } from "./project.js";
export type { ProjectProps } from "./project.js";

// ADR 95 — surfacing components. `<MCP>` / `<Resource>` REGISTER; these
// SURFACE, at a tree position you chose. Rendering one suppresses the
// corresponding lazy default projection, which is what stops framework
// grounding landing after the conversation.
export { Resources, McpServers, McpServerLine } from "./surfacing.js";
export type { ResourcesProps, McpServersProps, McpServerLineProps } from "./surfacing.js";

export { Model } from "./model.js";
export type { GenerationSettings, ModelProps } from "./model.js";
export { ProviderTool } from "./provider-tool.js";
export type { ProviderToolProps } from "./provider-tool.js";
export { Output } from "./output.js";
export type { OutputProps } from "./output.js";

// Semantic role + block wrappers — short aliases over the intrinsics.
export { System, User, Assistant, Event, Grounding, Paragraph, H1, H2, H3 } from "./semantic.js";
export type { GroundingProps } from "./semantic.js";
export { SystemEvent, UserAction, StateChange } from "./event.js";
export type { SystemEventProps, UserActionProps, StateChangeProps } from "./event.js";
export { Text, Code, Image, Audio, Video, ToolResult } from "./content-blocks.js";

// Tree-side guard example — a component that gates the model's tool calls
// behind a confirmation flow (ADR 89 §4).
export { ToolGate } from "./tool-gate.js";
export type { ToolGateProps } from "./tool-gate.js";

// Note: <Knobs>, <Timeline>, and token-budget moved to per-harness
// /react subpaths per ADR 27. Adopters import:
//   <Knobs> + useKnobsContext       from "@agentick/knobs/react"
//   <Timeline> + compactEntries     from "@agentick/timeline/react"
//   <Compaction strategy={...}>     from "@agentick/timeline/react"
