import {
  createClient,
  type Client,
  type ClientState,
  type ClientTransport,
  type CreateClientOptions,
} from "@agentick/client";
import type { ClientReadiness } from "@agentick/spec";
import {
  DestroyRef,
  InjectionToken,
  inject,
  signal,
  type Provider,
  type Signal,
} from "@angular/core";

export type ProvideAgentickOptions =
  | {
      /** Called once per injector. */
      readonly transport: () => ClientTransport;
      readonly options?: Omit<CreateClientOptions, "transport">;
    }
  | {
      /** A client the caller owns: never connected or closed by the binding. */
      readonly client: Client | Promise<Client>;
    };

/** The client, resolved once constructed; not once connected. */
export const AGENTICK_CLIENT = new InjectionToken<Promise<Client>>("AGENTICK_CLIENT");

/** Environment or component providers; a client this opens closes with its injector. */
export function provideAgentick(options: ProvideAgentickOptions): Provider[] {
  return [
    {
      provide: AGENTICK_CLIENT,
      useFactory: () =>
        "client" in options ? Promise.resolve(options.client) : openClient(options),
    },
  ];
}

function openClient({
  transport,
  options,
}: Extract<ProvideAgentickOptions, { transport: unknown }>) {
  const opening = createClient({
    ...options,
    transport: transport(),
  });
  void opening.then((client) => client.connect()).catch(() => undefined);
  inject(DestroyRef).onDestroy(() => {
    void opening.then((client) => client.close()).catch(() => undefined);
  });
  return opening;
}

export interface Connection {
  readonly state: ClientState;
  readonly readiness: ClientReadiness;
}

/** Injection context only; released with the injector. */
export function injectConnection(): Signal<Connection> {
  const connection = signal<Connection>({
    state: "idle",
    readiness: "idle",
  });
  const offs: (() => void)[] = [];
  let destroyed = false;
  inject(DestroyRef).onDestroy(() => {
    destroyed = true;
    for (const off of offs) off();
  });
  void inject(AGENTICK_CLIENT).then((client) => {
    if (destroyed) return;
    const read = () =>
      connection.set({
        state: client.state,
        readiness: client.readiness,
      });
    read();
    offs.push(client.onStateChange(read), client.onReadinessChange(read));
  });
  return connection.asReadonly();
}
