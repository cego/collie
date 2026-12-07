import { Effect, Option } from "effect";
import * as Str from "effect/String";
import { Command, Flag } from "effect/cli";
import { serve } from "../host";
import { profileHost, restartHostAt } from "../lifecycle";
import { rollbackAt } from "../records-import";
import { err } from "../operations";
import { printResult } from "../envelope";
import { answering, root } from "./shared";

const restart = Command.make(
  "restart",
  {
    dir: Flag.String("dir").pipe(
      Flag.withDescription("The state directory whose host to replace; this install's by default"),
      Flag.optional,
    ),
  },
  (flags) => answering((env) => restartHostAt(Option.getOrElse(flags.dir, () => env.stateDir))),
).pipe(
  Command.withDescription(
    "Stop the host that owns the state directory and start this install's, waiting until it answers",
  ),
);

const millisOf = (given: string) => {
  const read = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(Str.trim(given));
  return read === null
    ? null
    : Number(read[1]) * (read[2] === "ms" ? 1 : read[2] === "m" ? 60_000 : 1000);
};

const profile = Command.make(
  "profile",
  {
    for: Flag.String("for").pipe(
      Flag.withDescription("How long to sample, such as 90s, 5m or 500ms; at most 10m"),
      Flag.withDefault("60s"),
    ),
    top: Flag.Int("top").pipe(
      Flag.withDescription("How many functions to rank"),
      Flag.withDefault(20),
    ),
  },
  (flags) =>
    answering((env) => {
      const forMs = millisOf(flags.for);
      return forMs === null
        ? Effect.succeed(
            err(
              "invalid_input",
              `--for takes a duration such as 90s, 5m or 500ms, not "${flags.for}".`,
            ),
          )
        : profileHost(env, { forMs, top: flags.top });
    }),
).pipe(
  Command.withDescription(
    "Sample the running host's CPU for a window and rank its functions by self time",
  ),
);

const rollback = Command.make(
  "rollback",
  {
    dir: Flag.String("dir").pipe(
      Flag.withDescription(
        "The state directory whose records to write back; this install's by default",
      ),
      Flag.optional,
    ),
  },
  (flags) =>
    answering((env) => {
      const dir = Option.getOrElse(flags.dir, () => env.stateDir);
      return rollbackAt(dir).pipe(
        Effect.map((done) =>
          done === "owned"
            ? err("invalid_state", `A host owns ${dir}; stop it before rolling its records back.`)
            : done === "rolled-back" || done === "not-migrated"
              ? {
                  ok: true as const,
                  data: { dir, done },
                  human:
                    done === "rolled-back"
                      ? `Wrote ${dir}'s Run records back to their files for an older build.`
                      : `${dir}'s Run records were never moved into its database.`,
                }
              : err(
                  "invalid_state",
                  `${dir} has a later build's migration ${done.later}; roll that build back first.`,
                ),
        ),
      );
    }),
).pipe(
  Command.withDescription(
    "Write a stopped host's Run records back to the files an older build reads, for a downgrade",
  ),
);

export const host = Command.make(
  "host",
  {
    dir: Flag.String("dir").pipe(
      Flag.withDescription("The state directory this host owns: its SQLite, socket and lock"),
      Flag.optional,
    ),
  },
  (flags) =>
    Effect.gen(function* () {
      if (Option.isSome(flags.dir)) {
        return yield* serve(flags.dir.value).pipe(Effect.scoped);
      }
      const global = yield* root;
      yield* printResult(
        err("invalid_input", "collie host needs --dir, or `restart`."),
        global.json,
      );
    }),
).pipe(
  Command.withDescription(
    "Run the local workflow host for a state directory (started for you when a client needs one)",
  ),
  Command.withSubcommands([restart, profile, rollback]),
);
