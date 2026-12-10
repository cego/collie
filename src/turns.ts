import { Context, Fiber, Tracer } from "effect";
import * as Scheduler from "effect/Scheduler";

export const TURN_MS = 8;

// oxlint-disable-next-line no-restricted-globals -- A scheduler runs outside every fiber, so no Clock.
const platformNow = () => performance.now();

type RunningFiber = Parameters<Scheduler.Scheduler["shouldYield"]>[0];

export const NO_SPAN = "(no span)";

export const spanNameOf = (fiber: Pick<RunningFiber, "context"> | undefined) => {
  const parent =
    fiber === undefined ? undefined : Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
  return parent?._tag === "Span" ? parent.name : NO_SPAN;
};

interface TurnTime {
  bySpan: Map<string, number> | undefined;
  inTurn: boolean;
  span: string | undefined;
  from: number;
  began: number;
}

const threadCpuMs = () => {
  const used = process.threadCpuUsage();
  return (used.user + used.system) / 1000;
};

export const turnTime: TurnTime = {
  bySpan: undefined,
  inTurn: false,
  span: undefined,
  from: 0,
  began: 0,
};

const switchTo = (span: string | undefined) => {
  const bySpan = turnTime.bySpan;
  if (!turnTime.inTurn || bySpan === undefined || span === turnTime.span) {
    return;
  }
  const at = threadCpuMs();
  if (turnTime.span !== undefined) {
    bySpan.set(turnTime.span, (bySpan.get(turnTime.span) ?? 0) + at - turnTime.from);
  }
  turnTime.span = span;
  turnTime.from = at;
};

interface WatchedFiber {
  setContext: (this: RunningFiber, context: RunningFiber["context"]) => void;
}

const CURRENT_FIBER = "~effect/Fiber/currentFiber";

let unwatch: (() => void) | undefined;

const watchFibers = (fiber: RunningFiber | undefined) => {
  if (fiber === undefined || unwatch !== undefined) {
    return;
  }
  const fibers: WatchedFiber = Object.getPrototypeOf(fiber);
  const { setContext } = fibers;
  fibers.setContext = function (context) {
    setContext.call(this, context);
    if (this === Fiber.getCurrent()) {
      switchTo(spanNameOf(this));
    }
  };
  const held = Object.getOwnPropertyDescriptor(globalThis, CURRENT_FIBER);
  let current: RunningFiber | undefined = fiber;
  // WARNING: every run loop, one already running when the window opened included, sets Effect's current fiber on entry and restores it on exit.
  Object.defineProperty(globalThis, CURRENT_FIBER, {
    configurable: true,
    get: () => current,
    set: (next: RunningFiber | undefined) => {
      current = next;
      switchTo(next === undefined ? undefined : spanNameOf(next));
    },
  });
  unwatch = () => {
    fibers.setContext = setContext;
    Object.defineProperty(globalThis, CURRENT_FIBER, { ...held, value: current });
    unwatch = undefined;
  };
};

export const startTurnTime = () => {
  turnTime.bySpan = new Map();
  watchFibers(Fiber.getCurrent());
  turnTime.began = turnTime.from = threadCpuMs();
  turnTime.inTurn = aTurnRuns();
  turnTime.span = turnTime.inTurn ? spanNameOf(Fiber.getCurrent()) : undefined;
};

export const stopTurnTime = () => {
  const bySpan = turnTime.bySpan ?? new Map<string, number>();
  switchTo(undefined);
  const ended = threadCpuMs();
  turnTime.bySpan = undefined;
  turnTime.inTurn = false;
  unwatch?.();
  return { bySpan, mainThreadMs: ended - turnTime.began };
};

const dispatchers = new Set<WeakRef<TurnDispatcher>>();

const aTurnRuns = () => {
  for (const ref of dispatchers) {
    const dispatcher = ref.deref();
    if (dispatcher === undefined) {
      dispatchers.delete(ref);
    } else if (dispatcher.turning) {
      return true;
    }
  }
  return false;
};

class TurnDispatcher implements Scheduler.SchedulerDispatcher {
  private front: Array<() => void> = [];
  private frontHead = 0;
  private buckets: Array<[priority: number, tasks: Array<() => void>]> = [];
  private left: Array<() => void> = [];
  private leftHead = 0;
  private running = false;
  private active = false;

