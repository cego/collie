import * as Arr from "effect/Array";
import { Config, Context, Effect, Layer } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { shell, whatItSaid } from "./mr";

export const HOST_SLICE = "collie.slice";
export const WORK_SLICE = "collie-work.slice";
export const WORK_WEIGHT = 20;
// WARNING: systemd enables the cpu controller below a slice only for a child with a CPU setting; without it every process in the work slice competes alone.
const SCOPE_WEIGHT = "--property=CPUWeight=100";
export const SYSTEMD_RUN_ENV = "COLLIE_SYSTEMD_RUN";

export type Placement =
  | { readonly placed: true }
  | { readonly placed: false; readonly why: string };

export interface WorkSliceApi {
  readonly placement: Effect.Effect<Placement>;
  readonly enter: (pid: number) => Effect.Effect<void>;
  readonly work: (argv: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
}

const unplaced: (why: string) => WorkSliceApi = (why) => ({
  placement: Effect.succeed({ placed: false, why }),
  enter: () => Effect.void,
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
  const systemdRun = yield* Config.String(SYSTEMD_RUN_ENV).pipe(
    Config.withDefault("systemd-run"),
    Effect.orDie,
  );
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
            Effect.flatMap((ran) =>
              ran.code === 0
                ? Effect.void
                : Effect.logWarning(`the host stays outside ${HOST_SLICE}: ${whatItSaid(ran)}`),
            ),
          ),
    );
  const returned: WorkSliceApi = {
    placement: Effect.map(weighed, (found) => {
      const placement: Placement = found.placed ? { placed: true } : found;
      return placement;
    }),
    enter,
    work: (argv) =>
      Effect.map(weighed, (found) => {
        const placedArgv: ReadonlyArray<string> = found.placed
          ? [
              systemdRun,
              "--user",
              "--scope",
              "--quiet",
              ...found.flags,
              `--slice=${WORK_SLICE}`,
              SCOPE_WEIGHT,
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
