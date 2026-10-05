# types

`spec/` holds verbatim copies of spec data types (see `spec/README.md`). `content.ts`, `usage.ts`
and `annotations.ts` re-export them under short paths; `text()` is the kernel's. `stream.ts` is
kernel-native. `bindings.ts` supplies the kernel's own type for each spec name whose definition
imports Effect.
