/** The connector a message arrived through — stamped by the harness, never by the connector. */
export interface ConnectorMessageSource {
  /** The connector's `ConnectorSpec.name`. */
  readonly name: string;
}

declare global {
  namespace Agentick {
    interface MessageSource {
      readonly relay?: { readonly fromSessionId: string; readonly fromActor?: string };
      /**
       * Present on every message a connector delivered, beside the connector's
       * own key: this is the route, the connector's key holds the coordinates on it.
       */
      readonly connector?: ConnectorMessageSource;
    }
  }
}
