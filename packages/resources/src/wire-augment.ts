/**
 * Wire-method augmentation — adds the `resources/*` rows to the spec
 * `WireMethods` seed. Split out from the server-side {@link ./augment.ts}
 * (which augments `HookBridges` + `SessionHarnessProtocol`) because the CLIENT
 * subpath needs `resources/*` typed WITHOUT loading the server augmentations —
 * the resources `/client` handle issues
 * `client.transport.request("resources/list", …)` etc.
 *
 * Pure type-only augmentation (zero runtime), so a browser bundle importing it
 * as a side effect pulls no server code.
 *
 * Resources declares its reads as `exposure: "wire"` COMMANDS
 * (`resources:read` / `resources:list` / `resources:listTemplates`,
 * `resources/src/harness.ts`), routed by the generic dynamic-command lane — no
 * per-verb gateway plumbing. These rows are the TYPE twin of that routing so a
 * typed client can call them; the single declaration lives here and is imported
 * as a side effect by BOTH the server {@link ./augment.ts} and the client
 * `./client/index.ts`.
 */

import type {
  CommandInfo,
  ResourceContents,
  ResourcesListResult,
  ResourcesListTemplatesResult,
} from "@agentick/spec";

declare global {
  namespace Agentick {
    interface WireMethods {
      "resources/list": {
        params: { sessionId: string; cursor?: string };
        result: ResourcesListResult;
      };
      "resources/listTemplates": {
        params: { sessionId: string; cursor?: string };
        result: ResourcesListTemplatesResult;
      };
      "resources/read": {
        params: { sessionId: string; uri: string };
        result: readonly ResourceContents[];
      };
      "resources/commands": {
        params: { sessionId: string };
        result: { commands: readonly CommandInfo[] };
      };
    }
  }
}
