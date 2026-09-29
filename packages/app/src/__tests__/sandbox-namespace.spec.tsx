/**
 * The `sandbox` namespace at the adopter's entry point —
 * `createApp({ sandbox: defineSandbox() })`.
 *
 * Conformance certifies the parts; this is the configuration an adopter
 * actually writes, with the REAL local provider. It pins the slot resolving to
 * a working `SandboxBridge`, the auto-spun `"primary"` jail reachable through
 * the `ctx.sandbox` door a sandbox tool uses, and an omitted slot installing
 * nothing.
 *
 * @verifiedBy this file
 */

import React from "react";
import { describe, expect, it } from "vitest";

import { createApp } from "../react.js";
import { createApp as createFunctionApp } from "../create-app.js";
import { system } from "@agentick/compiler";
import { System } from "@agentick/compiler-react";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { defineSandbox } from "@agentick/sandbox-local";
import { Bash, defineSandbox as defineAnySandbox, type SandboxBridge } from "@agentick/sandbox";
import { Bash as ReactBash, Sandbox } from "@agentick/sandbox/react";
import { fakeSandboxProvider } from "@agentick/sandbox/testing";
import type {
  ContentBlock,
  ExecutionTarget,
  SessionExtension,
  SessionHarnessProtocol,
  ToolHandler,
} from "@agentick/spec";
import { timeline } from "@agentick/timeline";
import { Timeline } from "@agentick/timeline/react";
import { tool } from "@agentick/tool";
import { jsonSchema, toRegistration } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

const Agent = (): React.ReactElement =>
  React.createElement("message", { role: "system" }, "sandbox host");

const permissive = { read: ["**"], write: ["**"], exec: { allow: ["**"] } } as const;

function bridgeOf(session: unknown): SandboxBridge | undefined {
  return (session as { readonly bridges: Record<string, unknown> }).bridges.sandbox as
    | SandboxBridge
    | undefined;
}

describe("createApp({ sandbox }) — the adopter entry point", () => {
  it("`sandbox: defineSandbox()` spins the primary jail, reachable via bridges.sandbox", async () => {
    const app = await createApp(React.createElement(Agent), {
      sandbox: defineSandbox({ allow: permissive }),
    });
    const session = await app.createSession({ sessionId: "s-sandbox-default" });

    const bridge = bridgeOf(session);
    expect(bridge).toBeDefined();

    const primary = bridge!.get("primary");
    expect(primary).toBeDefined();
    expect(primary!.workspacePath).toBeTruthy();

    // A real jail, spun from the local provider with no <Sandbox> JSX at all.
    const result = await primary!.exec({ command: "echo composed" });
    expect(result.stdout.trim()).toBe("composed");

    await session.close();
    await app.close();
  });

  it("a tool handler reaches the same bridge through ctx.sandbox", async () => {
    let seenWorkspace: string | undefined;
    const probe: SessionExtension = {
      name: "sandbox-ctx-probe",
      target: "session",
      install: (installer) => {
        const handler: ToolHandler = async (_input, deps) => {
          const bridge = (deps as { readonly ctx: { readonly sandbox?: SandboxBridge } }).ctx
            .sandbox;
          seenWorkspace = bridge?.get("primary")?.workspacePath;
          return [blocks.text("ok") satisfies ContentBlock];
        };
        const handlerRef = `sandbox-ctx-probe:${installer.sessionId}`;
        installer.registerToolHandler(handlerRef, handler);
        installer.registerExtensionTool(
          toRegistration(
            {
              id: handlerRef,
              name: "probe_sandbox",
              description: "reads ctx.sandbox",
              inputSchema: jsonSchema({ type: "object", properties: {} }),
              exposure: ["dispatch"],
              handlerRef,
            },
            { scope: "extension", extensionName: "sandbox-ctx-probe", level: "session" },
          ),
        );
      },
    };

    const app = await createApp(React.createElement(Agent), {
      sandbox: defineSandbox({ allow: permissive }),
      extensions: [probe],
    });
    const session = await app.createSession({ sessionId: "s-sandbox-ctx" });

    await session.tools.dispatch("probe_sandbox", {});
    expect(seenWorkspace).toBe(bridgeOf(session)!.get("primary")!.workspacePath);

    await session.close();
    await app.close();
  });

  it("an omitted slot installs the bridge and spins no sandbox", async () => {
    const app = await createApp(React.createElement(Agent), {});
    const session = await app.createSession({ sessionId: "s-sandbox-absent" });

    expect(bridgeOf(session)?.list()).toEqual([]);

    await session.close();
    await app.close();
  });
});

const target: ExecutionTarget = {
  kind: "language-model",
  provider: "mock",
  modelId: "mock-v1",
  capabilities: {
    supportsTools: true,
    supportsStreaming: true,
  },
};

