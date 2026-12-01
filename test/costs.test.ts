import { expect, test } from "bun:test";
import { Effect, FileSystem, Schedule, Schema } from "effect";
import { buildTimes, countsIn } from "../src/costs";
import { parseJson } from "../src/json";
import { runEffect } from "./support/effect";
import { root } from "./support/host";

const counted = (mode: "syncer" | "plain" | "failed-build") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = `${yield* fs.makeTempDirectoryScoped()}/costs`;
    const child = Bun.spawn(
      ["bun", `${root}test/fixtures/costs-child.ts`, `${path}.counts`, mode],
      {
        stdout: "pipe",
        env: { ...process.env, COLLIE_COSTS_FILE: path },
      },
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => child.kill()));
    const said = yield* Effect.promise(() => child.stdout.getReader().read());
    expect(new TextDecoder().decode(said.value)).toBe("counted\n");
    return { path, child };
  });

const wakeupsWhileBlocked = (mode: "syncer" | "plain") =>
  Effect.map(counted(mode), ({ path }) => countsIn(`${path}.counts`)().wakeups);

test("a syncer's sleep is no wake-up, read while its process is busy", () =>
  runEffect(Effect.map(wakeupsWhileBlocked("syncer"), (wakeups) => expect(wakeups).toBe(0))));

test("any other sleep is a wake-up, read while its process is busy", () =>
  runEffect(Effect.map(wakeupsWhileBlocked("plain"), (wakeups) => expect(wakeups).toBe(1))));

test("a board build that fails is still dumped with its end", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { path, child } = yield* counted("failed-build");
      child.kill("SIGUSR2");
      const dumped = yield* fs
        .readFileString(path)
        .pipe(Effect.retry(Schedule.spaced("10 millis")), Effect.timeout("5 seconds"));
      const { builds } = parseJson(
        Schema.Struct({
          builds: Schema.Array(Schema.Struct({ began: Schema.Finite, ended: Schema.Finite })),
        }),
        dumped,
      );
      expect(builds).toHaveLength(1);
      expect(builds[0]!.ended).toBeGreaterThanOrEqual(builds[0]!.began);
    }),
  ));

test("a board build counts its time inside the window, and one still running at its end until then", () => {
  expect(
    buildTimes(
      [
        { began: -100, ended: -10 },
        { began: -20, ended: 30 },
        { began: 0, ended: 50 },
        { began: 90, ended: 180 },
        { began: 150 },
        { began: 190, ended: 260 },
        { began: 400, ended: 420 },
      ],
      0,
      200,
    ),
  ).toEqual([50, 50, 90, 50, 10]);
});
