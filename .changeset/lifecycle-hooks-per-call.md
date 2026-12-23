---
"@agentick/session": patch
---

A session no longer registers its lifecycle forwarders on the app's shared loop, so an idle session adds nothing to other sessions' turns. They travel with the session's own execution instead. One order changes for an app with its own `loop:tick` hooks: `useOnTickStart` now fires before them, and `useOnTickEnd` after them, with the result they settled on.