const bashThenReply = [
  {
    result: {
      specVersion: "2026-05-08" as const,
      output: [blocks.toolUse("tc-1", "bash", { command: "whoami" })],
      stopReason: "tool_use" as const,
      toolCalls: [
        {
          id: "tc-1",
          name: "bash",
          input: { command: "whoami" },
        },
      ],
    },
  },
  {
    result: {
      specVersion: "2026-05-08" as const,
      output: [blocks.text("done")],
      stopReason: "end" as const,
    },
  },
];

async function scriptedModel() {
  const journal = new MemoryJournal();
  const bus = new LocalEventBus();
  const inbox = new LocalInbox();
  const modelExecutor = new FakeLanguageModelExecutor("sandbox-tools", journal, bus, inbox, {
    scripted: bashThenReply,
  });
  await modelExecutor.ready;
  return {
    modelExecutor,
    target,
    journal,
    bus,
    inbox,
  };
}

const jail = (label: string) =>
  fakeSandboxProvider({
    execHandler: () => ({ stdout: `in ${label}` }),
  });

async function bashResult(session: SessionHarnessProtocol): Promise<string> {
  await (
    await session.send({
      messages: [
        {
          role: "user",
          content: "go",
        },
      ],
    })
  ).result;
  const results = session.timeline
    .read()
    .entries.flatMap((entry) => (entry.kind === "message" ? entry.message.content : []))
    .filter((block) => block.type === "tool_result");
  return JSON.stringify(results);
}

describe("the sandbox tools in every compiler", () => {
  it("tool(Bash) in a function root runs in the slot's sandbox via ctx.sandbox", async () => {
    const app = await createFunctionApp(() => [system("coder"), timeline(), tool(Bash)], {
      ...(await scriptedModel()),
      sandbox: defineAnySandbox({
        provider: jail("slot"),
        allow: permissive,
      }),
    });
    const session = await app.createSession();

    expect(await bashResult(session)).toContain("in slot");
    await app.close();
  });

  it("<Bash /> in React sends the same model request as tool(Bash)", async () => {
    const fn = await createFunctionApp(
      () => [system("coder"), timeline(), tool(Bash)],
      await scriptedModel(),
    );
    const react = await createApp(
      <>
        <System>coder</System>
        <Timeline />
        <ReactBash />
      </>,
      await scriptedModel(),
    );
    const [fnSession, reactSession] = await Promise.all([
      fn.createSession(),
      react.createSession(),
    ]);

    expect((await reactSession.dryRun()).input).toEqual((await fnSession.dryRun()).input);
    await Promise.all([fn.close(), react.close()]);
  });

  it("<Sandbox provider> needs no app config", async () => {
    const app = await createApp(
      <Sandbox provider={jail("tree")} allow={permissive}>
        <Timeline />
        <ReactBash />
      </Sandbox>,
      await scriptedModel(),
    );
    const session = await app.createSession();

    expect(await bashResult(session)).toContain("in tree");
    await app.close();
  });
});

describe("sandbox ids across config and tree", () => {
  it("a `sandbox:` option and a default-id <Sandbox> both claiming primary throws", async () => {
    const app = await createApp(
      <Sandbox provider={jail("tree")} allow={permissive}>
        <Timeline />
      </Sandbox>,
      {
        ...(await scriptedModel()),
        sandbox: defineAnySandbox({
          provider: jail("slot"),
          allow: permissive,
        }),
      },
    );
    const session = await app.createSession();

    const failure = await session.dryRun().catch((error: unknown) => error);
    expect(failure).toMatchObject({
      _tag: "RenderFailed",
      cause: {
        _tag: "SandboxAlreadyExistsError",
        sandboxId: "primary",
      },
    });
    expect(
      bridgeOf(session)!
        .list()
        .map((s) => s.id),
    ).toEqual(["primary"]);
    await app.close();
  });

  it("distinct ids coexist, and the tools still reach primary", async () => {
    const app = await createApp(
      <Sandbox id="scratch" provider={jail("tree")} allow={permissive}>
        <Timeline />
        <ReactBash />
      </Sandbox>,
      {
        ...(await scriptedModel()),
        sandbox: defineAnySandbox({
          provider: jail("slot"),
          allow: permissive,
        }),
      },
    );
    const session = await app.createSession();

    expect(await bashResult(session)).toContain("in slot");
    expect(
      bridgeOf(session)!
        .list()
        .map((s) => s.id)
        .sort(),
    ).toEqual(["primary", "scratch"]);
    await session.close();
    expect(bridgeOf(session)!.list()).toEqual([]);
    await app.close();
  });
});
