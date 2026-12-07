import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { Config, Context, Effect, FileSystem, Layer, Ref } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { PROC_ENV } from "./memory";
import { shell, whatItSaid } from "./mr";

export const HOST_SLICE = "collie.slice";
export const WORK_SLICE = "collie-work.slice";
export const WORK_WEIGHT = 20;
export const SYSTEMD_RUN_ENV = "COLLIE_SYSTEMD_RUN";

export type Placement =
  | { readonly placed: true }
  | { readonly placed: false; readonly why: string };

export interface WorkSliceApi {
  readonly placement: Effect.Effect<Placement>;
  readonly enter: (pid: number) => Effect.Effect<void>;
  readonly hostOutside: (pid: number) => Effect.Effect<Option.Option<string>>;
  readonly work: (argv: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
}

const unplaced: (why: string) => WorkSliceApi = (why) => ({
  placement: Effect.succeed({ placed: false, why }),
  enter: () => Effect.void,
  hostOutside: () => Effect.succeedNone,
  work: Effect.succeed,
});

export const WorkSlice = Context.Reference<WorkSliceApi>("collie/WorkSlice", {
  defaultValue: () => unplaced("this process did not look for a systemd user manager"),
});

// WARNING: systemd-run 254+ expands $VAR and $$ in a scope's command unless given this flag, which older ones reject and never need.
const LITERAL = "--expand-environment=no";
const LITERAL_SINCE = 254;

type Unplaced = Extract<Placement, { placed: false }>;
type Scopes = { readonly placed: true; readonly flags: ReadonlyArray<string> } | Unplaced;
const unplacedScopes = (found: Scopes): found is Unplaced => !found.placed;

export const makeWorkSlice = Effect.fn("WorkSlice.make")(function* (
  platform: NodeJS.Platform = process.platform,
) {
  const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
  const fs = yield* FileSystem.FileSystem;
  const systemdRun = yield* Config.String(SYSTEMD_RUN_ENV).pipe(
    Config.withDefault("systemd-run"),
    Effect.orDie,
  );
  const proc = yield* Config.String(PROC_ENV).pipe(Config.withDefault("/proc"), Effect.orDie);
  const run = (cmd: string, args: ReadonlyArray<string>) =>
    shell(cmd, [...args], "/").pipe(Effect.provideContext(services));
  const failed = (command: string, ran: { readonly code: number }, said: string) =>
    `\`${command}\` failed: ${said || `exit ${ran.code}`}`;
  const probe = Effect.gen(function* () {
    const version = yield* run(systemdRun, ["--version"]);
    const major = Number(/^systemd (\d+)/.exec(version.stdout)?.[1] ?? Number.NaN);
    const flags = major < LITERAL_SINCE ? [] : [LITERAL];
    const args = ["--user", "--scope", ...flags, "true"];
    const ran = yield* run(systemdRun, args);
    const found: Scopes =
      ran.code === 0
        ? { placed: true, flags }
        : {
            placed: false,
            why: failed(`systemd-run ${Arr.join(args, " ")}`, ran, whatItSaid(ran)),
          };
    return found;
  });
  const scopes = yield* Effect.cached(
    platform !== "linux"
      ? Effect.succeed<Scopes>({
          placed: false,
          why: platform === "darwin" ? "macOS has no systemd" : `${platform} has no systemd`,
        })
      : probe,
  );
  const weight = ["--user", "set-property", "--runtime", WORK_SLICE, `CPUWeight=${WORK_WEIGHT}`];
  const weigh: (flags: ReadonlyArray<string>) => Effect.Effect<Scopes> = (flags) =>
    Effect.map(run("systemctl", weight), (ran) =>
      ran.code === 0
        ? { placed: true, flags }
        : {
            placed: false,
            why: failed(`systemctl ${Arr.join(weight, " ")}`, ran, whatItSaid(ran)),
          },
    );
  const weighed = yield* Effect.cached(
    Effect.filterOrElse(scopes, unplacedScopes, (found) => weigh(found.flags)),
  );
  const hostOutside = (pid: number) => {
    const path = `${proc}/${pid}/cgroup`;
    return fs.readFileString(path).pipe(
      Effect.map((cgroup) =>
        Str.endsWith(`/${HOST_SLICE}/collie-host-${pid}.scope`)(Str.trim(cgroup))
          ? Option.none()
          : Option.some(`it runs in ${Str.trim(cgroup)}`),
      ),
      Effect.orElseSucceed(() => Option.some(`${path} could not be read`)),
    );
  };
  const entered = yield* Ref.make(Option.none<{ readonly pid: number; readonly said: string }>());
  const enter = (pid: number) =>
    Effect.flatMap(scopes, (found) =>
      !found.placed
        ? Effect.void
        : run("busctl", [
            "--user",
            "call",
            "org.freedesktop.systemd1",
            "/org/freedesktop/systemd1",
            "org.freedesktop.systemd1.Manager",
            "StartTransientUnit",
            "ssa(sv)a(sa(sv))",
            `collie-host-${pid}.scope`,
            "fail",
            "2",
            "PIDs",
            "au",
            "1",
            String(pid),
            "Slice",
            "s",
            HOST_SLICE,
            "0",
          ]).pipe(
            Effect.tap((ran) =>
              ran.code === 0
                ? Effect.void
                : Effect.logWarning(`the host stays outside ${HOST_SLICE}: ${whatItSaid(ran)}`),
            ),
            Effect.flatMap((ran) =>
              Ref.set(entered, Option.some({ pid, said: ran.code === 0 ? "" : whatItSaid(ran) })),
            ),
          ),
    );
  // WARNING: busctl may reach another bus than systemd-run, so only the host's cgroup shows it moved.
  const current = Effect.flatMap(weighed, (found) =>
    Effect.flatMap(Ref.get(entered), (host) =>
      !found.placed || Option.isNone(host)
        ? Effect.succeed(found)
        : Effect.map(hostOutside(host.value.pid), (cgroup) => {
            const now: Scopes = Option.isSome(cgroup)
              ? {
                  placed: false,
                  why: `the host, pid ${host.value.pid}, is not in its own scope in ${HOST_SLICE}: ${cgroup.value}${
                    host.value.said === "" ? "" : `: busctl said ${host.value.said}`
                  }`,
                }
              : found;
            return now;
          }),
    ),
  );
  const returned: WorkSliceApi = {
    placement: Effect.map(current, (found) => {
      const placement: Placement = found.placed ? { placed: true } : found;
      return placement;
    }),
    enter,
    hostOutside,
    work: (argv) =>
      Effect.map(current, (found) => {
        const placedArgv: ReadonlyArray<string> = found.placed
          ? [
              systemdRun,
              "--user",
              "--scope",
              "--quiet",
              ...found.flags,
              `--slice=${WORK_SLICE}`,
              "--",
              ...argv,
            ]
          : argv;
        return placedArgv;
      }),
  };
  return returned;
});

export const workSliceLayer = (platform?: NodeJS.Platform) =>
  Layer.effect(WorkSlice, makeWorkSlice(platform));
