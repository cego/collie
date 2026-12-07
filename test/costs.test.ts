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

const hostOperation = (counting: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    for (const name of ["one", "two", "three", "tree/a", "tree/deeper/b"]) {
      yield* fs.makeDirectory(`${dir}/${name}/..`, { recursive: true });
      yield* fs.writeFileString(`${dir}/${name}.txt`, name);
    }
    const env = { ...process.env, COLLIE_COSTS_FILE: undefined };
    const child = Bun.spawn(["bun", `${root}test/fixtures/costs-host-op.ts`, dir], {
      stdin: "pipe",
      stdout: "pipe",
      env: counting ? { ...env, COLLIE_COSTS_FILE: `${dir}/costs` } : env,
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => child.kill()));
    const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    expect((yield* Effect.promise(() => lines.read())).value).toBe("ready\n");
    const before = counting ? countsIn(`${dir}/costs.counts`)() : null;
    yield* Effect.sync(() => {
      void child.stdin.write("go\n");
      void child.stdin.end();
    });
    const said = (yield* Effect.promise(() => lines.read())).value;
    return { before, after: counting ? countsIn(`${dir}/costs.counts`)() : null, said };
  });

test("an operation over the host's file system counts the files it reads whole, through a handle, as a stream or as a copy's source, the command it spawns and the fact it announces", () =>
  runEffect(
    Effect.map(hostOperation(true), ({ before, after }) => {
      expect(after!.files_read - before!.files_read).toBe(6);
      expect(after!.commands_spawned - before!.commands_spawned).toBe(1);
      expect(after!.moved_facts.delivery - before!.moved_facts.delivery).toBe(1);
      expect(after!.moved_facts.agent - before!.moved_facts.agent).toBe(0);
    }),
  ));

test("without COLLIE_COSTS_FILE a host operation counts nothing", () =>
  runEffect(Effect.map(hostOperation(false), ({ said }) => expect(said).toBe("null\n"))));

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
