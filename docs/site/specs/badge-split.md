# Badge split (approved by Ryan, 2026-09-29)

Today "Preview" means two different things, so working features look unfinished:

1. **Works, with caveats you'll hit.** Example: the sandbox is real and tested, but a headless run stalls without an allow list.
2. **The code uses an API that hasn't landed.** Nearly gone: `<Model>`, `<Weather />`, the function compiler and `useChat` all landed.

## Proposal

| Badge         | Means                     | Look                                                                                                                                                             |
| ------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Shipped**   | Works, tested             | Green                                                                                                                                                            |
| **Shipped\*** | Works; caveats you'll hit | Green with an asterisk. Hover, tap or focus opens the caveats, pulled from the inventory's notes column. In the `.md` pages agents read, they become a footnote. |
| **Planned**   | Not built                 | Dashed outline, no colour                                                                                                                                        |

Code blocks get one separate label, **Upcoming API**, for a snippet whose shape hasn't landed. Every example is now run and parity-tested, so the label is rare.

Amber survives only inside Shipped\* popovers and trap callouts, never as a badge. Caveats come from `INVENTORY.md`, so a caveat leaves the site the moment its row changes.

The current "Preview" rows split into Shipped\* (caveat) or Planned (unbuilt); there is no fourth state.
