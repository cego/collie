import { Context, Fiber, Tracer } from "effect";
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
  inTask: boolean;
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
  inTask: false,
  span: undefined,
  from: 0,
  began: 0,
};

const credit = (bySpan: Map<string, number>) => {
  const at = threadCpuMs();
  const span = turnTime.span ?? NO_SPAN;
  bySpan.set(span, (bySpan.get(span) ?? 0) + at - turnTime.from);
  turnTime.from = at;
  return at;
};

const entered = (span: string) => {
  const bySpan = turnTime.bySpan;
  if (!turnTime.inTask || bySpan === undefined || span === turnTime.span) {
    return;
  }
  if (turnTime.span !== undefined) {
    credit(bySpan);
  }
  turnTime.span = span;
};

type ContextSetter = (this: RunningFiber, context: RunningFiber["context"]) => void;

let unwatch: (() => void) | undefined;

const watchContexts = (fiber: RunningFiber | undefined) => {
  if (fiber === undefined || unwatch !== undefined) {
    return;
  }
  const fibers: { setContext: ContextSetter } = Object.getPrototypeOf(fiber);
  const setContext = fibers.setContext;
  // WARNING: a span's exit restores its parent's context and runs the parent on without a yield check, so only setContext sees the parent resume.
  fibers.setContext = function (context) {
    setContext.call(this, context);
    if (this === Fiber.getCurrent()) {
      entered(spanNameOf(this));
    }
  };
  unwatch = () => {
    fibers.setContext = setContext;
    unwatch = undefined;
  };
};

export const startTurnTime = () => {
  turnTime.bySpan = new Map();
  watchContexts(Fiber.getCurrent());
  turnTime.began = turnTime.from = threadCpuMs();
  if (turnTime.inTask) {
    turnTime.span = spanNameOf(Fiber.getCurrent());
  }
};

export const stopTurnTime = () => {
  const bySpan = turnTime.bySpan ?? new Map<string, number>();
  const ended = turnTime.inTask && turnTime.bySpan !== undefined ? credit(bySpan) : threadCpuMs();
  turnTime.bySpan = undefined;
  unwatch?.();
  return { bySpan, mainThreadMs: ended - turnTime.began };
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
  ) {}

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

  private run(task: () => void) {
    turnTime.inTask = true;
    turnTime.span = undefined;
    if (turnTime.bySpan !== undefined) {
      turnTime.from = threadCpuMs();
    }
    try {
      task();
    } finally {
      if (turnTime.bySpan !== undefined) {
        credit(turnTime.bySpan);
      }
      turnTime.inTask = false;
    }
  }

  private turn(budget: number) {
    const tasks = [...this.left, ...Arr.flatMap(this.buckets, ([, tasks]) => tasks)];
    this.left = [];
    this.buckets = [];
    const started = this.now();
    const over = () => this.now() - started > budget;
    for (this.at = 0; ;) {
      while (this.front.length > 0 && !over()) {
        this.run(this.front.shift()!);
      }
      if (this.at >= tasks.length || over()) {
        break;
      }
      this.run(tasks[this.at++]!);
    }
    this.left = tasks.slice(this.at);
    if (this.front.length > 0 || this.left.length > 0 || this.buckets.length > 0) {
      this.wake();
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
  shouldYield(fiber: RunningFiber) {
    if (turnTime.bySpan !== undefined) {
      entered(spanNameOf(fiber));
    }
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
  private overTurn(fiber: RunningFiber) {
    if ((fiber.currentOpCount & 63) !== 0) {
      return false;
    }
    return this.now() - this.since > TURN_MS || (this.dispatcher.front.length > 0 && !this.first());
  }
  makeDispatcher() {
    return this.dispatcher;
  }
}
