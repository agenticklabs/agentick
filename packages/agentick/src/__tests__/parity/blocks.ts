import {
  blocks,
  message,
  messages,
  section,
  system,
  tag,
  timeline,
  user,
  type AgentFn,
} from "agentick";

export const photo = blocks.source.url("https://example.com/photo.png");
export const spec = blocks.source.url("https://example.com/spec.pdf");
export const call = blocks.source.url("https://example.com/call.mp3");
export const clip = blocks.source.url("https://example.com/clip.mp4");
export const order = {
  id: "A-113",
  total: 42,
};
export const snippet = "const total = 42;";

export const blocksAgent: AgentFn = () => [
  system(
    "Answer from the reference.",
    section(
      { id: "reference", title: "Reference" },
      blocks.text("The order:"),
      blocks.json(order),
      blocks.code(snippet, "typescript"),
      blocks.document(spec, { title: "Spec" }),
    ),
  ),
  timeline({
    render: ({ entries }) => [messages(entries), user("Listen to this.", blocks.audio(call))],
  }),
  user("What's in this photo?", blocks.image(photo), blocks.video(clip)),
];

export const customTagAgent: AgentFn = () => [
  system(
    "Rules.",
    tag(
      "relevant-context",
      {
        source: "rag",
        rank: 2,
      },
      "Note.",
    ),
  ),
  timeline(),
];

export const nestedBlockAgent: AgentFn = () => [
  system("Rules.", tag("relevant-context", { source: "rag" }, "Note.", blocks.image(photo))),
  timeline(),
];

export const messageAgent: AgentFn = () => [
  timeline(),
  message({ role: "user", id: "note" }, "Also: ", blocks.text("there")),
];
