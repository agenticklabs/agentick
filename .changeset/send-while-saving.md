---
"@agentick/session": patch
---

A message sent while the previous turn was still being saved could freeze the
whole process. `send` waited for that turn in a loop that never let the save's
I/O complete. It now waits for the save itself, then runs as the next turn.
