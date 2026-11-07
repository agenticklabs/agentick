import React from "react";
import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";

import { component, messages, section, system } from "@agentick/compiler";
import { createTool as createReactTool, Message, Section, System } from "@agentick/compiler-react";
import { knobs } from "@agentick/knobs";
import { Knobs, useKnob } from "@agentick/knobs/react";
import { defaultProject } from "@agentick/model";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import type {
  AgentFn,
  ContentBlock,
  ExecutionTarget,
  MessageTimelineEntry,
  TimelineEntry,
} from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { useSessionState } from "@agentick/state/react";
import { timeline } from "@agentick/timeline";
import { Timeline, useHistory } from "@agentick/timeline/react";
import { createTool, tool, type ToolSpec } from "@agentick/tool";

import { createApp } from "../create-app.js";
import { createApp as createReactApp } from "../react.js";

const target: ExecutionTarget = {
  kind: "language-model",
  provider: "mock",
  modelId: "mock-v1",
  capabilities: {
    supportsTools: true,
    supportsStreaming: true,
  },
};

interface ScriptedRun {
  readonly result: {
    readonly specVersion: "2026-05-08";
    readonly output: ContentBlock[];
    readonly stopReason: "tool_use" | "end";
    readonly toolCalls?: { id: string; name: string; input: Record<string, unknown> }[];
  };
}

const callTool = (name: string, input: Record<string, unknown>): ScriptedRun => ({
  result: {
    specVersion: "2026-05-08",
    output: [blocks.toolUse("tc-1", name, input)],
    stopReason: "tool_use",
    toolCalls: [
      {
        id: "tc-1",
        name,
        input,
      },
    ],
  },
});

const reply = (text: string): ScriptedRun => ({
  result: {
    specVersion: "2026-05-08",
    output: [blocks.text(text)],
    stopReason: "end",
  },
});

async function runBoth(
  root: { readonly fn: AgentFn; readonly react: React.ReactElement },
  scripted: readonly ScriptedRun[],
): Promise<{ readonly fn: unknown[]; readonly react: unknown[] }> {
  const run = async (form: "fn" | "react") => {
    const modelExecutor = new FakeLanguageModelExecutor(
      `render-rule-context-${form}`,
      new MemoryJournal(),
      new LocalEventBus(),
      new LocalInbox(),
      {
        target,
        scripted: [...scripted],
      },
    );
    await modelExecutor.ready;
    const options = {
      modelExecutor,
      target,
    };
    const app =
      form === "fn" ? await createApp(root.fn, options) : await createReactApp(root.react, options);
    const session = await app.createSession();
    for (const text of ["add milk", "thanks"]) {
      const handle = await session.send({
        messages: [
          {
            role: "user",
            content: text,
          },
        ],
      });
      await handle.result;
    }
    await app.closeApp();
    return modelExecutor.seenRuns.map(defaultProject);
  };
  return {
    fn: await run("fn"),
    react: await run("react"),
  };
}

const sent = (request: unknown) => JSON.stringify(request);

describe("timeline() and <Timeline>", () => {
  it("a filter and a render callback send identical requests in both compilers", async () => {
    const notAssistant = (entry: MessageTimelineEntry) => entry.message.role !== "assistant";
    function Agent() {
      return (
        <>
          <System>You are terse.</System>
          <Timeline filter={notAssistant}>
            {({ entries }) => (
              <>
                <Section id="count" title="Conversation">
                  {`${entries.length} user turns`}
                </Section>
                {entries.map((entry) => (
                  <Message key={entry.message.id} {...entry.message} />
                ))}
              </>
            )}
          </Timeline>
        </>
      );
    }
    const requests = await runBoth(
      {
        fn: () => [
          system("You are terse."),
          timeline({
            filter: notAssistant,
            render: ({ entries }) => [
              section(
                {
                  id: "count",
                  title: "Conversation",
                },
                `${entries.length} user turns`,
              ),
              messages(entries),
            ],
          }),
        ],
        react: <Agent />,
      },
      [reply("first"), reply("second")],
    );

    expect(requests.react).toHaveLength(2);
    expect(requests.fn).toEqual(requests.react);
    expect(sent(requests.fn[1])).toContain("2 user turns");
    expect(sent(requests.fn[1])).not.toContain("first");
  });
});

