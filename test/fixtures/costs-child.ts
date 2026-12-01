import { Effect, Schedule } from "effect";
import { keepCosts, syncer } from "../../src/costs";

const [path, mode] = Bun.argv.slice(2);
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
