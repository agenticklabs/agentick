import type { EventBus, LogEventPayload, ReconcileDiagnostic, Unsubscribe } from "@agentick/spec";
import { logEventQuery } from "@agentick/spec";
import { forkBusSubscription } from "@agentick/runtime";

/** Receives each compiler diagnostic at `warning` and above, once per session per (code, key). */
export type DiagnosticListener = (
  diagnostic: ReconcileDiagnostic,
  source: { readonly sessionId?: string },
) => void;

/**
 * The compiler-diagnostic sink (DECISIONS wave 2b Q1). It reads the render
 * diagnostics the loop already logs (`loop:signal:log`, logger `compiler`) off
 * the bus, so it adds nothing to the compile path. Without a listener it
 * writes to `console.warn`, except in production.
 */
export function compilerDiagnosticSink(listener: DiagnosticListener | undefined) {
  const seen = new Map<string, Set<string>>();
  const deliver = listener ?? (isProduction() ? undefined : warnToConsole);
  return {
    listen(bus: EventBus): Unsubscribe {
      if (deliver === undefined) return () => undefined;
      return forkBusSubscription(bus, logEventQuery("loop"), (event) => {
        const payload = event.payload as LogEventPayload | undefined;
        if (payload?.logger !== "compiler") return;
        const diagnostic = payload.data as ReconcileDiagnostic;
        if (diagnostic.severity === "info") return;
        const sessionId = event.scope?.sessionId;
        const reported = seen.get(sessionId ?? "") ?? new Set<string>();
        seen.set(sessionId ?? "", reported);
        const identity = `${diagnostic.code}\0${String(diagnostic.metadata?.key ?? diagnostic.path ?? "")}`;
        if (reported.has(identity)) return;
        reported.add(identity);
        deliver(diagnostic, sessionId === undefined ? {} : { sessionId });
      });
    },
    forget(sessionId: string): void {
      seen.delete(sessionId);
    },
  };
}

function warnToConsole(
  diagnostic: ReconcileDiagnostic,
  source: { readonly sessionId?: string },
): void {
  console.warn(
    `[agentick] ${diagnostic.severity} compiler ${diagnostic.code}${source.sessionId ? ` (session ${source.sessionId})` : ""}\n  ${diagnostic.message}`,
  );
}

function isProduction(): boolean {
  return typeof process !== "undefined" && process.env?.NODE_ENV === "production";
}
