import { defineTool } from "agentick";

export const knobDescription = "Explain each step instead of answering in one line";

export const style = (verbose: boolean) => (verbose ? "Explain each step." : "One sentence.");

export const searchFlights = defineTool({
  name: "search_flights",
  description: "Search flights between two airports",
  handler: async () => "No flights.",
});
