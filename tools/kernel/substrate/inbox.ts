import type { Context } from "../runtime/context.ts";
import { AgentickError, registerAgentickError } from "../runtime/errors.ts";
import { AddressNotFound, AskTimeout, HandlerError } from "@agentick/spec";
export { AddressNotFound, AskTimeout, HandlerError } from "@agentick/spec";

/** An operation invocation addressed to a harness. */
export interface Message {
  readonly id: string;
  readonly op: string;
  readonly input: unknown;
  readonly ctx: Context;
}

export type MessageHandler = (message: Message) => Promise<unknown>;

export class AddressInUse extends AgentickError {
  readonly _tag = "AddressInUse" as const;
  readonly address: string;
  constructor(args: { readonly address: string }) {
    super(`address already open: ${args.address}`);
    this.address = args.address;
  }
}
registerAgentickError("AddressInUse", AddressInUse);

export type MemoryInboxErrorChannel = AddressInUse | AddressNotFound | AskTimeout | HandlerError;

export class MemoryInbox {
  readonly #handlers = new Map<string, MessageHandler>();
  readonly #answers = new Map<string, Promise<unknown>>();

  open(address: string, handler: MessageHandler): Disposable {
    if (this.#handlers.has(address)) throw new AddressInUse({ address });
    this.#handlers.set(address, handler);
    return {
      [Symbol.dispose]: () => {
        if (this.#handlers.get(address) === handler) this.#handlers.delete(address);
      },
    };
  }

  /** A message id seen before at this address answers from cache; its handler runs once. */
  deliver(
    address: string,
    message: Message,
    options: { timeoutMs?: number } = {},
  ): Promise<unknown> {
    const handler = this.#handlers.get(address);
    if (!handler) return Promise.reject(new AddressNotFound({ address }));
    const key = `${address}\u0001${message.id}`;
    let answer = this.#answers.get(key);
    if (!answer) {
      answer = Promise.try(handler, message).catch((cause: unknown) => {
        throw new HandlerError({ cause });
      });
      this.#answers.set(key, answer);
    }
    return options.timeoutMs === undefined ? answer : withTimeout(answer, options.timeoutMs);
  }
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new AskTimeout({ timeoutMs })), timeoutMs);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}
