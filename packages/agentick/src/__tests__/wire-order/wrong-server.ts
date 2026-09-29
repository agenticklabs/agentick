import "agentick/server";
import { defineWireExtension } from "agentick/wire";

declare module "agentick/server" {
  interface WireMethods {
    "legacy/server": { params: object; result: null };
  }
}

export const legacy = defineWireExtension({
  name: "@acme/legacy",
  namespace: "legacy",
  methods: {
    "legacy/server": async () => null,
  },
});
