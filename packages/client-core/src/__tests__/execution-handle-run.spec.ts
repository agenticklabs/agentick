import { describe, expect, it } from "vitest";
import { WIRE_PROTOCOL_VERSION } from "@agentick/spec";
import type {
  ClientState,
  ClientTransport,
  ProgressFrame,
  ProgressStream,
  StreamEvent,
  SubscriptionStream,
  WireMethod,
} from "@agentick/spec";

import { createClient } from "../client.js";
import { SessionAppMismatch } from "../handles.js";

interface RecordedRequest {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly signal: AbortSignal | undefined;
}

function wire() {
  const requests: RecordedRequest[] = [];
  const buffer: ProgressFrame[] = [];
  const waiters: Array<(r: IteratorResult<ProgressFrame>) => void> = [];
  let ended = false;
  let settleSend: ((value: unknown) => void) | undefined;
  let state: ClientState = "idle";
  const listeners = new Set<(s: ClientState) => void>();

  const progress: ProgressStream = {
    progressToken: "p",
    async close() {
      ended = true;
      for (const w of waiters.splice(0)) w({ done: true, value: undefined });
    },
    [Symbol.asyncIterator](): AsyncIterator<ProgressFrame> {
      return {
        next(): Promise<IteratorResult<ProgressFrame>> {
          const queued = buffer.shift();
          if (queued !== undefined) return Promise.resolve({ done: false, value: queued });
          if (ended) return Promise.resolve({ done: true, value: undefined });
          return new Promise((resolve) => waiters.push(resolve));
        },
      };
    },
  };

  const transport: ClientTransport = {
    id: "fake",
    capabilities: {
      bidirectional: true,
      streamingRequest: true,
      reconnectable: false,
      binaryFrames: false,
      media: false,
    },
    get state() {
      return state;
    },
    async connect() {
      state = "open";
      for (const l of listeners) l(state);
    },
    async close() {
      state = "closed";
    },
    request: (async (method: WireMethod, params: unknown, signal?: AbortSignal) => {
      requests.push({ method, params: params as Record<string, unknown>, signal });
      if (method === "initialize") {
        return {
          protocolVersion: WIRE_PROTOCOL_VERSION,
          capabilities: {},
          serverInfo: { name: "fake", version: "0" },
        };
      }
      if (method === "_extensions/list") return { extensions: [] };
      if (method === "session/send") {
        return new Promise((resolve, reject) => {
          settleSend = resolve as (value: unknown) => void;
          signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { kind: "cancelled" })),
          );
        });
      }
      return {};
    }) as ClientTransport["request"],
    subscribe(): SubscriptionStream {
      throw new Error("subscribe not used by this fixture");
    },
    progress: (): ProgressStream => progress,
    onStateChange(h) {
      listeners.add(h);
      return () => listeners.delete(h);
    },
  };

  let sequence = 0;
  const emit = (type: string, executionId = "exec-1"): void => {
    sequence++;
    const frame = {
      cursor: { value: sequence },
      envelope: {
        name: "session:execution:event",
        phase: "started",
        scope: { sessionId: "s1" },
        payload: { type, sequence, tick: 1, sessionId: "s1", executionId },
      },
    } as unknown as ProgressFrame;
    const w = waiters.shift();
    if (w) w({ done: false, value: frame });
    else buffer.push(frame);
  };
  const end = (): void => {
    ended = true;
    for (const w of waiters.splice(0)) w({ done: true, value: undefined });
  };
  const resolveSend = (): void => settleSend?.({ executionId: "exec-1", result: { response: "" } });

  return { transport, requests, emit, end, resolveSend };
}

async function collect(iterable: AsyncIterable<StreamEvent>): Promise<string[]> {
  const types: string[] = [];
  for await (const event of iterable) types.push(event.type);
  return types;
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("client send handle — the recorded run", () => {
  it("two events() iterators each see every frame in order", async () => {
    const w = wire();
    const client = await createClient({ transport: w.transport });
    await client.connect();
    const handle = client.session("s1").send({ messages: [{ role: "user", content: "hi" }] });

    const first = collect(handle.events());
    const second = collect(handle.events());
    w.emit("execution-start");
    w.emit("content-delta");
    await tick();
    w.emit("execution-end");
    w.end();

    const expected = ["execution-start", "content-delta", "execution-end"];
    expect(await first).toEqual(expected);
    expect(await second).toEqual(expected);
  });

  it("an iterator opened after the end replays the whole run", async () => {
    const w = wire();
    const client = await createClient({ transport: w.transport });
    await client.connect();
    const handle = client.session("s1").send({ messages: [{ role: "user", content: "hi" }] });

    w.emit("execution-start");
    w.emit("execution-end");
    w.end();
    await tick();

    expect(await collect(handle.events())).toEqual(["execution-start", "execution-end"]);
  });

  it("executionId is known after the first event without iterating events()", async () => {
    const w = wire();
    const client = await createClient({ transport: w.transport });
    await client.connect();
    const handle = client.session("s1").send({ messages: [{ role: "user", content: "hi" }] });

    expect(handle.executionId).toBe("");
    w.emit("execution-start", "exec-7");
    await tick();
    expect(handle.executionId).toBe("exec-7");
  });

  it("abort() cancels the send request and sends no session/abort", async () => {
    const w = wire();
    const client = await createClient({ transport: w.transport });
    await client.connect();
    const handle = client.session("s1").send({ messages: [{ role: "user", content: "hi" }] });
    const settled = handle.result.catch((error: unknown) => error);

    await handle.abort();

    expect(await settled).toMatchObject({ kind: "cancelled" });
    expect(handle.status).toBe("aborted");
    const send = w.requests.find((r) => r.method === "session/send");
    expect(send?.signal?.aborted).toBe(true);
    expect(w.requests.some((r) => r.method === "session/abort")).toBe(false);
  });

  it("a caller's signal cancels the send request", async () => {
    const w = wire();
    const client = await createClient({ transport: w.transport });
    await client.connect();
    const controller = new AbortController();
    const handle = client
      .session("s1")
      .send({ messages: [{ role: "user", content: "hi" }], signal: controller.signal });
    const settled = handle.result.catch((error: unknown) => error);

    controller.abort();

    expect(await settled).toMatchObject({ kind: "cancelled" });
  });
});

describe("client session handles — app binding", () => {
  it("app-scoped session handle sends appId", async () => {
    const w = wire();
    const client = await createClient({ transport: w.transport });
    await client.connect();

    const handle = client.app("travel").session("s1");
    handle.send({ messages: [{ role: "user", content: "hi" }] });
    w.resolveSend();

    expect(client.session("s1")).toBe(handle);
    const send = w.requests.find((r) => r.method === "session/send");
    expect(send?.params.appId).toBe("travel");
  });

  it("a session handle addressed without an app sends no appId", async () => {
    const w = wire();
    const client = await createClient({ transport: w.transport });
    await client.connect();

    client.session("s2").send({ messages: [{ role: "user", content: "hi" }] });

    const send = w.requests.find((r) => r.method === "session/send");
    expect(send?.params).not.toHaveProperty("appId");
  });

  it("a handle bound to one app refuses another", async () => {
    const w = wire();
    const client = await createClient({ transport: w.transport });

    client.app("travel").session("s1");

    expect(() => client.app("billing").session("s1")).toThrow(SessionAppMismatch);
    expect(client.app("travel").session("s1")).toBe(client.session("s1"));
  });
});
