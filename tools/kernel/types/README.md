# types

`stream.ts` is the kernel's stream event union: spec's lifecycle events plus the kernel-shaped
`content-delta`, `tool-call`, `tool-dispatch-end`, `ask` and `tick-end`. Every other spec and model
type is imported from `@agentick/spec` and `@agentick/model` directly.
