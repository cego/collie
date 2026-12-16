import { expect, test } from "bun:test";
import { Effect, FileSystem, Order, Path } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import { root } from "./support/host";

const lint = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-host-clock-" });
    yield* fs.symlink(`${root}oxlint.config.ts`, `${dir}/oxlint.config.ts`);
    yield* fs.symlink(`${root}tools`, `${dir}/tools`);
    yield* fs.symlink(`${root}node_modules`, `${dir}/node_modules`);
    for (const [path, text] of Rec.toEntries(files)) {
      yield* fs.makeDirectory(paths.dirname(`${dir}/${path}`), { recursive: true });
      yield* fs.writeFileString(`${dir}/${path}`, text);
    }
    const ran = yield* exec(
      [`${root}node_modules/.bin/effect-tsgo`, "oxlint", "--format", "unix", "src"],
      { cwd: dir },
    );
    return Arr.flatMap(Str.split(ran.stdout, "\n"), (line) => {
      const found = /^(src\/[^:]+):\d+:\d+: (.*?) is a clock/.exec(line);
      return found === null ? [] : [{ file: found[1], what: found[2] }];
    });
  }).pipe(Effect.scoped);

const spaced = `import { Effect, Schedule } from "effect";
export const look = Effect.void.pipe(Effect.repeat(Schedule.spaced("5 seconds")));
`;

test("a Schedule.spaced in a host module fails lint, and the same in a syncer module passes", () =>
  runEffect(
    Effect.map(lint({ "src/side-jobs.ts": spaced, "src/syncers/forge.ts": spaced }), (found) => {
      expect(found).toEqual([{ file: "src/side-jobs.ts", what: "Effect.repeat with a schedule" }]);
    }),
  ));

test("a sleep in a loop, a setInterval and a Stream.tick in a host module each fail lint", () =>
  runEffect(
    Effect.map(
      lint({
        "src/engine.ts": `import { Effect, Stream } from "effect";
export const loop = Effect.gen(function* () {
  for (;;) {
    yield* Effect.sleep("1 second");
  }
});
export const once = Effect.sleep("1 second");
export const tick = Stream.tick("1 second");
setInterval(() => {}, 1000);
`,
      }),
      (found) =>
        expect(Arr.map(found, (one) => one.what)).toEqual([
          "A sleep in a loop",
          "Stream.tick",
          "setInterval",
        ]),
    ),
  ));

test("a command, which runs in the caller and not the host, may keep a clock", () =>
  runEffect(
    Effect.map(lint({ "src/commands/run.ts": spaced }), (found) => expect(found).toEqual([])),
  ));

