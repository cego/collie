import { Effect, Schedule } from "effect";
import { countCosts, derived, keepCosts, syncer, timedBuild } from "../../src/costs";

const [path, mode] = Bun.argv.slice(2);
if (mode === "failed-build") {
  await Effect.runPromise(
    Effect.andThen(countCosts, Effect.ignore(timedBuild(Effect.fail("broken")))),
  );
  process.stdout.write("counted\n");
  await Effect.runPromise(Effect.sleep("30 seconds"));
} else if (mode === "derived") {
  keepCosts(path!);
  derived("t-1");
  derived("t-1");
  derived("t-2");
  process.stdout.write("counted\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
} else {
  keepCosts(path!);
  await Effect.runPromise(
    mode === "syncer"
      ? syncer(
          Effect.andThen(
            Effect.sleep("5 millis"),
            Effect.repeat(Effect.void, { times: 2, schedule: Schedule.spaced("5 millis") }),
          ),
        )
      : Effect.sleep("5 millis"),
  );
  process.stdout.write("counted\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
}
