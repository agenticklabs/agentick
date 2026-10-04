declare global {
  namespace Agentick {
    interface MessageSource {
      readonly relay?: { readonly fromSessionId: string; readonly fromActor?: string };
    }
  }
}

export {};
