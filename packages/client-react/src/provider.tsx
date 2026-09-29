/** @jsxRuntime automatic */
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import {
  createClient,
  type Client,
  type ClientTransport,
  type CreateClientOptions,
} from "@agentick/client";

interface ProvidedClient {
  readonly pending: Promise<Client>;
  readonly client: Client | undefined;
}

const ClientContext = createContext<ProvidedClient | undefined>(undefined);

export type AgentickProviderProps = (
  | {
      /** Read once, on first render. The provider creates, connects and closes its client. */
      readonly transport: ClientTransport;
      readonly options?: Omit<CreateClientOptions, "transport">;
    }
  | {
      /** A client the caller owns: the provider neither connects nor closes it. */
      readonly client: Client | Promise<Client>;
    }
) & {
  readonly children?: ReactNode;
};

export function AgentickProvider(props: AgentickProviderProps): ReactNode {
  const [source] = useState(() =>
    "transport" in props
      ? {
          pending: createClient({
            ...props.options,
            transport: props.transport,
          }),
          owned: true,
        }
      : { pending: Promise.resolve(props.client), owned: false },
  );
  const [client, setClient] = useState<Client>();

  useEffect(() => {
    let mounted = true;
    void source.pending.then((resolved) => {
      if (mounted) setClient(resolved);
    });
    return () => {
      mounted = false;
    };
  }, [source]);

  useOwnership(source.owned ? source.pending : undefined);
  const value = useMemo(
    () => ({
      pending: source.pending,
      client,
    }),
    [source, client],
  );

  return <ClientContext.Provider value={value}>{props.children}</ClientContext.Provider>;
}

/** Connect once; close on a timer that a StrictMode re-run of the effect cancels. */
function useOwnership(owned: Promise<Client> | undefined): void {
  const connected = useRef(false);
  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    if (owned === undefined) return;
    clearTimeout(closing.current);
    if (!connected.current) {
      connected.current = true;
      void owned.then((client) => client.connect().catch(() => undefined));
    }
    return () => {
      closing.current = setTimeout(() => void owned.then((client) => client.close()), 0);
    };
  }, [owned]);
}

export function useProvidedClient(): ProvidedClient {
  const provided = useContext(ClientContext);
  if (provided === undefined) throw new Error("agentick hooks need an <AgentickProvider>");
  return provided;
}

/** The provider's client, or `undefined` until it exists. */
export function useClient(): Client | undefined {
  return useProvidedClient().client;
}
