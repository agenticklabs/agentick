import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp, createTool, system, timeline, tool } from "agentick";
import { scriptedAdapter } from "agentick/testing";

const BookTrip = createTool({
  name: "book_trip",
  description: "Book a trip",
  inputSchema: z.object({
    city: z.string(),
  }),
  handler: async ({ city }) => `Booked ${city}.`,
});

const hi = [
  {
    role: "user" as const,
    content: "Book Lisbon",
  },
];

describe("scriptedAdapter through a real app loop", () => {
  it("a tool-call step dispatches the tool and the next step answers from its result", async () => {
    const model = scriptedAdapter([
      {
        toolCalls: [
          {
            name: "book_trip",
            input: {
              city: "Lisbon",
            },
          },
        ],
      },
      "Your Lisbon trip is booked.",
    ]);
    const app = await createApp(() => [system("You book trips."), timeline(), tool(BookTrip)], {
      model,
    });
    const session = await app.createSession();
    const result = await (await session.send({ messages: hi })).result;

    expect(result.ticks).toBe(2);
    expect(result.response).toBe("Your Lisbon trip is booked.");
    expect(result.toolResults.map((toolResult) => toolResult.content)).toEqual([
      [
        {
          type: "text",
          text: "Booked Lisbon.",
        },
      ],
    ]);
    expect(JSON.stringify(model.requests()[1]!.messages)).toContain("Booked Lisbon.");
    await app.closeApp();
  });

  it("streams scripted chunks as content deltas", async () => {
    const app = await createApp(() => [system("x"), timeline()], {
      model: scriptedAdapter([{ text: ["Lis", "bon"] }], { stream: true }),
    });
    const session = await app.createSession();
    const handle = await session.send({ messages: hi });
    const deltas: string[] = [];
    for await (const event of handle.events()) {
      if (event.type === "content-delta") deltas.push(event.delta);
    }
    expect(deltas).toEqual(["Lis", "bon"]);
    expect((await handle.result).response).toBe("Lisbon");
    await app.closeApp();
  });

  it("aborting a held-open stream stops the send after the streamed chunks", async () => {
    const app = await createApp(() => [system("x"), timeline()], {
      model: scriptedAdapter([{ text: ["partial"], holdOpen: true }], { stream: true }),
    });
    const session = await app.createSession();
    const handle = await session.send({ messages: hi });
    for await (const event of handle.events()) {
      if (event.type === "content-delta") break;
    }
    await handle.abort("user stop");
    await handle.result.catch(() => undefined);
    expect(handle.status).toBe("aborted");
    await app.closeApp();
  });
});
