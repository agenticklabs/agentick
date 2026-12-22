---
"@agentick/transport": patch
"@agentick/code-secure-exec": minor
---

A request naming one session in `sessionId` and another in `scope` is refused.
Only the first was authorized while the second was acted on, so a caller could
subscribe to another principal's session by naming their own beside it.

`timeMs` now also stops a program that runs on after an `await`, and
`outputBytes` is enforced: output is cut as it is written, and `truncated` names
the streams that lost some.
