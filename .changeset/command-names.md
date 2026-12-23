---
"@agentick/runtime": minor
"@agentick/gates": minor
"@agentick/knobs": minor
"@agentick/mcp": minor
"@agentick/resources": minor
"@agentick/sandbox": minor
"@agentick/state": minor
"@agentick/model-executor": patch
---

A command's name is typed by `CommandRegistry` where it is declared, so a command can no longer exist that hooks, guards and `forCommands` don't know about. 36 did: those of gates, knobs, resources, state, the MCP client, and all of the sandbox's but `sandbox:exec`. They have typed hooks and guards now (`onBeforeMcpCallTool`, `onBeforeSandboxWriteFile`, `onAfterStateSet`).

BREAKING: `this.command({ name })` and `this.commandStream({ name })` in your own harness need a row for `name`:

```ts
declare module "@agentick/runtime" {
  interface CommandRegistry {
    "ledger:credit": { input: Credit; output: number };
  }
}
```
