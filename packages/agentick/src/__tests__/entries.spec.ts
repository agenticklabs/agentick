import { describe, expect, expectTypeOf, it } from "vitest";
import * as root from "agentick";
import * as server from "agentick/server";
import * as client from "agentick/client";
import * as wire from "agentick/wire";
import * as stores from "agentick/stores";
import {
  createApp,
  createGateway,
  logEventQuery,
  system,
  type AgentFn,
  type App,
  type Gateway,
  type Session,
} from "agentick";
import * as testing from "agentick/testing";
import { scriptedAdapter } from "agentick/testing";

const BLOCK_GUARDS = [
  "isTextBlock",
  "isReasoningBlock",
  "isImageBlock",
  "isDocumentBlock",
  "isAudioBlock",
  "isVideoBlock",
  "isToolUseBlock",
  "isToolResultBlock",
  "isTaskRefBlock",
  "isResourceBlock",
  "isJsonBlock",
  "isXmlBlock",
  "isCsvBlock",
  "isHtmlBlock",
  "isCodeBlock",
  "isGeneratedImageBlock",
  "isGeneratedFileBlock",
  "isExecutableCodeBlock",
  "isCodeExecutionResultBlock",
  "isUserActionBlock",
  "isSystemEventBlock",
  "isStateChangeBlock",
  "isCustomBlock",
  "isMediaBlock",
  "isToolBlock",
  "isDataBlock",
  "isEventBlock",
] as const;

const VALUES_BY_ENTRY = [
  [
    "agentick",
    root,
    [
      "blocks",
      "decisions",
      "defineDecisionModelAdapter",
      "jsonSchema",
      "toJsonSchema",
      "registerJsonSchemaConverter",
      "extractText",
      "isAgentickError",
      "ElicitationCancelled",
      "ElicitationDeclined",
      "SessionNotFoundError",
      "logEventQuery",
      "progressEventQuery",
      "timelineEventQuery",
      "channelEventQuery",
      "sessionStatusEventQuery",
      "tag",
      ...BLOCK_GUARDS,
    ],
  ],
  [
    "agentick/server",
    server,
    [
      "IngressAuthRequired",
      "IngressAuthFailed",
      "IngressCredentialUnsupported",
      "AuthorizerRequiredError",
      "staticTokenAuthSource",
      "inProcessServerTransport",
      "inProcessTransport",
    ],
  ],
  [
    "agentick/client",
    client,
    [
      "createTool",
      "createChat",
      "forMethod",
      "blocks",
      "jsonSchema",
      "extractText",
      "foldCost",
      "isAgentickError",
      "SessionNotFoundError",
      ...BLOCK_GUARDS,
    ],
  ],
  ["agentick/wire", wire, ["defineWireExtension", "WireRpcError", "ErrorCode"]],
  ["agentick/stores", stores, ["ReadFailed", "WriteFailed", "CursorEvictedError"]],
  [
    "agentick/testing",
    testing,
    ["scriptedAdapter", "ScriptExhaustedError", "scriptedDecisions", "UnscriptedQuestionError"],
  ],
] as const;

type RootTypes = [
  root.SessionMessage,
  root.MessageSource,
  root.ToolHandler,
  root.ToolGroupInfo,
  root.ToolConfirmationResolution,
  root.DispatchInput,
  root.DispatchResult,
  root.TextBlock,
  root.ToolResultBlock,
  root.MediaBlock,
  root.Elicit,
  root.ElicitOutcome<unknown>,
  root.AppExtension,
  root.SessionExtension,
  root.AppInstaller,
  root.SessionInstaller,
  root.TaskInfo,
  root.TaskStatus,
  root.Cost,
  root.CostRollup,
  root.UsageStats,
  root.AgentickError,
  root.LanguageModelAdapter,
  root.CommandHooks,
  root.CommandGuards,
  root.InterceptorCtx,
  root.ProtocolEvent,
  root.Observability,
  root.OperationCtx,
  root.PromptDeclaration,
  root.PromptRenderCtx,
  root.Skill,
  root.DecisionModelAdapter,
  root.DecisionModelAdapterDefinition,
  root.DecisionWire<root.DecisionQuestions>,
  root.DecisionModelExecutorProtocol,
  root.DecideInput,
  root.DecideResult,
  root.DecisionState,
  root.DecisionQuestion,
  root.NoulQuestion,
  root.ChoiceQuestion,
  root.ScoreQuestion,
  root.DecisionAnswer,
  root.NoulAnswer,
  root.ChoiceAnswer,
  root.ScoreAnswer,
  root.AnswerFor<root.NoulQuestion>,
  testing.ScriptedDecisions,
  testing.DecisionScript,
  testing.ScriptedAnswer,
];

type ServerTypes = [
  server.GatewayExtension,
  server.ServerTransport,
  server.IngressIdentity,
  server.IngressCredential,
  server.AuthSource,
  server.Authorizer,
  server.StaticTokenAuthSourceOptions,
  server.InProcessTransportOptions,
];

