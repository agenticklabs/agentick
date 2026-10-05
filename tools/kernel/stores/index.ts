import { MemoryExecutionStore, type ExecutionStore } from "./execution.ts";
import { MemorySessionStore, type SessionStore } from "./session.ts";
import { MemoryTimelineStore, type TimelineStore } from "./timeline.ts";

export * from "./execution.ts";
export * from "./reads.ts";
export * from "./session.ts";
export * from "./timeline.ts";

export interface Stores {
  readonly executions: ExecutionStore;
  readonly timeline: TimelineStore;
  readonly sessions: SessionStore;
}

export const memoryStores = (): Stores => ({
  executions: new MemoryExecutionStore(),
  timeline: new MemoryTimelineStore(),
  sessions: new MemorySessionStore(),
});
