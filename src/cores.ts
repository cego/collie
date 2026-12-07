import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { Effect, FileSystem } from "effect";
import { availableParallelism } from "node:os";
import { loadDefaults } from "./config";
import { PROC_ENV } from "./memory";

export const CGROUP_ENV = "COLLIE_CGROUP";

export const THREAD_VARIABLES = [
  "GOMAXPROCS",
  "RAYON_NUM_THREADS",
  "UV_THREADPOOL_SIZE",
  "VITEST_MAX_WORKERS",
] as const;

export type CheckConcurrency = number | "auto";

const allowedCount = (status: string) => {
  const line = /^Cpus_allowed_list:\s*(\S+)\s*$/m.exec(status);
  if (line === null) {
    return null;
  }
  let count = 0;
  for (const part of Str.split(line[1]!, ",")) {
    const [from, to] = Arr.map(Str.split(part, "-"), Number);
    count += to === undefined ? 1 : to - from + 1;
  }
  return Number.isFinite(count) && count > 0 ? count : null;
};

const quotaOf = (cpuMax: string) => {
  const [quota, period] = Str.split(Str.trim(cpuMax), " ");
  const cores = Number(quota) / Number(period);
  return Number.isFinite(cores) && cores > 0 ? cores : null;
};

// WARNING: a path with .. names a cgroup outside this namespace's mount, so only the root's quota is read.
const cgroupDirs = (path: string) => {
  const parts = Arr.filter(Str.split(path, "/"), (part) => part !== "");
  if (Arr.contains(parts, "..")) {
    return [""];
  }
  return Arr.map(Arr.range(0, parts.length), (depth) =>
    depth === 0 ? "" : `/${Arr.join(parts.slice(0, depth), "/")}`,
  );
};

export const effectiveCores = Effect.fn("Cores.effective")(function* (roots: {
  readonly proc: string;
  readonly cgroup: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const read = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
  const affinity = allowedCount(yield* read(`${roots.proc}/self/status`)) ?? availableParallelism();
  const own = /^0::(\S+)$/m.exec(yield* read(`${roots.proc}/self/cgroup`));
  if (own === null) {
    return affinity;
  }
  let cores = affinity;
  for (const dir of cgroupDirs(own[1]!)) {
    const quota = quotaOf(yield* read(`${roots.cgroup}${dir}/cpu.max`));
    if (quota !== null && quota < cores) {
      cores = quota;
    }
  }
  return cores;
});

export const checkCap = (concurrency: CheckConcurrency, cores: number) =>
  concurrency === "auto" ? Math.max(1, Math.ceil(cores / 3)) : concurrency;

export const threadBudget = (cores: number, cap: number) => Math.max(2, Math.floor(cores / cap));

export const machineShare = Effect.fn("Cores.machineShare")(function* (env: {
  readonly raw: Readonly<Record<string, string | undefined>>;
  readonly userDir: string;
}) {
  const proc = env.raw[PROC_ENV];
  const cores =
    proc === undefined && process.platform !== "linux"
      ? availableParallelism()
      : yield* effectiveCores({
          proc: proc ?? "/proc",
          cgroup: env.raw[CGROUP_ENV] ?? "/sys/fs/cgroup",
        });
  const auto: CheckConcurrency = "auto";
  const concurrency = yield* loadDefaults(env.userDir).pipe(
    Effect.map((defaults) => defaults.checkConcurrency),
    Effect.orElseSucceed(() => auto),
  );
  const cap = checkCap(concurrency, cores);
  return { cores, cap, budget: threadBudget(cores, cap) };
});

export const threadEnv = (budget: number) =>
  Rec.fromEntries(Arr.map(THREAD_VARIABLES, (name) => [name, String(budget)] as const));