type ClientTypes = [
  client.ContentBlock,
  client.TimelineEntry,
  client.StreamEvent,
  client.SendResult,
  client.ClientMiddleware,
  client.MethodMiddleware<"session/send">,
  client.Tool,
  client.ToolCtx,
  client.SessionSendParams,
  client.TurnBoundaryEntry,
  client.ToolPresentation,
  client.TaskInfo,
  client.Cost,
  client.Chat,
  client.ChatOptions,
  client.ChatSendInput,
  client.ChatState,
  client.ChatStatus,
  client.ChatMessage,
  client.ChatPart,
  client.ChatError,
];

type WireTypes = [
  wire.WireMethods,
  wire.WireMethod,
  wire.WireParams<"session/send">,
  wire.WireResult<"session/send">,
  wire.WireNotifications,
  wire.ErrorData,
  wire.WireErrorCode,
  wire.WireErrorData<wire.ErrorCode>,
  wire.WireExtension,
  wire.WireExtensionContext,
];

type StoreTypes = [
  stores.StoreCtx,
  stores.Store<unknown>,
  stores.CollectionStore<unknown, unknown>,
  stores.LogStore<unknown>,
  stores.SessionRecord,
  stores.SessionIndex,
  stores.TaskRecord,
  stores.PromptStore,
  stores.SkillStore,
  stores.Cursor,
  stores.CursorPage<unknown>,
];

type Yielded<I> = I extends AsyncIterable<infer E> ? E : never;

describe("metapackage entries", () => {
  it.each(VALUES_BY_ENTRY)("%s exports its adopter values", (_entry, module, names) => {
    const exported = module as Record<string, unknown>;
    expect(names.filter((name) => exported[name] === undefined)).toEqual([]);
  });

  it("names the adopter types on each entry", () => {
    expectTypeOf<RootTypes>().not.toBeAny();
    expectTypeOf<ServerTypes>().not.toBeAny();
    expectTypeOf<ClientTypes>().not.toBeAny();
    expectTypeOf<WireTypes>().not.toBeAny();
    expectTypeOf<StoreTypes>().not.toBeAny();
  });

  it("puts log, trace and metrics on every handler ctx through one Observability type", () => {
    expectTypeOf<root.ToolHandlerCtx>().toExtend<root.Observability>();
    expectTypeOf<root.TreeHandlerCtx>().toExtend<root.Observability>();
    expectTypeOf<root.InterceptorCtx>().toExtend<root.Observability>();
  });

  it("exports block constructors as the blocks namespace, not flat", () => {
    expect(root.blocks.text("hi")).toEqual({ type: "text", text: "hi" });
    expect(client.blocks).toBe(root.blocks);
    expect("text" in root).toBe(false);
    expect("text" in client).toBe(false);
  });

  it("exports question constructors as the decisions namespace, typed into ctx.decisions", () => {
    expect(root.decisions.noul("Fraud?")).toEqual({ type: "noul", instructions: "Fraud?" });
    expect("noul" in root).toBe(false);
    expectTypeOf<root.ToolHandlerCtx["decisions"]>().toEqualTypeOf<
      root.DecisionModelExecutorProtocol | undefined
    >();
  });

  it("gives each wire name one import path", () => {
    for (const name of ["defineWireExtension", "WireRpcError", "ErrorCode"]) {
      expect({ name, server: name in server, client: name in client }).toEqual({
        name,
        server: false,
        client: false,
      });
    }
  });

  it("names the handles createApp, createSession and createGateway return", async () => {
    const app = await createApp(() => system("x"), { model: scriptedAdapter("ok") });
    expectTypeOf(app).toEqualTypeOf<App<unknown, AgentFn<unknown>>>();
    const session = await app.createSession();
    expectTypeOf(session).toEqualTypeOf<Session>();
    await app.closeApp();

    const build = () => createGateway();
    expectTypeOf(build).returns.resolves.toEqualTypeOf<Gateway<AgentFn>>();
  });

  it("types an out-of-line model interceptor from CommandHooks", () => {
    type ModelGenerate = NonNullable<root.CommandHooks["onModelGenerate"]>;
    expectTypeOf<Parameters<ModelGenerate>[0]>().not.toBeAny();
    expectTypeOf<Parameters<ModelGenerate>[0]>().toHaveProperty("targetInput");
    expectTypeOf<root.LanguageModelAdapter>().toHaveProperty("target");
  });

  it("narrows app.events payloads by the query that selected them", () => {
    const logs = (app: App) => app.events(logEventQuery("tool"));
    const anything = (app: App) => app.events({});
    expectTypeOf<Yielded<ReturnType<typeof logs>>["payload"]>().not.toBeAny();
    expectTypeOf<Yielded<ReturnType<typeof logs>>["payload"]>().toHaveProperty("level");
    expectTypeOf<Yielded<ReturnType<typeof anything>>["payload"]>().toBeUnknown();
  });
});
