import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect, FileSystem, Schedule, Schema } from "effect";
import { buildTimes, costsTaken, countsIn } from "../src/costs";
import { parseJson } from "../src/json";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import { root } from "./support/host";

const counted = (mode: "syncer" | "plain" | "failed-build" | "derived") =>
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

test("counts include whole reads, handles, streams, copied file contents and a queued delivery", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${dir}/tree/deeper`, { recursive: true });
      for (const name of ["one", "two", "three", "tree/a", "tree/deeper/b"]) {
        yield* fs.writeFileString(`${dir}/${name}.txt`, name);
      }
      yield* fs.symlink(`${dir}/tree`, `${dir}/tree-link`);
      yield* fs.symlink(`${dir}/one.txt`, `${dir}/one-link.txt`);
      yield* fs.symlink(`${dir}/absent`, `${dir}/dangling`);
      yield* fs.makeDirectory(`${dir}/partly-copied/deeper`, { recursive: true });
      yield* fs.writeFileString(`${dir}/partly-copied/deeper/b.txt`, "kept");
      const { exitCode, stderr } = yield* exec(
        [process.execPath, `${root}test/fixtures/costs-host-op.ts`, dir],
        {
          env: { COLLIE_COSTS_FILE: `${dir}/costs` },
        },
      );
      expect(exitCode, stderr).toBe(0);
      expect(yield* fs.readLink(`${dir}/tree-link-copy`)).toBe(`${dir}/tree`);
      expect(yield* fs.readFileString(`${dir}/one-link-copy.txt`)).toBe("one");
      expect(yield* fs.readFileString(`${dir}/copied.txt`)).toBe("one");
      expect(yield* fs.readLink(`${dir}/dangling`)).toBe(`${dir}/absent`);
      expect(yield* fs.readFileString(`${dir}/partly-copied/a.txt`)).toBe("tree/a");
      expect(yield* fs.readFileString(`${dir}/partly-copied/deeper/b.txt`)).toBe("kept");
      const { files_read, moved_facts } = countsIn(`${dir}/costs.counts`)();
      expect(files_read).toBe(10);
      expect(moved_facts).toEqual({ delivery: 1, agent: 0, notice: 0, decision: 0 });
    }),
  ));

test("a counter file an older release kept with fewer counters keeps its counts and reads the new ones as nothing", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = `${yield* fs.makeTempDirectoryScoped()}/costs.counts`;
      yield* fs.writeFile(path, new Uint8Array(new BigInt64Array([5n, 6n, 7n]).buffer));
      expect(countsIn(path)()).toEqual({
        rows_read: 5,
        derivations: 6,
        wakeups: 7,
        cards_derived: 0,
        files_read: 0,
        commands_spawned: 0,
        moved_facts: { delivery: 0, agent: 0, notice: 0, decision: 0 },
      });
    }),
  ));

const wakeupsWhileBlocked = (mode: "syncer" | "plain") =>
  Effect.map(counted(mode), ({ path }) => countsIn(`${path}.counts`)().wakeups);

test("a syncer's sleep is no wake-up, read while its process is busy", () =>
  runEffect(Effect.map(wakeupsWhileBlocked("syncer"), (wakeups) => expect(wakeups).toBe(0))));

test("any other sleep is a wake-up, read while its process is busy", () =>
  runEffect(Effect.map(wakeupsWhileBlocked("plain"), (wakeups) => expect(wakeups).toBe(1))));

test("costs taken in a scope leave SQLite's reads and the timers as they were once it ends", () => {
  const { query, prepare } = Database.prototype;
  const { setTimeout: timeout, setInterval: interval } = globalThis;
  return runEffect(
    Effect.gen(function* () {
      const dir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped()),
      );
      yield* Effect.scoped(
        Effect.andThen(
          costsTaken(`${dir}/costs.counts`),
          Effect.sync(() => expect(Database.prototype.query).not.toBe(query)),
        ),
      );
      expect(Database.prototype.query).toBe(query);
      expect(Database.prototype.prepare).toBe(prepare);
      expect(globalThis.setTimeout).toBe(timeout);
      expect(globalThis.setInterval).toBe(interval);
    }),
  );
});

test("a card derived again is another derivation but the same card derived", () =>
  runEffect(
    Effect.map(counted("derived"), ({ path }) => {
      const { derivations, cards_derived } = countsIn(`${path}.counts`)();
      expect([derivations, cards_derived]).toEqual([3, 2]);
    }),
  ));

test("a board build that fails is still dumped with its end", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { path, child } = yield* counted("failed-build");
      child.kill("SIGUSR2");
      const dumped = yield* fs
        .readFileString(path)
        .pipe(Effect.retry(Schedule.spaced("10 millis")), Effect.timeout("5 seconds"));
      const { builds, at } = parseJson(
        Schema.Struct({
          at: Schema.Finite,
          builds: Schema.Array(Schema.Struct({ began: Schema.Finite, ended: Schema.Finite })),
        }),
        dumped,
      );
      expect(builds).toHaveLength(1);
      expect(builds[0]!.ended).toBeGreaterThanOrEqual(builds[0]!.began);
      expect(at).toBeGreaterThanOrEqual(builds[0]!.ended);
    }),
  ));

test("a board build counts its time inside the window ending at the dump, on its host's clock, and one still running until then", () => {
  const host = 120_000;
  expect(
    buildTimes(
      {
        at: host + 200,
        builds: [
          { began: host - 100, ended: host - 10 },
          { began: host - 20, ended: host + 30 },
          { began: host, ended: host + 50 },
          { began: host + 90, ended: host + 180 },
          { began: host + 150 },
          { began: host + 190, ended: host + 260 },
        ],
      },
      200,
    ),
  ).toEqual([50, 50, 90, 50, 10]);
});
