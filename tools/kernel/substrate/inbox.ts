import type { Context } from "../runtime/context.ts";

/** An operation invocation addressed to a harness. */
export interface Message {
  readonly id: string;
  readonly op: string;
  readonly input: unknown;
  readonly ctx: Context;
}

export type MessageHandler = (message: Message) => Promise<unknown>;

export class AddressInUse extends Error {
  override readonly name = "AddressInUse";
  constructor(address: string) {
    super(`address already open: ${address}`);
  }
}

export class AddressNotFound extends Error {
  override readonly name = "AddressNotFound";
  constructor(address: string) {
    super(`no inbox at ${address}`);
  }
}

export class HandlerError extends Error {
  override readonly name = "HandlerError";
  constructor(address: string, op: string, cause: unknown) {
    super(`${address} failed handling ${op}`, { cause });
  }
}

export class AskTimeout extends Error {
  override readonly name = "AskTimeout";
  constructor(address: string, timeoutMs: number) {
    super(`${address} did not answer within ${timeoutMs}ms`);
  }
}

export class MemoryInbox {
  readonly #handlers = new Map<string, MessageHandler>();
  readonly #answers = new Map<string, Promise<unknown>>();

  open(address: string, handler: MessageHandler): Disposable {
    if (this.#handlers.has(address)) throw new AddressInUse(address);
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
    if (!handler) return Promise.reject(new AddressNotFound(address));
    const key = `${address}\u0001${message.id}`;
    let answer = this.#answers.get(key);
    if (!answer) {
      answer = Promise.try(handler, message).catch((cause: unknown) => {
        throw new HandlerError(address, message.op, cause);
      });
      this.#answers.set(key, answer);
    }
    return options.timeoutMs === undefined
      ? answer
      : withTimeout(answer, address, options.timeoutMs);
  }
}

function withTimeout<T>(work: Promise<T>, address: string, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new AskTimeout(address, timeoutMs)), timeoutMs);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}
