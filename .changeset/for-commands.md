---
"@agentick/runtime": minor
"@agentick/compiler": patch
"@agentick/gateway": patch
"@agentick/mcp": patch
"@agentick/session": patch
"@agentick/app": patch
---

An interceptor for one command no longer costs anything on the others. `forCommands(commands, mw)` keeps any middleware to its commands, and the operation runner leaves it out of every other operation instead of composing it only for it to call `next`. The names are typed by `CommandRegistry`, and so is what `mw` is handed; `forCommandTags(tags, mw)` is for a command worked out at runtime. Command hooks, command guards, `session.model.use` / `guard`, the MCP security stages and the wire method interceptors all go through it.

BREAKING: `scopeToCommand` is gone. Write `forCommands("tool:dispatch", liftMiddleware(mw))` for `liftMiddleware(scopeToCommand("ToolDispatch", mw))`. `listInterceptors(opName)` now lists only what acts on that operation; it used to ignore its argument.
