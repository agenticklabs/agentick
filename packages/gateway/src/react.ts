/**
 * `@agentick/gateway/react` — `createGateway` with `compiler: reactCompiler()`
 * as the default for every app, the twin of `@agentick/app/react`.
 */

import type { ReactElement } from "react";
import { reactCompiler } from "@agentick/compiler-react";

import { createGateway as baseCreateGateway, type CreateGatewayOptions } from "./create-gateway.js";
import type { GatewayHarness } from "./harness.js";

/** Apps take an element root: `gateway.createApp(<Agent />, input)`. */
export function createGateway(
  options: CreateGatewayOptions<ReactElement> = {},
): Promise<GatewayHarness<ReactElement>> {
  return baseCreateGateway<ReactElement>({
    ...options,
    compiler: options.compiler ?? reactCompiler(),
  });
}

export * from "./index.js";
