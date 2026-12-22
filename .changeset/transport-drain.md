---
"@agentick/spec": minor
"@agentick/transport-websocket": minor
---

`ServerTransport.drain(options)` hands a transport's clients on in batches, so
a deployment that is going away does not send them all to its successor in the
same instant. `overMs` sets the window, `batch` a count or percentage per step,
`waitForReplies` whether a connection owed a reply is passed over until it has
it, and `signal` calls the drain off. Optional; the WebSocket transport
implements it, closing with 1012.
