import { jsonSchema } from "@agentick/spec";
import type { Schema } from "../schema.ts";

export const schema = <T>(accepts: (value: unknown) => value is T): Schema<T> =>
  jsonSchema<T>(
    {},
    {
      validator: (value) =>
        accepts(value) ? { value } : { issues: [{ message: `rejected ${JSON.stringify(value)}` }] },
    },
  );

export const anything = schema((_value): _value is unknown => true);

export const untilAborted = (signal: AbortSignal): Promise<never> =>
  new Promise((_resolve, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
  );

export const never = (): Promise<never> => new Promise(() => {});

export const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
