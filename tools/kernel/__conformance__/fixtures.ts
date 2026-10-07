import type { SessionMessage } from "@agentick/spec";
import { omitUndefined } from "@agentick/utils";
import { agent, system, timeline, tool, type PostCollection } from "../compiler/index.ts";
import { Host, type HostOptions } from "../host/host.ts";
import { scriptedAdapter, type ScriptStep } from "../model/scripted.ts";
import { Owner } from "../runtime/owner.ts";
import type { StoredEntry } from "../stores/index.ts";
import type { Message } from "../substrate/inbox.ts";
import { rootContext } from "../substrate/memory.ts";
import { createTool, type ToolDefinition } from "../tools/tool.ts";
import { anything } from "../runtime/__tests__/fixtures.ts";

export const message = (id: string, input: unknown = undefined, op = "test:op"): Message => ({
  id,
  op,
  input,
  ctx: rootContext(new Owner("test")),
});

export const echoTool = (
  name: string,
  handler: ToolDefinition["handler"] = async (input) => `${name}:${JSON.stringify(input)}`,
  annotations?: ToolDefinition["annotations"],
): ToolDefinition =>
  createTool({
    name,
    description: name,
    input: anything,
    output: anything,
    handler,
    ...(annotations ? { annotations } : {}),
  });

export async function setup(options: {
  readonly turns: readonly (readonly ScriptStep[])[];
  readonly tools?: readonly ToolDefinition[];
  readonly maxTicks?: number;
  readonly postCollection?: readonly PostCollection[];
  readonly host?: Partial<Omit<HostOptions, "agent" | "model">>;
  readonly principal?: string;
}) {
  const model = scriptedAdapter(options.turns);
  const host = await Host.start({
    agent: agent(() => [system("You are a test."), timeline(), ...(options.tools ?? []).map(tool)]),
    model,
    ...omitUndefined({ maxTicks: options.maxTicks }),
    ...(options.postCollection ? { postCollection: options.postCollection } : {}),
    ...options.host,
  });
  const init =
    options.principal === undefined ? undefined : { principal: options.principal, metadata: {} };
  const session = await host.hydrate("s1", init);
  return { host, session, model, stores: host.stores };
}

export async function collectStream<T>(stream: ReadableStream<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of stream) out.push(item);
  return out;
}

export const messagesOf = (entries: readonly StoredEntry[]): SessionMessage[] =>
  entries.flatMap((entry) => (entry.kind === "message" ? [entry.message] : []));
