import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Option from "effect/Option";
import { expect, spyOn, test } from "bun:test";
import { Effect, FileSystem, Path } from "effect";
import { runEffect } from "./support/effect";
import { collie, proves } from "./support/world";
import { marked } from "./support/sweep";
import { root, stopHost, until } from "./support/host";
import { stopLeftover } from "./support/running";
import { platformLayer } from "../src/platform";

test("an isolated world runs the suite's executable and carries its process lifetime and stop grace", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-world-command-" });
      const binary = `${dir}/collie`;
      yield* fs.writeFileString(
        binary,
        `#!/bin/sh
printf '{"ok":true,"data":{"root":"%s","pid":"%s","grace":"%s","forge":"%s"}}\\n' "$COLLIE_TEST_ROOT" "$COLLIE_HOST_WATCH_PID" "$COLLIE_HOST_STOP_GRACE" "$COLLIE_TEST_FAKE_FORGE"
`,
        { mode: 0o755 },
      );
      const before = Bun.env.COLLIE_TEST_BINARY;
      Bun.env.COLLIE_TEST_BINARY = binary;
      try {
        yield* Effect.promise(() =>
          proves(
            "collie-world-",
            (world) =>
              Effect.gen(function* () {
                const ran = yield* collie(world, ["test-fixture"]);
                expect(ran.exit).toBe(0);
                expect(ran.envelope).toEqual({
                  ok: true,
                  data: {
                    root: Bun.env.COLLIE_TEST_ROOT,
                    pid: Bun.env.COLLIE_HOST_WATCH_PID,
                    grace: Bun.env.COLLIE_HOST_STOP_GRACE,
                    forge: Bun.env.COLLIE_TEST_FAKE_FORGE ?? "",
                  },
                });
              }),
            [],
          ),
        );
      } finally {
        if (before === undefined) {
          delete Bun.env.COLLIE_TEST_BINARY;
        } else {
          Bun.env.COLLIE_TEST_BINARY = before;
        }
      }
    }).pipe(Effect.scoped),
  ));

test("world cleanup waits for a host to exit after it gives back its lock", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-world-stop-" });
      const lock = `${dir}/host.lock`;
      const last = `${dir}/last-write`;
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `process.on("SIGTERM", async () => {
            await Bun.file(Bun.argv[1]).delete();
            await Bun.sleep(100);
            await Bun.write(Bun.argv[2], "finished");
            process.exit(0);
          });
          await Bun.write(Bun.argv[1], JSON.stringify({ pid: process.pid, start: null }));
          setInterval(() => {}, 1000);`,
          lock,
          last,
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* Effect.try(() => child.kill()).pipe(Effect.ignore);
          yield* Effect.promise(() => child.exited);
        }),
      );
      yield* until(() => fs.exists(lock).pipe(Effect.orDie), Boolean);
      yield* stopHost(dir);
      expect(yield* fs.exists(last)).toBe(true);
      expect(yield* Effect.promise(() => child.exited)).toBe(0);
    }).pipe(Effect.scoped),
  ));

