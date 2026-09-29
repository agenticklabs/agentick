import type { AgentNodes } from "@agentick/spec";

import type { MessageProps } from "../collect/contributors/message.js";
import type { SectionProps } from "../collect/contributors/section.js";
import type { ProjectProps } from "../collect/contributors/project.js";
import type { ToolProps } from "../collect/contributors/tool.js";
import type { ProviderToolProps } from "../collect/contributors/provider-tool.js";
import type { ModelProps } from "../collect/contributors/model.js";
import type { ResourceProps } from "../collect/contributors/resource.js";
import type { OutputProps } from "../collect/contributors/output.js";
import type { MCPProps } from "../collect/contributors/mcp.js";
import type {
  AudioProps,
  DocumentProps,
  ImageProps,
  VideoProps,
} from "../collect/contributors/media.js";
import type {
  CodeProps,
  CsvProps,
  HtmlProps,
  JsonProps,
  ReasoningProps,
  TextBlockProps,
  XmlBlockProps,
} from "../collect/contributors/textual-blocks.js";
import type {
  StateChangeProps,
  SystemEventProps,
  UserActionProps,
} from "../collect/contributors/event-blocks.js";
import type { CustomProps } from "../collect/contributors/custom-block.js";
import type { ContentProps } from "../collect/contributors/content-passthrough.js";
import type { ToolResultProps } from "../collect/contributors/tool-result.js";

type Parent<P> = P & { readonly children?: AgentNodes };

/** `text` folds from children when the block has any. */
export type TextBearing<P extends { readonly text?: string }> = Parent<
  Omit<P, "text"> & { readonly text?: string }
>;

type SemanticHtmlTag =
  | "strong"
  | "b"
  | "em"
  | "i"
  | "mark"
  | "u"
  | "s"
  | "del"
  | "sub"
  | "sup"
  | "small"
  | "kbd"
  | "var"
  | "q"
  | "cite"
  | "a"
  | "h1"
  | "h2"
  | "h3"
  | "h4"
  | "h5"
  | "h6"
  | "p"
  | "blockquote"
  | "pre"
  | "br"
  | "hr"
  | "ul"
  | "ol"
  | "li"
  | "table"
  | "thead"
  | "tbody"
  | "tr"
  | "td"
  | "th"
  | "img"
  | "div"
  | "span"
  | "article"
  | "aside"
  | "main"
  | "header"
  | "footer"
  | "nav"
  | "figure"
  | "figcaption"
  | "address";

type Attributes = Parent<{ readonly [attr: string]: unknown }>;

/** The built-in contributor intrinsics, each typed by its contributor's props. */
export type AgentIntrinsicElements = {
  readonly message: Parent<MessageProps>;
  readonly section: Parent<SectionProps>;
  readonly project: Parent<ProjectProps>;
  readonly tool: Parent<ToolProps>;
  readonly "provider-tool": ProviderToolProps;
  readonly model: ModelProps;
  readonly resource: Parent<ResourceProps>;
  readonly output: OutputProps;
  readonly mcp: MCPProps;
  readonly image: ImageProps;
  readonly document: DocumentProps;
  readonly audio: AudioProps;
  readonly video: VideoProps;
  readonly text: TextBearing<TextBlockProps>;
  readonly code: TextBearing<CodeProps>;
  readonly json: TextBearing<JsonProps>;
  readonly "xml-block": TextBearing<XmlBlockProps>;
  readonly csv: TextBearing<CsvProps>;
  readonly html: TextBearing<HtmlProps>;
  readonly reasoning: TextBearing<ReasoningProps>;
  readonly user_action: TextBearing<UserActionProps>;
  readonly system_event: TextBearing<SystemEventProps>;
  readonly state_change: TextBearing<StateChangeProps>;
  readonly custom: Parent<CustomProps>;
  readonly content: ContentProps;
  readonly formatted: Parent<{}>;
  readonly tool_result: Parent<ToolResultProps>;
} & { readonly [tag in SemanticHtmlTag]: Attributes } & {
  /** An application tag: any lowercase name with a hyphen lowers to a `<custom>` block. */
  readonly [tag: `${string}-${string}`]: Attributes;
};
