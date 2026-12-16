import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Cause, Console, Effect, FileSystem, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { bundleNameOf, notarizeArgs, packageInstaller } from "./bundle";

const TAR_OWNER = ["--uid=0", "--gid=0"];

const run = Effect.fn("notarize.run")(function* (command: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      extendEnv: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    }),
  );
  const [exitCode, stderr] = yield* Effect.all(
    [child.exitCode, child.stderr.pipe(Stream.decodeText(), Stream.mkString)],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    return yield* new Cause.UnknownError(exitCode, `${command} failed: ${stderr}`);
  }
}, Effect.scoped);

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const archive = Bun.argv[2];
  const out = Bun.argv[3];
  if (archive === undefined || out === undefined) {
    return yield* new Cause.UnknownError(2, "usage: notarize-release.ts <archive.tar.zst> <out>");
  }
  const arch = process.arch;
  const build = path.join(out, "build", `macos-${arch}`);
  const artifacts = path.join(out, "artifacts");
  const work = path.join(out, "work");
  const name = bundleNameOf("macos");
  const app = path.join(build, name);
  yield* fs.makeDirectory(build, { recursive: true });
  yield* fs.makeDirectory(artifacts, { recursive: true });
  yield* fs.makeDirectory(work, { recursive: true });

  const inputTar = path.join(work, "input.tar");
  yield* fs.writeFile(inputTar, Bun.zstdDecompressSync(yield* fs.readFile(archive)));
  yield* run("tar", ["-xf", inputTar, "-C", build]);

  const zip = path.join(work, "Collie.zip");
  const args = notarizeArgs(process.env, zip);
  if (args === null) {
    return yield* new Cause.UnknownError(1, "Apple notarization credentials are not configured");
  }
  yield* run("ditto", ["-c", "-k", "--keepParent", app, zip]);
  yield* run("xcrun", args);
  yield* run("xcrun", ["stapler", "staple", app]);

  const prefix = `stable-macos-${arch}`;
  const outTar = path.join(artifacts, `${prefix}.tar`);
  const file = `${prefix}-collie-desktop.app.tar.zst`;
  yield* run("tar", ["--format=ustar", ...TAR_OWNER, "-cf", outTar, "-C", build, name]);
  yield* fs.writeFile(path.join(artifacts, file), Bun.zstdCompressSync(yield* fs.readFile(outTar)));
  yield* fs.remove(outTar);

  yield* packageInstaller(out, "macos", arch);
  yield* fs.remove(work, { recursive: true });
  yield* Console.log(`notarized and repackaged ${name} under ${out}`);
});

if (import.meta.main) {
  BunRuntime.runMain(
    program.pipe(
      Effect.tapCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => Console.error(Cause.pretty(cause)),
      ),
      Effect.provide(BunServices.layer),
    ),
    { disableErrorReporting: true },
  );
}
