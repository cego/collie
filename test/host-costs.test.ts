import { expect, test } from "bun:test";
import { Config, Effect, FileSystem, Schema } from "effect";
import { parseJson } from "../src/json";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";

const shellWithHook = (enabled: boolean) =>
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const ran = yield* exec(
      [process.execPath, `${import.meta.dir}/fixtures/host-costs.fixture.ts`],
      {
        env: {
          HOME: dir,
          PATH: yield* Config.String("PATH"),
          SHELL: "/bin/sh",
          COLLIE_COSTS_FILE: enabled ? `${dir}/costs` : undefined,
        },
      },
    );
    if (ran.exitCode !== 0) {
      throw new Error(ran.stderr);
    }
    return parseJson(Schema.Json, ran.stdout);
  });

test("one host shell request counts its audit file, command and hook notice exactly", () =>
  runEffect(
    Effect.map(shellWithHook(true), (reading) => {
      expect(reading).toEqual({
        exitCode: 0,
        counted: {
          files: 1,
          commands: 1,
          moved: { delivery: 0, agent: 0, notice: 1, decision: 0 },
          normalWriteNotices: 0,
        },
      });
    }),
  ));

test("the same host operation counts nothing without COLLIE_COSTS_FILE", () =>
  runEffect(
    Effect.map(shellWithHook(false), (reading) => {
      expect(reading).toEqual({ exitCode: 0, counted: null });
    }),
  ));
