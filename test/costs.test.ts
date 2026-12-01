import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { buildTimes, countsIn } from "../src/costs";
import { runEffect } from "./support/effect";
import { root } from "./support/host";

const wakeupsWhileBlocked = (mode: "syncer" | "plain") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = `${yield* fs.makeTempDirectoryScoped()}/costs.counts`;
    const child = Bun.spawn(["bun", `${root}test/fixtures/costs-child.ts`, path, mode], {
      stdout: "pipe",
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => child.kill()));
    yield* Effect.promise(() => child.stdout.getReader().read());
    return countsIn(path)().wakeups;
  });

test("a syncer's sleep is no wake-up, read while its process is busy", () =>
  runEffect(Effect.map(wakeupsWhileBlocked("syncer"), (wakeups) => expect(wakeups).toBe(0))));

test("any other sleep is a wake-up, read while its process is busy", () =>
  runEffect(Effect.map(wakeupsWhileBlocked("plain"), (wakeups) => expect(wakeups).toBe(1))));

test("a board build counts its time inside the window, and one still running at its end until then", () => {
  expect(
    buildTimes(
      [
        { began: -100, ended: -10 },
        { began: -20, ended: 30 },
        { began: 0, ended: 50 },
        { began: 90, ended: 180 },
        { began: 150 },
        { began: 400, ended: 420 },
      ],
      0,
      200,
    ),
  ).toEqual([50, 50, 90, 50]);
});
