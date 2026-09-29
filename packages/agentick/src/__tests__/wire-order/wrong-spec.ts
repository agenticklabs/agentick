import "@agentick/spec";

declare module "@agentick/spec" {
  interface WireMethods {
    "legacy/spec": { params: object; result: null };
  }
}
