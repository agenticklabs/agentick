import { useEffect, useMemo, useState } from "react";

import type { SessionHandle } from "@agentick/client";
import { generateId } from "@agentick/utils";

import { useClient } from "./provider.js";

export interface UseSessionOptions {
  readonly app: string;
  /** Omitted: an id minted once per component instance. */
  readonly sessionId?: string;
}

/** The session handle, or `undefined` until the client exists. Opens or creates the session on each handshake. */
export function useSession({ app, sessionId }: UseSessionOptions): SessionHandle | undefined {
  const client = useClient();
  const id = useSessionId(sessionId);
  const appHandle = useMemo(() => client?.app(app), [client, app]);

  useEffect(() => {
    if (client === undefined || appHandle === undefined) return;
    return client.declarations.declare(`session:open:${id}`, async () => {
      await appHandle.createSession({
        sessionId: id,
      });
    });
  }, [client, appHandle, id]);

  return useMemo(() => appHandle?.session(id), [appHandle, id]);
}

export function useSessionId(sessionId: string | undefined): string {
  const [minted] = useState(() => `session:${generateId()}`);
  return sessionId ?? minted;
}
