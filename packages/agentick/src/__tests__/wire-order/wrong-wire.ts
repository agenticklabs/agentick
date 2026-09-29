import "agentick/wire";

declare module "agentick/wire" {
  interface WireMethods {
    "legacy/wire": { params: object; result: null };
  }
}
