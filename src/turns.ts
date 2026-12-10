import { Context, Fiber, Tracer } from "effect";
import type { Effect, Exit } from "effect";
import * as Arr from "effect/Array";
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
  runLoop: (this: RunningFiber, effect: Effect.Effect<never>) => Exit.Exit<never>;
}

interface WatchedScheduler {
  shouldYield: (this: TurnScheduler, fiber: RunningFiber) => boolean;
}

let unwatch: (() => void) | undefined;

const watchFibers = (fiber: RunningFiber | undefined) => {
  if (fiber === undefined || unwatch !== undefined) {
    return;
  }
  const fibers: WatchedFiber = Object.getPrototypeOf(fiber);
  const { setContext, runLoop } = fibers;
  const turns: WatchedScheduler = TurnScheduler.prototype;
  const { shouldYield } = turns;
  // WARNING: a resumed fiber's first instruction and a span's exit skip the yield check, so runLoop and setContext watch too.
  turns.shouldYield = function (fiber) {
    switchTo(spanNameOf(fiber));
    return shouldYield.call(this, fiber);
  };
  fibers.setContext = function (context) {
    setContext.call(this, context);
    if (this === Fiber.getCurrent()) {
      switchTo(spanNameOf(this));
    }
  };
  fibers.runLoop = function (effect) {
    const outer = Fiber.getCurrent();
    switchTo(spanNameOf(this));
    try {
      return runLoop.call(this, effect);
    } finally {
      switchTo(outer === undefined ? undefined : spanNameOf(outer));
    }
  };
  unwatch = () => {
    fibers.setContext = setContext;
    fibers.runLoop = runLoop;
    turns.shouldYield = shouldYield;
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

const TURNING: Array<() => void> = [];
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
  readonly front: Array<() => void> = [];
  private buckets: Array<[priority: number, tasks: Array<() => void>]> = [];
  private left: Array<() => void> = [];
  private at = 0;
  private running = false;

  constructor(
    private readonly first: () => boolean,
    private readonly now: () => number,
  ) {
    dispatchers.add(new WeakRef(this));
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
    while (this.front.length > 0 || this.left.length > 0 || this.buckets.length > 0) {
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
    return this.left === TURNING;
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
    const tasks = [...this.left, ...Arr.flatMap(this.buckets, ([, tasks]) => tasks)];
    // WARNING: `left` doubles as the turn's mark, so an unprofiled turn writes nothing more.
    this.left = TURNING;
    this.buckets = [];
    const started = this.now();
    const over = () => this.now() - started > budget;
    try {
      for (this.at = 0; ;) {
        while (this.front.length > 0 && !over()) {
          this.run(this.front.shift()!);
        }
        if (this.at >= tasks.length || over()) {
          break;
        }
        this.run(tasks[this.at++]!);
      }
    } finally {
      this.left = tasks.slice(this.at);
      if (this.front.length > 0 || this.left.length > 0 || this.buckets.length > 0) {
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
  private readonly yielded = new WeakSet<object>();
  shouldYield(fiber: Parameters<Scheduler.Scheduler["shouldYield"]>[0]) {
    if (this.yielded.delete(fiber) || fiber.currentOpCount === 1) {
      this.since = this.now();
    }
    if (fiber.currentOpCount === 1) {
      return false;
    }
    const over = this.inner.shouldYield(fiber) || this.overTurn(fiber);
    if (over) {
      this.yielded.add(fiber);
    }
    return over;
  }
  private overTurn(fiber: Parameters<Scheduler.Scheduler["shouldYield"]>[0]) {
    if ((fiber.currentOpCount & 63) !== 0) {
      return false;
    }
    return this.now() - this.since > TURN_MS || (this.dispatcher.front.length > 0 && !this.first());
  }
  makeDispatcher() {
    return this.dispatcher;
  }
}
