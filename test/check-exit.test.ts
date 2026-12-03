import { expect, test } from "bun:test";
import { Config, Effect, FileSystem, Option } from "effect";
import { CheckProcesses, hostCheckProcesses } from "../src/check-processes";
import { collect } from "../src/verify";
import { runEffect } from "./support/effect";

const check = (dir: string, command: string) =>
  collect(`${dir}/evidence`, {
    run: "run-1",
    name: "exit",
    by: "collie",
    executable: "sh",
    argv: ["-c", command],
    cwd: dir,
  });

test("a supervised check reports a terminating signal separately from the same numeric exit", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-check-supervised-exit-" });
      const binary = yield* Config.option(Config.String("COLLIE_TEST_BINARY"));
      const supervisor = Option.isSome(binary)
        ? [binary.value]
        : [process.execPath, new URL("../src/main.ts", import.meta.url).pathname];
      const processes = yield* hostCheckProcesses({
        dir: `${dir}/state`,
        installation: dir,
        sweep: false,
        supervisor,
      });
      const run = (command: string) =>
        check(dir, command).pipe(Effect.provideService(CheckProcesses, processes));

      const signaled = yield* run('kill -TERM "$$"');
      expect(signaled.exit).toBe(127);
      expect(signaled.tail.stderr).toMatch(/^collie: .*sh terminated by SIGTERM\n$/);

      const exited = yield* run("exit 127");
      expect(exited.exit).toBe(127);
      expect(exited.tail.stderr).toBe("");
    }),
  ));

test("a check without a supervisor has no verdict when terminated by a signal", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-check-direct-exit-" });
      const refused = yield* check(dir, 'kill -TERM "$$"').pipe(Effect.flip);
      expect(refused.why).toContain("terminated by SIGTERM");

      const exited = yield* check(dir, "exit 143");
      expect(exited.exit).toBe(143);
    }),
  ));