const timedRetries = {
  "named.ts": `import { Effect, Schedule } from "effect";
const backoff = Schedule.exponential("1 second");
export const again = Effect.fail("no").pipe(Effect.retry(backoff));
`,
  "cron.ts": `import { Schedule, Stream } from "effect";
export const minutely = Stream.succeed(1).pipe(Stream.repeat(Schedule.cron("* * * * *")));
`,
  "polled.ts": `import { Duration, Effect, Queue } from "effect";
const poll = Duration.seconds(5);
export const waits = (queue: Queue.Queue<number>) =>
  Effect.gen(function* () {
    for (;;) {
      yield* Queue.take(queue).pipe(Effect.timeoutOption(poll));
    }
  });
`,
  "duration.ts": `import { Effect, Schedule, Stream } from "effect";
export const again = Effect.fail("no").pipe(Effect.retry(Schedule.duration("1 second")));
export const repeated = Stream.succeed(1).pipe(Stream.repeat(Schedule.duration("1 second")));
`,
  "configured.ts": `import { Duration, Effect, Queue } from "effect";
export const waits = (queue: Queue.Queue<number>, seconds: number) =>
  Effect.gen(function* () {
    for (;;) {
      yield* Queue.take(queue).pipe(Effect.timeoutOption(Duration.seconds(seconds)));
    }
  });
`,
  "local.ts": `import { Duration, Effect, Queue } from "effect";
export const waits = (queue: Queue.Queue<number>, seconds: number) =>
  Effect.gen(function* () {
    for (;;) {
      const period = Duration.seconds(seconds);
      yield* Queue.take(queue).pipe(Effect.timeoutOption(period));
    }
  });
`,
  "each.ts": `import { Effect, Queue } from "effect";
export const waits = (queue: Queue.Queue<number>, names: Iterable<string>) =>
  Effect.gen(function* () {
    for (const _ of names) {
      yield* Queue.take(queue).pipe(Effect.timeoutOption("5 seconds"));
    }
  });
`,
  "sampled.ts": `import { Effect, Queue } from "effect";
export const waits = (queue: Queue.Queue<number>, deadline: number) =>
  Effect.gen(function* () {
    const period = deadline - Date.now();
    for (;;) {
      yield* Queue.take(queue).pipe(Effect.timeoutOption(period));
    }
  });
`,
  "reset.ts": `import { Effect, Queue } from "effect";
export const waits = (queue: Queue.Queue<number>) =>
  Effect.gen(function* () {
    let period = 0;
    for (;;) {
      period = 5000;
      yield* Queue.take(queue).pipe(Effect.timeoutOption(period));
    }
  });
`,
  "deadline.ts": `import { Clock, Effect, Queue } from "effect";
export const waits = (queue: Queue.Queue<number>, deadline: number) =>
  Effect.gen(function* () {
    let spent = 0;
    for (;;) {
      const left = deadline - (yield* Clock.currentTimeMillis);
      yield* Queue.take(queue).pipe(Effect.timeoutOption(left));
      yield* Queue.take(queue).pipe(Effect.timeoutOption(deadline - spent));
      spent += 1;
    }
  });
`,
  "ticked.ts": `import { Schedule, Stream } from "effect";
export const ticks = Stream.retry(Stream.tick("1 second"), Schedule.recurs(1));
`,
  "while.ts": `import { Effect } from "effect";
export const loop = Effect.whileLoop({ while: () => true, body: () => Effect.sleep("1 second"), step: () => {} });
`,
  "retry.ts": `import { Effect, Schedule } from "effect";
export const again = Effect.fail("no").pipe(Effect.retry(Schedule.exponential("1 second")));
`,
  "stream.ts": `import { Duration, Effect, Schedule, Stream } from "effect";
export const tells = Stream.succeed(1).pipe(
  Stream.repeat(Schedule.forever.pipe(Schedule.modifyDelay(() => Effect.succeed(Duration.seconds(1))))),
);
`,
  "timeout.ts": `import { Effect, Queue } from "effect";
export const waits = (queue: Queue.Queue<number>) =>
  Effect.gen(function* () {
    yield* Queue.take(queue).pipe(Effect.timeoutOption("5 seconds"));
  }).pipe(Effect.forever);
`,
};

test("a sleeping whileLoop, a delayed retry or repeat and a timeout in a loop fail lint in a host module, not in a syncer", () =>
  runEffect(
    Effect.map(
      lint(
        Rec.fromEntries(
          Arr.flatMap(Rec.toEntries(timedRetries), ([name, text]) => [
            [`src/${name}`, text],
            [`src/syncers/${name}`, text],
          ]),
        ),
      ),
      (found) =>
        expect(
          Arr.sort(
            Arr.map(found, (one) => `${one.file}: ${one.what}`),
            Order.String,
          ),
        ).toEqual([
          "src/configured.ts: A timeout in a loop",
          "src/cron.ts: Stream.repeat with a delayed Schedule",
          "src/duration.ts: Effect.retry with a delayed Schedule",
          "src/duration.ts: Stream.repeat with a delayed Schedule",
          "src/each.ts: A timeout in a loop",
          "src/local.ts: A timeout in a loop",
          "src/named.ts: Effect.retry with a delayed Schedule",
          "src/polled.ts: A timeout in a loop",
          "src/reset.ts: A timeout in a loop",
          "src/retry.ts: Effect.retry with a delayed Schedule",
          "src/sampled.ts: A timeout in a loop",
          "src/stream.ts: Stream.repeat with a delayed Schedule",
          "src/ticked.ts: Stream.tick",
          "src/timeout.ts: A timeout in a loop",
          "src/while.ts: A sleep in a loop",
        ]),
    ),
  ));

test("Effect loops cannot repeat a sleep in a host module", () =>
  runEffect(
    Effect.map(
      lint({
        "src/engine.ts": `import { Effect } from "effect";
export const piped = Effect.sleep("1 second").pipe(Effect.forever);
export const direct = Effect.forever(Effect.sleep("1 second"));
export const generated = Effect.gen(function* () {
  yield* Effect.sleep("1 second");
}).pipe(Effect.repeat({ until: () => false }));
`,
      }),
      (found) =>
        expect(Arr.map(found, (one) => one.what)).toEqual([
          "A sleep in a loop",
          "A sleep in a loop",
          "A sleep in a loop",
        ]),
    ),
  ));
