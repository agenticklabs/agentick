import { jsonSchema } from "@agentick/spec";
import type {
  ConnectorContext,
  ConnectorSpec,
  EntryVisibility,
  InboundMessage,
  ToolHandlerCtx,
} from "@agentick/spec";
import { createTool, type ToolDefinition } from "@agentick/tool";
import { omitUndefined } from "@agentick/utils";

export interface RelayRequest {
  readonly from: {
    readonly sessionId: string;
    readonly principal?: string;
    readonly actor?: string;
  };
  readonly to: string;
  readonly message: string;
  readonly wake: boolean;
}

export type RelayVerdict =
  | { readonly kind: "veto"; readonly reason?: string }
  | { readonly kind: "proceed"; readonly wake?: boolean; readonly visibility?: EntryVisibility };

export interface SessionRelayOptions {
  readonly authorize: (request: RelayRequest) => RelayVerdict | Promise<RelayVerdict>;
  readonly name?: string;
}

export interface SessionRelay extends ConnectorSpec {
  readonly tool: ToolDefinition<RelayInput>;
}

interface RelayInput {
  readonly sessionId: string;
  readonly message: string;
  readonly wake?: boolean;
}

const SELF_SEND: RelayVerdict = {
  kind: "veto",
  reason: "a session cannot message itself",
};

export function sessionRelay(options: SessionRelayOptions): SessionRelay {
  if (typeof options.authorize !== "function") {
    throw new Error("sessionRelay: authorize is required");
  }
  const name = options.name ?? "relay";
  let connector: ConnectorContext | undefined;

  const tool = createTool<RelayInput>({
    name: "send_message_to_session",
    description:
      "Send a message to another session's agent; it answers, if at all, by sending one back.",
    inputSchema: jsonSchema<RelayInput>({
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "The session to message.",
        },
        message: {
          type: "string",
          description: "What to say.",
        },
        wake: {
          type: "boolean",
          description: "false records the message without running the other agent. Default true.",
        },
      },
      required: ["sessionId", "message"],
      additionalProperties: false,
    }),
    async handler({ sessionId: to, message, wake = true }, { ctx }) {
      if (connector === undefined) throw new Error(`relay "${name}" is not started`);
      const request: RelayRequest = {
        from: senderOf(ctx),
        to,
        message,
        wake,
      };
      const verdict = request.from.sessionId === to ? SELF_SEND : await options.authorize(request);
      if (verdict.kind === "veto") {
        return {
          content: `Message to session "${to}" not permitted${verdict.reason ? `: ${verdict.reason}` : "."}`,
          isError: true,
        };
      }
      await deliver(connector, inboundFor(request, verdict));
      return { content: `Message delivered to session "${to}".` };
    },
  });

  return {
    name,
    tool,
    start(ctx) {
      connector = ctx;
      return () => {
        connector = undefined;
      };
    },
  };
}

function senderOf(ctx: ToolHandlerCtx): RelayRequest["from"] {
  if (ctx.sessionId === undefined) {
    throw new Error("send_message_to_session: no sending session on this dispatch");
  }
  return {
    sessionId: ctx.sessionId,
    ...omitUndefined({
      principal: ctx.principal,
      actor: ctx.actor ?? ctx.principal,
    }),
  };
}

function inboundFor(
  { from, to, message, wake }: RelayRequest,
  verdict: Extract<RelayVerdict, { kind: "proceed" }>,
): InboundMessage {
  return {
    // TODO(relay-cross-app): resolve the target's app via `gateway.appForSession`; today the
    // inbound lands in this connector's app.
    sessionId: to,
    wake: verdict.wake ?? wake,
    messages: [
      {
        role: "user",
        content: message,
        ...omitUndefined({ visibility: verdict.visibility }),
      },
    ],
    source: {
      relay: {
        fromSessionId: from.sessionId,
        ...omitUndefined({ fromActor: from.actor }),
      },
    },
    ...(from.actor !== undefined ? { send: { identity: { principal: from.actor } } } : {}),
  };
}

async function deliver(connector: ConnectorContext, inbound: InboundMessage): Promise<void> {
  const writer = connector.writable().getWriter();
  try {
    await writer.write(inbound);
  } finally {
    writer.releaseLock();
  }
}
