---
"@agentick/app": patch
---

The idle sweep rests between evictions, for as long as each one took, so
paging out many sessions at once no longer blocks the event loop. It also
re-checks each session as it reaches it, sparing one that became active
mid-sweep, and never overlaps itself.
