---
"@agentick/mcp": patch
---

Ending a session closes its MCP servers without removing their tools one
recorded operation at a time: the tool executor ends with the session.
Resources and prompts are still removed, and `sync()` removes a dropped
server's tools as before.