  constructor(
    private readonly first: () => boolean,
    private readonly now: () => number,
  ) {
    dispatchers.add(new WeakRef(this));
  }

  get hasFront() {
    return this.frontHead < this.front.length;
  }

  private get hasPending() {
    return (
      this.frontHead < this.front.length ||
      this.leftHead < this.left.length ||
      this.buckets.length > 0
    );
  }

  scheduleTask(task: () => void, priority: number) {
    if (this.first()) {
      this.front.push(task);
      return this.wake();
    }
    const buckets = this.buckets;
    let index = 0;
    while (index < buckets.length && buckets[index]![0] < priority) {
      index++;
    }
    if (buckets[index]?.[0] === priority) {
      buckets[index]![1].push(task);
    } else {
      buckets.splice(index, 0, [priority, [task]]);
    }
    this.wake();
  }

  flush() {
    while (this.hasPending) {
      this.turn(Infinity);
    }
  }

  private wake() {
    if (this.running) {
      return;
    }
    this.running = true;
    setImmediate(() => {
      this.running = false;
      this.turn(TURN_MS);
    });
  }

  get turning() {
    return this.active;
  }

  private run(task: () => void) {
    if (turnTime.bySpan !== undefined) {
      turnTime.inTurn = true;
      turnTime.span = undefined;
    }
    try {
      task();
    } finally {
      if (turnTime.bySpan !== undefined) {
        switchTo(undefined);
        turnTime.inTurn = false;
      }
    }
  }

  private turn(budget: number) {
    const buckets = this.buckets;
    if (buckets.length > 0) {
      this.buckets = [];
      if (this.leftHead >= this.left.length) {
        this.left = [];
        this.leftHead = 0;
      }
      for (let b = 0; b < buckets.length; b++) {
        const list = buckets[b]![1];
        for (let i = 0; i < list.length; i++) {
          this.left.push(list[i]!);
        }
      }
    }
    const tasks = this.left;
    let at = this.leftHead;
    // WARNING: `active` marks the turn without touching profiling state on an unprofiled turn.
    this.active = true;
    const started = this.now();
    try {
      for (;;) {
        while (this.frontHead < this.front.length && this.now() - started <= budget) {
          const next = this.front[this.frontHead++]!;
          if (this.frontHead === this.front.length) {
            this.front = [];
            this.frontHead = 0;
          }
          this.run(next);
        }
        if (at >= tasks.length || this.now() - started > budget) {
          break;
        }
        const next = tasks[at++]!;
        this.leftHead = at;
        this.run(next);
      }
    } finally {
      this.active = false;
      if (at >= tasks.length) {
        this.left = [];
        this.leftHead = 0;
      } else {
        this.leftHead = at;
        if (this.leftHead > 64 && this.leftHead * 2 >= tasks.length) {
          this.left = tasks.slice(this.leftHead);
          this.leftHead = 0;
        }
      }
      if (this.hasPending) {
        this.wake();
      }
    }
  }
}

export class TurnScheduler implements Scheduler.Scheduler {
  readonly executionMode = "async" as const;
  private readonly inner = new Scheduler.MixedScheduler();
  private readonly dispatcher: TurnDispatcher;
  constructor(
    private readonly first: () => boolean = () => false,
    private readonly now: () => number = platformNow,
  ) {
    this.dispatcher = new TurnDispatcher(first, now);
  }
  private since = 0;
  private yieldedCount = 0;
  private readonly yielded = new WeakSet<object>();
  shouldYield(fiber: Parameters<Scheduler.Scheduler["shouldYield"]>[0]) {
    const ops = fiber.currentOpCount;
    if (ops === 1) {
      if (this.yieldedCount > 0 && this.yielded.delete(fiber)) {
        this.yieldedCount--;
      }
      this.since = this.now();
      return false;
    }
    if (this.yieldedCount > 0 && this.yielded.delete(fiber)) {
      this.yieldedCount--;
      this.since = this.now();
    }
    const over =
      this.inner.shouldYield(fiber) ||
      ((ops & 63) === 0 &&
        (this.now() - this.since > TURN_MS || (this.dispatcher.hasFront && !this.first())));
    if (over && !this.yielded.has(fiber)) {
      this.yielded.add(fiber);
      this.yieldedCount++;
    }
    return over;
  }
  makeDispatcher() {
    return this.dispatcher;
  }
}