describe("knobs() with ctx.knob and <Knobs /> with useKnob", () => {
  it("a knob the model sets changes the next step, identically in both compilers", async () => {
    const description = "Explain each step instead of answering in one line";
    function Agent() {
      const [verbose] = useKnob("verbose", false, { description });
      expectTypeOf(verbose).toEqualTypeOf<boolean>();
      return (
        <>
          <System>{verbose ? "Explain each step." : "Answer in one sentence."}</System>
          <Knobs />
          <Timeline />
        </>
      );
    }
    const requests = await runBoth(
      {
        fn: (ctx) => {
          const verbose = ctx.knob("verbose", false, { description });
          expectTypeOf(verbose).toEqualTypeOf<boolean>();
          return [
            system(verbose ? "Explain each step." : "Answer in one sentence."),
            knobs(),
            timeline(),
          ];
        },
        react: <Agent />,
      },
      [
        callTool("knob_set", {
          name: "verbose",
          value: true,
        }),
        reply("done"),
        reply("again"),
      ],
    );

    expect(requests.fn).toEqual(requests.react);
    const [first, second] = requests.fn.map(sent);
    expect(first).toContain("Answer in one sentence.");
    expect(first).toContain(`verbose [toggle]: false — ${description}`);
    expect(first).toContain("knob_set");
    expect(second).toContain("Explain each step.");
    expect(second).toContain("verbose [toggle]: true");
  });
});

interface Todo {
  readonly title: string;
  readonly done: boolean;
}

const addTodoSpec: ToolSpec<{ title: string }> = {
  name: "add_todo",
  description: "Add a todo",
  inputSchema: z.object({
    title: z.string(),
  }),
  handler: async ({ title }, { ctx }) => {
    await ctx.state!.update<Todo[]>("todos", (todos = []) => [
      ...todos,
      {
        title,
        done: false,
      },
    ]);
    return "Added";
  },
};
const AddTodo = createTool(addTodoSpec);
const AddTodoComponent = createReactTool(addTodoSpec);

const titlesAdded = (records: readonly TimelineEntry[]) =>
  records
    .flatMap((record) => (record.kind === "message" ? record.message.content : []))
    .flatMap((block) =>
      block.type === "tool_use" && block.name === "add_todo"
        ? [String((block.input as { title: unknown }).title)]
        : [],
    );

const addMilk = [callTool("add_todo", { title: "milk" }), reply("added"), reply("ok")];

describe("OpenTodos, the spec's example in both forms", () => {
  it("from a store: a handler's ctx.state.update reaches ctx.state and useSessionState", async () => {
    const OpenTodos = component<{ title: string }>((props, ctx) => {
      const open = ctx.state<Todo[]>("todos", []).filter((todo) => !todo.done);
      return section(
        {
          id: "open-todos",
          title: props.title,
        },
        open.map((todo) => `- ${todo.title}`).join("\n"),
      );
    });
    function OpenTodosView({ title }: { title: string }) {
      const [todos] = useSessionState<Todo[]>("todos", []);
      const open = todos.filter((todo) => !todo.done);
      return (
        <Section id="open-todos" title={title}>
          {open.map((todo) => `- ${todo.title}`).join("\n")}
        </Section>
      );
    }
    const requests = await runBoth(
      {
        fn: () => [
          system("You keep the user's todo list."),
          OpenTodos({ title: "Open todos" }),
          tool(AddTodo),
          timeline(),
        ],
        react: (
          <>
            <System>You keep the user's todo list.</System>
            <OpenTodosView title="Open todos" />
            <AddTodoComponent />
            <Timeline />
          </>
        ),
      },
      addMilk,
    );

    expect(requests.fn).toEqual(requests.react);
    expect(sent(requests.fn[0])).not.toContain("- milk");
    expect(sent(requests.fn[1])).toContain("- milk");
  });

  it("derived from history: ctx.history and useHistory() expose the committed records", async () => {
    const recordCounts: number[] = [];
    const OpenTodos = component<{ title: string }>((props, ctx) => {
      recordCounts.push(ctx.history.records.length);
      return section(
        {
          id: "open-todos",
          title: props.title,
        },
        titlesAdded(ctx.history.records)
          .map((title) => `- ${title}`)
          .join("\n"),
      );
    });
    function OpenTodosView({ title }: { title: string }) {
      const history = useHistory();
      return (
        <Section id="open-todos" title={title}>
          {titlesAdded(history.records)
            .map((todo) => `- ${todo}`)
            .join("\n")}
        </Section>
      );
    }
    const AddTodoUnrecorded = createTool({
      ...addTodoSpec,
      handler: async () => "Added",
    });
    const AddTodoUnrecordedComponent = createReactTool({
      ...addTodoSpec,
      handler: async () => "Added",
    });
    const requests = await runBoth(
      {
        fn: () => [
          system("You keep the user's todo list."),
          OpenTodos({ title: "Open todos" }),
          tool(AddTodoUnrecorded),
          timeline(),
        ],
        react: (
          <>
            <System>You keep the user's todo list.</System>
            <OpenTodosView title="Open todos" />
            <AddTodoUnrecordedComponent />
            <Timeline />
          </>
        ),
      },
      addMilk,
    );

    expect(requests.fn).toEqual(requests.react);
    expect(sent(requests.fn[0])).not.toContain("- milk");
    expect(sent(requests.fn[1])).toContain("- milk");
    // The session's settle compile renders once before the first message lands.
    const inTicks = recordCounts.filter((n) => n > 0);
    expect(inTicks.length).toBeGreaterThan(1);
    expect(inTicks.at(-1)).toBeGreaterThan(inTicks[0]!);
  });
});
