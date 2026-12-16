import * as Rec from "effect/Record";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { availableParallelism } from "node:os";
import { checksHeld } from "../src/check-slot";
import type { CheckSlot } from "../src/check-slot";
import { checkCap, effectiveCores, threadBudget } from "../src/cores";
import { parseSetting } from "../src/settings";
import { runEffect } from "./support/effect";

const machine = (opts: {
  readonly allowed?: string;
  readonly cgroup?: string;
  readonly cpuMax?: Readonly<Record<string, string>>;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-cores-" });
    const proc = `${root}/proc`;
    const cgroup = `${root}/cgroup`;
    yield* fs.makeDirectory(`${proc}/self`, { recursive: true });
    yield* fs.writeFileString(
      `${proc}/self/status`,
      `Name:\tcollie\n${opts.allowed === undefined ? "" : `Cpus_allowed_list:\t${opts.allowed}\n`}Threads:\t9\n`,
    );
    yield* fs.writeFileString(`${proc}/self/cgroup`, `0::${opts.cgroup ?? "/a/b/c"}\n`);
    for (const [dir, quota] of Rec.toEntries(opts.cpuMax ?? {})) {
      yield* fs.makeDirectory(`${cgroup}${dir}`, { recursive: true });
      yield* fs.writeFileString(`${cgroup}${dir}/cpu.max`, `${quota}\n`);
    }
    return (yield* effectiveCores({ proc, cgroup })).cores;
  }).pipe(Effect.scoped);

const unlimited = { "/a": "max 100000", "/a/b": "max 100000", "/a/b/c": "max 100000" };

test("effective cores are the CPUs the host's affinity allows, where no cgroup limits them", () =>
  runEffect(
    Effect.gen(function* () {
      expect(yield* machine({ allowed: "0-23", cpuMax: unlimited })).toBe(24);
      expect(yield* machine({ allowed: "0-3,8-11", cpuMax: unlimited })).toBe(8);
    }),
  ));

test("effective cores are lowered to the lowest cpu.max quota of the host's cgroup and every one above it", () =>
  runEffect(
    Effect.gen(function* () {
      expect(
        yield* machine({
          allowed: "0-23",
          cpuMax: { "/a": "400000 100000", "/a/b": "800000 100000", "/a/b/c": "max 100000" },
        }),
      ).toBe(4);
      expect(
        yield* machine({ allowed: "0-23", cpuMax: { ...unlimited, "/a/b/c": "150000 100000" } }),
      ).toBe(1.5);
    }),
  ));

test("a cgroup whose name holds a space still lowers the cores to its quota", () =>
  runEffect(
    Effect.gen(function* () {
      expect(
        yield* machine({
          allowed: "0-23",
          cgroup: "/work load",
          cpuMax: { "": "max 100000", "/work load": "400000 100000" },
        }),
      ).toBe(4);
    }),
  ));

test("a cgroup path holding .. reads only the root's cpu.max", () =>
  runEffect(
    Effect.gen(function* () {
      expect(
        yield* machine({
          allowed: "0-23",
          cgroup: "/../a",
          cpuMax: { "": "600000 100000", "/a": "100000 100000" },
        }),
      ).toBe(6);
    }),
  ));

test("with no affinity line, effective cores are the runtime's available parallelism", () =>
  runEffect(
    Effect.gen(function* () {
      expect(yield* machine({ cpuMax: unlimited })).toBe(availableParallelism());
    }),
  ));

test("auto caps Checks at one per 3 effective cores, rounded up, and each gets at least 2 threads", () => {
  expect([checkCap("auto", 24), threadBudget(24, checkCap("auto", 24))]).toEqual([8, 3]);
  expect([checkCap("auto", 4), threadBudget(4, checkCap("auto", 4))]).toEqual([2, 2]);
  expect([checkCap("auto", 1.5), threadBudget(1.5, checkCap("auto", 1.5))]).toEqual([1, 2]);
});

test("a check_concurrency of the Machine's own is the cap, and the budget follows it", () => {
  expect([checkCap(5, 24), threadBudget(24, checkCap(5, 24))]).toEqual([5, 4]);
});

test("a Check's budget divides the effective cores among the Checks holding a slot as it starts, and never falls below 2", () => {
  const slot = (recorded: string | null) => {
    const made: CheckSlot = { recorded, admit: null };
    return made;
  };
  const mine = slot(null);
  const rows = new Set(["running-a", "running-b"]);
  const taken = new Set([slot("running-a"), mine]);
  expect(checksHeld(new Set(), new Set([mine]), mine)).toBe(1);
  expect(checksHeld(rows, taken, mine)).toBe(3);
  expect(checksHeld(rows, taken, null)).toBe(4);
  expect(threadBudget(24, checksHeld(rows, taken, mine))).toBe(8);
  expect(threadBudget(1.5, checksHeld(new Set(), new Set([mine]), mine))).toBe(2);
  expect(threadBudget(4, checksHeld(rows, taken, mine))).toBe(2);
});

test("check_concurrency takes auto or a whole number of at least 1", () => {
  expect(parseSetting("check_concurrency", "auto")).toEqual({ value: "auto" });
  expect(parseSetting("check_concurrency", "5")).toEqual({ value: 5 });
  for (const typed of ["0", "-1", "2.5"]) {
    expect(parseSetting("check_concurrency", typed)).toHaveProperty("refused");
  }
});
