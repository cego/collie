import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { Effect, FileSystem } from "effect";
import { availableParallelism, loadavg } from "node:os";
import { FALLBACK_DEFAULTS, loadDefaults } from "./config";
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

const capacity = (quota: number, period = 1) => ({ quota, period, cores: quota / period });

const quotaOf = (cpuMax: string) => {
  const [quota, period = 0] = Arr.map(Str.split(Str.trim(cpuMax), " "), Number);
  return Number.isSafeInteger(quota) && quota > 0 && Number.isSafeInteger(period) && period > 0
    ? capacity(quota, period)
    : null;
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
  let limit = capacity(affinity);
  const own = /^0::(.+)$/m.exec(yield* read(`${roots.proc}/self/cgroup`));
  if (own === null) {
    return limit;
  }
  for (const dir of cgroupDirs(own[1]!)) {
    const next = quotaOf(yield* read(`${roots.cgroup}${dir}/cpu.max`));
    if (next !== null && next.quota * limit.period < limit.quota * next.period) {
      limit = next;
    }
  }
  return limit;
});

export const checkCap = (concurrency: CheckConcurrency, cores: number) =>
  concurrency === "auto" ? Math.max(1, Math.ceil(cores / 3)) : concurrency;

export const threadBudget = (cores: number, cap: number) => Math.max(2, Math.floor(cores / cap));

export const machineShare = Effect.fn("Cores.machineShare")(function* (env: {
  readonly raw: Readonly<Record<string, string | undefined>>;
  readonly userDir: string;
}) {
  const proc = env.raw[PROC_ENV];
  const limit =
    proc === undefined && process.platform !== "linux"
      ? capacity(availableParallelism())
      : yield* effectiveCores({
          proc: proc ?? "/proc",
          cgroup: env.raw[CGROUP_ENV] ?? "/sys/fs/cgroup",
        });
  const { checkConcurrency, cpuHold } = yield* loadDefaults(env.userDir).pipe(
    Effect.orElseSucceed(() => FALLBACK_DEFAULTS),
  );
  const cap = checkCap(checkConcurrency, limit.cores);
  return { ...limit, cap, cpuHold, budget: threadBudget(limit.cores, cap) };
});

export const loadOne = Effect.fn("Cores.loadOne")(function* (proc: string | undefined) {
  if (!proc) {
    return loadavg()[0] ?? 0;
  }
  return yield* (yield* FileSystem.FileSystem).readFileString(`${proc}/loadavg`).pipe(
    Effect.map((line) => Number(Str.split(line, " ")[0])),
    Effect.orElseSucceed(() => 0),
  );
});

export const threadEnv = (budget: number) =>
  Rec.fromEntries(Arr.map(THREAD_VARIABLES, (name) => [name, String(budget)] as const));
