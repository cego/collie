// WARNING: A Run's status is never edited: a failed Run merged by hand keeps both facts.
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Config, Effect, FileSystem, Option, Schema } from "effect";
import { expect, test } from "bun:test";
import { latest, readDispositions, recordDisposition, statusLine } from "../src/disposition";
import type { Disposition } from "../src/board-model";
import { hosted, settledRun } from "./support/hosted";
import { runEffect, suiteEnv } from "./support/effect";
import { hostRecords } from "./support/records";

const root = new URL("../", import.meta.url).pathname;
const join = (...parts: Array<string>) => pipe(Arr.join(parts, "/"), Str.replaceAll(/\/+/g, "/"));

const Envelope = Schema.fromJsonString(
  Schema.Struct({
    ok: Schema.Boolean,
    data: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.Struct({ code: Schema.String })),
  }),
);
const parseEnvelope = Schema.decodeUnknownEffect(Envelope);

const cli = Effect.fn("test.cli")(function* (args: Array<string>, env: Record<string, string>) {
  const suite = yield* suiteEnv;
  const binary = yield* Config.option(Config.String("COLLIE_TEST_BINARY"));
  const command = Option.isSome(binary)
    ? [binary.value]
    : [Bun.argv[0] ?? "bun", join(root, "src/main.ts")];
  const proc = Bun.spawn([...command, ...args], {
    cwd: root,
    env: {
      COLLIE_ROOT: root,
      PWD: root,
      ...suite,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = yield* Effect.promise(() =>
    Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
  );
  return { stdout, stderr, exit };
});

const line: (over?: Partial<Disposition>) => Disposition = (over = {}) => ({
  at: "2026-09-11T10:00:00.000Z",
  by: "mk",
  kind: "merged",
  ref: "cego/collie!43",
  note: null,
  ...over,
});

test("the CLI records a disposition and leaves the Run's status as it was", () =>
  hosted("hw-disposition-", ({ world }) =>
    Effect.gen(function* () {
      const env = {
        COLLIE_ROOT: world.install,
        COLLIE_STATE_DIR: world.state,
        COLLIE_USER_DIR: world.config,
        HOME: world.home,
      };
      const run = yield* settledRun(world, "retains");
      const failed = "failed: merge: picker";

      const empty = yield* cli(["--json", "run", "disposition", run.id], env);
      expect(empty.exit).toBe(0);
      expect(yield* parseEnvelope(empty.stdout)).toMatchObject({
        ok: true,
        data: { status: failed, disposition: null },
      });
      expect(yield* hostRecords(world.state, readDispositions(run.dir))).toEqual([]);

      const record = [
        "--json",
        "run",
        "disposition",
        run.id,
        "--as",
        "merged",
        "--ref",
        "cego/collie!43",
        "--request-id",
        "req-1",
      ];
      const recorded = yield* cli(record, env);
      expect(recorded.exit).toBe(0);
      expect(yield* parseEnvelope(recorded.stdout)).toMatchObject({
        ok: true,
        data: { status: failed, disposition: { kind: "merged", ref: "cego/collie!43" } },
      });
      expect((yield* hostRecords(world.state, readDispositions(run.dir))).length).toBe(1);

      const replay = yield* cli(record, env);
      expect(replay.exit).toBe(0);
      expect(yield* parseEnvelope(replay.stdout)).toMatchObject({ ok: true });
      expect((yield* hostRecords(world.state, readDispositions(run.dir))).length).toBe(1);

      expect(
        yield* parseEnvelope((yield* cli(["--json", "run", "disposition", run.id], env)).stdout),
      ).toMatchObject({ ok: true, data: { status: failed } });

      const shown = yield* cli(["run", "show", run.id], env);
      expect(shown.exit).toBe(0);
      expect(shown.stdout).toContain(`${failed} · merged cego/collie!43`);
    }),
  ));

test("a correction is a new line, so what people believed before is still there", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "hw-disposition-" });

      yield* recordDisposition(dir, line({ kind: "abandoned", ref: "", note: "dropped" }));
      yield* recordDisposition(dir, line({ at: "2026-09-12T08:00:00.000Z", by: "mk" }));

      const lines = yield* readDispositions(dir);
      expect(Arr.map(lines, (l) => l.kind)).toEqual(["abandoned", "merged"]);
      expect(latest(lines)?.ref).toBe("cego/collie!43");
      expect(statusLine("failed", lines[0]!)).toBe("failed · abandoned by mk");
    }),
  ));

test("a superseded line naming the Run it would be recorded on is refused, and a free-text one is not", () =>
  hosted("hw-disposition-self-", ({ world }) =>
    Effect.gen(function* () {
      const env = {
        COLLIE_ROOT: world.install,
        COLLIE_STATE_DIR: world.state,
        COLLIE_USER_DIR: world.config,
        HOME: world.home,
      };
      const run = yield* settledRun(world, "retains");
      const supersede = (ref: string) =>
        cli(["--json", "run", "disposition", run.id, "--as", "superseded", "--ref", ref], env);

      const refused = yield* supersede(`${run.id}; restarted clean`);
      expect(refused.exit).toBe(2);
      expect(yield* parseEnvelope(refused.stdout)).toMatchObject({
        ok: false,
        error: { code: "invalid_input" },
      });
      expect(yield* hostRecords(world.state, readDispositions(run.dir))).toEqual([]);

      const taken = yield* supersede("restarted clean");
      expect(taken.exit).toBe(0);
      expect(
        Arr.map(yield* hostRecords(world.state, readDispositions(run.dir)), (one) => one.ref),
      ).toEqual(["restarted clean"]);
    }),
  ));

test("a Run nobody recorded a disposition for reads exactly as it always did", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "hw-disposition-" });
      expect(yield* readDispositions(dir)).toEqual([]);
      expect(statusLine("done", latest(yield* readDispositions(dir)))).toBe("done");
    }),
  ));

test("superseded and merged accept external replacement MR refs without rerouting or refusing", () =>
  hosted("hw-disposition-external-mr-", ({ world }) =>
    Effect.gen(function* () {
      const env = {
        COLLIE_ROOT: world.install,
        COLLIE_STATE_DIR: world.state,
        COLLIE_USER_DIR: world.config,
        HOME: world.home,
      };
      const run = yield* settledRun(world, "retains");
      const superseded = yield* cli(
        [
          "--json",
          "run",
          "disposition",
          run.id,
          "--as",
          "superseded",
          "--ref",
          "cego/other!99",
          "--request-id",
          "req-sup-ext",
        ],
        env,
      );
      expect(superseded.exit).toBe(0);
      expect(yield* parseEnvelope(superseded.stdout)).toMatchObject({
        ok: true,
        data: { disposition: { kind: "superseded", ref: "cego/other!99" } },
      });
      const merged = yield* cli(
        [
          "--json",
          "run",
          "disposition",
          run.id,
          "--as",
          "merged",
          "--ref",
          "cego/other!100",
          "--request-id",
          "req-merge-ext",
        ],
        env,
      );
      expect(merged.exit).toBe(0);
      expect(yield* parseEnvelope(merged.stdout)).toMatchObject({
        ok: true,
        data: { disposition: { kind: "merged", ref: "cego/other!100" } },
      });
      expect(
        Arr.map(yield* hostRecords(world.state, readDispositions(run.dir)), (one) => [
          one.kind,
          one.ref,
        ]),
      ).toEqual([
        ["superseded", "cego/other!99"],
        ["merged", "cego/other!100"],
      ]);
    }),
  ));
