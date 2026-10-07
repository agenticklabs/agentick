# connector

Every way a message enters a session is a connector; the session's inbox is the door.
`ctx.inbound(message)` is `inbox.deliver("session:<id>", op, …)` with the session opened on
demand and `ctx.source` set to the connector's name, so one `guard(Session.Receive, …)` governs
every medium. The user entry and the execution record carry `source`.

```ts
const telegram = (bot: Bot) =>
  defineConnector({
    name: "telegram",
    start(ctx) {
      bot.on("message", (m) =>
        ctx.inbound({ sessionId: `tg:${m.chat.id}`, input: { messages: m.text } }),
      );
      ctx.owner.defer(() => bot.stop());
    },
    deliver: ({ sessionId, response }) => bot.send(chatOf(sessionId), response),
  });

const host = await Host.start({ agent, model, connectors: [telegram(bot)] });
```

| member                                          | meaning                                                                          |
| ----------------------------------------------- | -------------------------------------------------------------------------------- |
| `start(ctx)`                                    | runs at host start; teardown goes on `ctx.owner`                                 |
| `ctx.inbound(message)`                          | `{ sessionId, op?, input, principal?, id? }`; `op` defaults to `session:receive` |
| `ctx.status(status)`                            | `starting` → `running` (automatic) · `failed` · `stopped` (at close)             |
| `deliver({ sessionId, executionId, response })` | called when an execution this connector started completes                        |

`ConnectorsHarness` registers `host` (in-process: `session.send` and `session.answer` are sugar
over `host.inbound`) and `scheduler` (see `../scheduler`), then the app's connectors, and starts
them in that order. On host close the connectors stop before any session closes.
