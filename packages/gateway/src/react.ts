/**
 * `@agentick/gateway/react` — `createGateway` with `compiler: reactCompiler()`
 * as the default for every app, the twin of `@agentick/app/react`.
 */

import { reactCompiler } from "@agentick/compiler-react";

import { createGateway as baseCreateGateway, type CreateGatewayOptions } from "./create-gateway.js";

export function createGateway(options: CreateGatewayOptions = {}) {
  return baseCreateGateway({ compiler: reactCompiler(), ...options });
}

export * from "./index.js";
