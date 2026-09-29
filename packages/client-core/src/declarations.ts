import type { ClientDeclarations, ClientReadiness, Unsubscribe } from "@agentick/spec";

interface Declaration {
  readonly send: () => Promise<void>;
  readonly onFailed: ((error: unknown) => void) | undefined;
}

interface ReadinessSource {
  readonly readiness: ClientReadiness;
  onReadinessChange(handler: (readiness: ClientReadiness) => void): () => void;
}

/**
 * @verifiedBy src/__tests__/declarations.spec.ts
 */
export function createDeclarations(client: ReadinessSource): ClientDeclarations {
  const declarations = new Map<string, Declaration>();
  let queue: Promise<void> = Promise.resolve();

  const run = (declaration: Declaration): Promise<void> =>
    declaration.send().catch((error: unknown) => declaration.onFailed?.(error));

  const enqueue = (work: () => Promise<void>): void => {
    queue = queue.then(work, work);
  };

  client.onReadinessChange((readiness) => {
    if (readiness !== "ready") return;
    enqueue(async () => {
      for (const declaration of [...declarations.values()]) await run(declaration);
    });
  });

  return {
    declare(key, send, onFailed): Unsubscribe {
      const declaration: Declaration = { send, onFailed };
      declarations.set(key, declaration);
      if (client.readiness === "ready") {
        enqueue(async () => {
          if (declarations.get(key) === declaration) await run(declaration);
        });
      }
      return () => {
        if (declarations.get(key) === declaration) declarations.delete(key);
      };
    },
  };
}
