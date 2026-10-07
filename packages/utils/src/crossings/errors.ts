import type { Cause } from "effect";

export class OwnerClosed extends Error {
  readonly _tag = "OwnerClosed";
  override readonly name = "OwnerClosed";

  constructor() {
    super("The owner is closed");
  }
}

export class Aborted extends Error {
  readonly _tag = "Aborted";
  override readonly name = "Aborted";

  constructor(readonly reason: unknown) {
    super("The caller aborted the run", { cause: reason });
  }
}

export type OwnerFailure =
  | {
      readonly kind: "fork";
      readonly cause: Cause.Cause<unknown>;
      readonly label?: string | undefined;
    }
  | { readonly kind: "release"; readonly cause: unknown }
  | { readonly kind: "unsettled"; readonly callbacks: number };
