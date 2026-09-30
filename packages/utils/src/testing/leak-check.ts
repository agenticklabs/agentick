import { Effect, type Fiber, Layer, Supervisor } from "effect";

/** Node-only at call time: reads `process` and `node:events` lazily so the testing barrel stays importable anywhere. */
export interface LeakCheck {
  /** Provide to every owner under test; tracks each fiber forked on its runtime. */
  readonly layer: Layer.Layer<never>;
  /** An `AbortController` whose signal is checked for leftover abort listeners. */
  controller(): AbortController;
  liveFibers(): ReadonlyArray<Fiber.RuntimeFiber<unknown, unknown>>;
  /** Throws naming every leak: live fibers, new pending timers, abort listeners, unhandled rejections or exceptions. */
  assertNoLeaks(): Promise<void>;
}

export function createLeakCheck(): LeakCheck {
  const supervisor = Effect.runSync(Supervisor.track);
  const controllers: AbortController[] = [];
  const unhandled: unknown[] = [];
  const recordUnhandled = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", recordUnhandled);
  process.on("uncaughtException", recordUnhandled);
  const timersBefore = pendingTimers();
  const liveFibers = () => Effect.runSync(supervisor.value);

  return {
    layer: Supervisor.addSupervisor(supervisor),
    controller() {
      const controller = new AbortController();
      controllers.push(controller);
      return controller;
    },
    liveFibers,
    async assertNoLeaks() {
      await new Promise((resolve) => setImmediate(resolve));
      process.off("unhandledRejection", recordUnhandled);
      process.off("uncaughtException", recordUnhandled);
      const leaks = [
        ...liveFibers().map((fiber) => `live fiber #${fiber.id().id}`),
        ...timerLeaks(timersBefore, pendingTimers()),
        ...controllers
          .map((controller, index) => [index, abortListeners(controller.signal)] as const)
          .filter(([, count]) => count > 0)
          .map(([index, count]) => `${count} abort listener(s) on controller ${index}`),
        ...unhandled.map((error) => `unhandled: ${String(error)}`),
      ];
      if (leaks.length > 0) throw new Error(`Leaks:\n  ${leaks.join("\n  ")}`);
    },
  };
}

type TimerCounts = ReadonlyMap<string, number>;

const TIMER_RESOURCES = new Set(["Timeout", "Immediate"]);

function pendingTimers(): TimerCounts {
  const counts = new Map<string, number>();
  for (const resource of process.getActiveResourcesInfo()) {
    if (TIMER_RESOURCES.has(resource)) counts.set(resource, (counts.get(resource) ?? 0) + 1);
  }
  return counts;
}

function timerLeaks(before: TimerCounts, after: TimerCounts): string[] {
  return [...after]
    .filter(([resource, count]) => count > (before.get(resource) ?? 0))
    .map(([resource, count]) => `${count - (before.get(resource) ?? 0)} new pending ${resource}`);
}

function abortListeners(signal: AbortSignal): number {
  const events = process.getBuiltinModule("node:events");
  return events.getEventListeners(signal, "abort").length;
}
