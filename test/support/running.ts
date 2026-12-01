// WARNING: Bun abandons a timed-out test's promise; without a stop its work runs on into the next test.
interface Running {
  readonly stop: () => Promise<void>;
}

let current = new Set<Running>();

// WARNING: a fresh set per test, so work a beforeAll started for the whole file is never stopped.
export const testStarted = () => {
  current = new Set();
};

export const tracked = <A>(run: (signal: AbortSignal) => Promise<A>) => {
  const controller = new AbortController();
  const into = current;
  const promise = run(controller.signal);
  const one: Running = {
    stop: () => {
      controller.abort();
      return promise.then(
        () => undefined,
        () => undefined,
      );
    },
  };
  into.add(one);
  const forget = () => {
    into.delete(one);
  };
  promise.then(forget, forget);
  return promise;
};

// WARNING: interrupting runs each run's finalizers, so a world stops its host and restores what it set.
export const stopLeftover = () =>
  Promise.all(Array.from(current, (one) => one.stop())).then(() => undefined);
