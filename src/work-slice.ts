import * as Arr from "effect/Array";
import { Config, Context, Effect, Layer } from "effect";
import type { ChildProcessSpawner } from "effect/process";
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
  readonly host: (argv: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
  readonly work: (argv: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>;
}

const unplaced: (why: string) => WorkSliceApi = (why) => ({
  placement: Effect.succeed({ placed: false, why }),
  host: Effect.succeed,
  work: Effect.succeed,
});

export const WorkSlice = Context.Reference<WorkSliceApi>("collie/WorkSlice", {
  defaultValue: () => unplaced("this process did not look for a systemd user manager"),
});

// WARNING: newer systemd-run expands $VAR and $$ in a scope's command by default.
const PROBE = ["--user", "--scope", "--expand-environment=no", "true"];

export const makeWorkSlice = Effect.fn("WorkSlice.make")(function* (
  platform: NodeJS.Platform = process.platform,
) {
  const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
  const systemdRun = yield* Config.String(SYSTEMD_RUN_ENV).pipe(
    Config.withDefault("systemd-run"),
    Effect.orDie,
  );
  const run = (cmd: string, args: Array<string>) =>
    shell(cmd, args, "/").pipe(Effect.provideContext(services));
  const probed: Effect.Effect<Placement> =
    platform !== "linux"
      ? Effect.succeed({
          placed: false,
          why: platform === "darwin" ? "macOS has no systemd" : `${platform} has no systemd`,
        })
      : Effect.map(run(systemdRun, PROBE), (ran) =>
          ran.code === 0
            ? { placed: true }
            : {
                placed: false,
                why: `\`systemd-run ${Arr.join(PROBE, " ")}\` failed: ${whatItSaid(ran) || `exit ${ran.code}`}`,
              },
        );
  const placement = yield* Effect.cached(probed);
  const weighed = yield* Effect.cached(
    Effect.tap(placement, (placed) =>
      !placed.placed
        ? Effect.void
        : run("systemctl", [
            "--user",
            "set-property",
            "--runtime",
            WORK_SLICE,
            `CPUWeight=${WORK_WEIGHT}`,
          ]).pipe(
            Effect.flatMap((ran) =>
              ran.code === 0
                ? Effect.void
                : Effect.logWarning(`${WORK_SLICE} keeps its weight: ${whatItSaid(ran)}`),
            ),
          ),
    ),
  );
  const within =
    (slice: string, placed: Effect.Effect<Placement>) => (argv: ReadonlyArray<string>) =>
      Effect.map(placed, (where) => {
        const placedArgv: ReadonlyArray<string> = where.placed
          ? [
              systemdRun,
              "--user",
              "--scope",
              "--quiet",
              "--expand-environment=no",
              `--slice=${slice}`,
              "--",
              ...argv,
            ]
          : argv;
        return placedArgv;
      });
  const returned: WorkSliceApi = {
    placement,
    host: within(HOST_SLICE, placement),
    work: within(WORK_SLICE, weighed),
  };
  return returned;
});

export const workSliceLayer = (platform?: NodeJS.Platform) =>
  Layer.effect(WorkSlice, makeWorkSlice(platform));
