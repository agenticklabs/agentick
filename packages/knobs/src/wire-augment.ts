/**
 * Wire-method augmentation — adds the knobs rows to the spec `WireMethods`
 * seed. Split out from {@link ../augment.ts} (which augments the server
 * bridge/session slots) because the CLIENT subpath needs `knobs/set` typed
 * WITHOUT loading the server-bridge augmentations — the knobs `/client`
 * handle issues `client.transport.request("knobs/set", …)`.
 *
 * Pure type-only augmentation (zero runtime), so a browser bundle importing
 * it as a side effect pulls no server code.
 *
 * `knobs/set` is the user-facing wire row for knob writes.
 */

import type { CommandInfo } from "@agentick/spec";

declare global {
  namespace Agentick {
    interface WireMethods {
      "knobs/set": {
        params: { sessionId: string; id: string; value: unknown };
        result: unknown;
      };
      "knobs/commands": {
        params: { sessionId: string };
        result: { commands: readonly CommandInfo[] };
      };
    }
  }
}