// WARNING: the process markers read Linux /proc; the other world proofs are portable.
test.skipIf(process.platform !== "linux")(
  "world cleanup waits for its surviving command before removing the directory",
  () => {
    let child: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
    let other: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
    return runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const state = yield* Effect.promise(() =>
          proves(
            "collie-world-child-",
            (world) =>
              Effect.sync(() => {
                child = Bun.spawn(
                  [
                    process.execPath,
                    "-e",
                    'await Bun.sleep(100); await Bun.write(Bun.argv[1], "finished");',
                    `${world.state}/last-write`,
                  ],
                  {
                    env: { ...process.env, COLLIE_STATE_DIR: undefined },
                    stdin: "ignore",
                    stdout: "ignore",
                    stderr: "ignore",
                  },
                );
                other = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000);"], {
                  env: {
                    ...process.env,
                    HC_SOCKET: `${path.dirname(world.state)}/other-core.sock`,
                  },
                  stdin: "ignore",
                  stdout: "ignore",
                  stderr: "ignore",
                });
                return world.state;
              }),
            [],
          ),
        );
        const finished = child;
        expect(yield* Effect.promise(() => finished?.exited ?? Promise.resolve(null))).toBe(0);
        expect(other?.exitCode).toBeNull();
        expect(
          yield* fs.exists(
            pipe_(
              state,
              Str.slice(
                0,
                Option.getOrElse(pipe_(state, Str.lastIndexOf("/")), () => -1),
              ),
            ),
          ),
        ).toBe(false);
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            for (const pending of [child, other]) {
              if (pending === undefined) {
                continue;
              }
              yield* Effect.try(() => pending.kill()).pipe(Effect.ignore);
              yield* Effect.promise(() => pending.exited);
            }
          }),
        ),
      ),
    );
  },
);

// WARNING: run outside runEffect: stopping what is left would stop this test's own run too.
test("a world still running when its test ends is stopped, and gives back the environment it set", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const before = Bun.env.HC_SOCKET;
      const started = Promise.withResolvers<{ readonly dir: string; readonly socket: string }>();
      const left = proves(
        "collie-world-left-",
        (world) =>
          Effect.sync(() =>
            started.resolve({ dir: path.dirname(world.state), socket: Bun.env.HC_SOCKET ?? "" }),
          ).pipe(Effect.andThen(Effect.never)),
        [],
      );
      const { dir, socket } = yield* Effect.promise(() => started.promise);
      expect(socket).toBe(path.join(dir, "hc.sock"));
      yield* Effect.promise(stopLeftover);
      expect(
        yield* Effect.promise(() =>
          left.then(
            () => "finished",
            () => "stopped",
          ),
        ),
      ).toBe("stopped");
      expect(Bun.env.HC_SOCKET).toBe(before);
      expect(yield* fs.exists(dir)).toBe(false);
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a world stopped at its test's end says the end of its host's log", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const said = spyOn(console, "error");
      yield* Effect.addFinalizer(() => Effect.sync(() => said.mockRestore()));
      const started = Promise.withResolvers<void>();
      const left = proves(
        "collie-world-log-",
        (world) =>
          FileSystem.FileSystem.pipe(
            Effect.flatMap((fs) =>
              fs.writeFileString(`${world.state}/host.log`, "the host's last word\n"),
            ),
            Effect.orDie,
            Effect.andThen(Effect.sync(() => started.resolve())),
            Effect.andThen(Effect.never),
          ),
        [],
      );
      yield* Effect.promise(() => started.promise);
      yield* Effect.promise(stopLeftover);
      yield* Effect.promise(() =>
        left.then(
          () => undefined,
          () => undefined,
        ),
      );
      expect(
        Arr.join(
          Arr.map(said.mock.calls, (call) => Arr.join(call, " ")),
          "\n",
        ),
      ).toContain("the host's last word");
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

// WARNING: the process markers read Linux /proc.
test.skipIf(process.platform !== "linux")(
  "a host started just before a world ends has ended first, and leaves nothing behind",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const state = yield* Effect.promise(() =>
          proves(
            "collie-world-starting-",
            (world) =>
              Effect.sync(() => {
                Bun.spawn([process.execPath, `${root}src/main.ts`, "host", "--dir", world.state], {
                  env: { ...process.env, COLLIE_STATE_DIR: world.state },
                  stdin: "ignore",
                  stdout: "ignore",
                  stderr: "ignore",
                });
                return world.state;
              }),
            [],
          ),
        );
        expect(marked(Bun.env.COLLIE_TEST_ROOT ?? "", { COLLIE_STATE_DIR: state })).toEqual([]);
        expect(yield* fs.exists(path.dirname(state))).toBe(false);
      }),
    ),
);
