import { knobs, messages, section, system, timeline, tool, type AgentFn } from "agentick";

import { knobDescription, searchFlights, style } from "./shared.js";

export const functionAgent: AgentFn = (ctx) => {
  const verbose = ctx.knob("verbose", false, { description: knobDescription });
  return [
    system("You are a travel assistant."),
    section(
      {
        id: "style",
        title: "Style",
      },
      style(verbose),
    ),
    tool(searchFlights),
    timeline({
      render: ({ entries }) => [
        section(
          {
            id: "turns",
            title: "Conversation",
          },
          `${entries.length} entries`,
        ),
        messages(entries),
      ],
    }),
    knobs(),
  ];
};
