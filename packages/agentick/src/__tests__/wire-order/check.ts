import type { SessionHandle } from "agentick/client";
import type { WireMethods } from "agentick/wire";
import type { WireMethods as SpecWireMethods } from "@agentick/spec";

type Row<K extends keyof WireMethods> = WireMethods[K];
type SpecRow<K extends keyof SpecWireMethods> = SpecWireMethods[K];

export type Views = [
  Row<"orders/status">,
  Row<"knobs/set">,
  Row<"gates/list">,
  Row<"prompts/list">,
  Row<"skills/search">,
  SpecRow<"orders/status">,
  SpecRow<"skills/search">,
  SessionHandle["orders"]["status"],
  SessionHandle["knobs"]["set"],
];
