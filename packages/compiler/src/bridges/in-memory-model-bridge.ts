/**
 * InMemoryModelBridge — reference `ModelBridge` (ADR 56). Owns what it
 * realizes: an adapter becomes an executor on its first `resolve`, and the
 * executor is released once its entry is replaced or unregistered.
 */

import {
  isRegisteredModel,
  ModelRealizerMissingError,
  type ModelBridge,
  type ModelRealizer,
  type ModelSource,
  type RealizedModel,
  type RegisteredModel,
  type Unsubscribe,
} from "@agentick/spec";

interface Entry {
  readonly source: ModelSource;
  realized?: RealizedModel;
}

export class InMemoryModelBridge implements ModelBridge {
  private readonly entries = new Map<string, Entry>();
  private readonly retired: Entry[] = [];
  private readonly realize: ModelRealizer | undefined;

  constructor(options: { readonly realize?: ModelRealizer } = {}) {
    this.realize = options.realize;
  }

  register(modelRef: string, source: ModelSource): Unsubscribe {
    const previous = this.entries.get(modelRef);
    if (previous?.source === source) return () => this.retire(modelRef, previous);
    if (previous !== undefined) this.retired.push(previous);
    const entry: Entry = { source };
    this.entries.set(modelRef, entry);
    return () => this.retire(modelRef, entry);
  }

  resolve(modelRef: string): RegisteredModel | undefined {
    const entry = this.entries.get(modelRef);
    return entry === undefined ? undefined : this.realized(entry);
  }

  /** The most recently registered live entry: the model the tree declared last. */
  current(): RegisteredModel | undefined {
    const last = [...this.entries.values()].at(-1);
    return last === undefined ? undefined : this.realized(last);
  }

  async releaseRetired(): Promise<void> {
    const retired = this.retired.splice(0);
    await Promise.all(retired.map((entry) => entry.realized?.release()));
  }

  async close(): Promise<void> {
    this.retired.push(...this.entries.values());
    this.entries.clear();
    await this.releaseRetired();
  }

  private realized(entry: Entry): RegisteredModel {
    if (isRegisteredModel(entry.source)) return entry.source;
    if (this.realize === undefined) throw new ModelRealizerMissingError();
    entry.realized ??= this.realize(entry.source);
    return entry.realized;
  }

  private retire(modelRef: string, entry: Entry): void {
    if (this.entries.get(modelRef) !== entry) return;
    this.entries.delete(modelRef);
    this.retired.push(entry);
  }
}
