import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import { Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { err } from "../operations";
import {
  asks,
  asksRun,
  confirmProposed,
  declineProposed,
  reconcileDelivered,
  reconcileProposed,
  steerAbout,
} from "../lifecycle";
import type { PluginEnv } from "../env";
import { mutation } from "../envelope";
import { answering, cliDoor, mutating, runIdArg, requestIdFlag } from "./shared";

export const steer = Command.make(
  "steer",
  {
    text: Argument.String("text").pipe(
      Argument.withDescription("What you want to say, in your own words"),
    ),
    target: Flag.String("target").pipe(Flag.withDescription("`run:<id>`: which Run this is about")),
    from: Flag.String("from").pipe(
      Flag.withDescription("The card this is about, so the proposal is bound to its revision"),
      Flag.optional,
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Print what Collie would propose without recording a proposal"),
      Flag.withDefault(false),
    ),
    requestId: requestIdFlag,
  },
  ({ text, target, from, dryRun, requestId }) =>
    answering((env) =>
      Effect.gen(function* () {
        const run = pipe_(target, Str.replace(/^run:/, ""));
        if (run === "") {
          return err("invalid_input", "--target is `run:<id>`.");
        }
        return yield* mutation(
          env,
          {
            operation: "steer",
            run,
            args: { runId: run, text, from: Option.getOrNull(from), dryRun },
          },
          requestId,
          (id) =>
            Effect.flatMap(cliDoor(env), (door) =>
              steerAbout(env, {
                door,
                runId: run,
                text,
                from: Option.getOrNull(from),
                dryRun,
                request: id,
              }),
            ),
        );
      }),
    ),
).pipe(Command.withDescription("Ask Collie to act on a Run; --dry-run previews without acting"));

const hashFlag = Flag.String("hash").pipe(
  Flag.withDescription("Optionally require this exact proposal content hash"),
  Flag.optional,
);

const proposalIdArg = Argument.String("proposal-id").pipe(
  Argument.withDescription("The proposal, as `steer` printed it"),
);

const hashOf = Effect.fn("Steer.hashOf")(function* (env: PluginEnv, id: string) {
  const found = yield* asks({ ...env, machine: undefined }, (client) => client.proposal({ id }));
  return (found.ok ? found.value?.content_hash : undefined) ?? "";
});

const indicesOf = (given: string) =>
  Arr.map(pipe_(given, Str.split(",")), (one) => (Str.trim(one) === "" ? Number.NaN : Number(one)));

// WARNING: each action is admitted again before it runs; the first failure stops the rest.
export const confirm = Command.make(
  "confirm",
  {
    proposalId: proposalIdArg,
    hash: hashFlag,
    option: Flag.String("option").pipe(
      Flag.withDescription("The option id you choose on a guided Escalation"),
      Flag.optional,
    ),
    words: Flag.String("words").pipe(
      Flag.withDescription("Your words to the Manager with your answer"),
      Flag.optional,
    ),
    text: Flag.String("text").pipe(
      Flag.withDescription(
        "Guidance or a Project description only: accept it in this wording instead of the proposed one",
      ),
      Flag.optional,
    ),
    skip: Flag.String("skip").pipe(
      Flag.withDescription(
        "A suggestion to move finished Linear issues only: the indices of its actions to leave as they are, as 1,3",
      ),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ proposalId, hash, text, skip, option, words, requestId }) =>
    mutating(
      {
        operation: "confirm",
        run: null,
        args: {
          proposal: proposalId,
          hash: Option.getOrNull(hash),
          text: Option.getOrNull(text),
          option: Option.getOrNull(option),
          words: Option.getOrNull(words),
          skip: Option.getOrNull(skip),
        },
      },
      requestId,
      (env, id) =>
        Effect.gen(function* () {
          const skipped = Option.match(skip, { onNone: () => [], onSome: indicesOf });
          if (!Arr.every(skipped, Number.isInteger)) {
            return err(
              "invalid_input",
              `--skip takes the indices of the actions to leave out, as 1,3, not "${Option.getOrElse(skip, () => "")}"`,
            );
          }
          return yield* confirmProposed(env, {
            door: yield* cliDoor(env),
            proposal: proposalId,
            hash: Option.isSome(hash) ? hash.value : yield* hashOf(env, proposalId),
            request: id,
            text: Option.getOrUndefined(text),
            option: Option.getOrUndefined(option),
            words: Option.getOrUndefined(words),
            skip: skipped,
          });
        }),
    ),
).pipe(Command.withDescription("Carry out a proposal, naming it and its exact contents"));

export const decline = Command.make(
  "decline",
  { proposalId: proposalIdArg, hash: hashFlag, requestId: requestIdFlag },
  ({ proposalId, hash, requestId }) =>
    mutating(
      {
        operation: "decline",
        run: null,
        args: { proposal: proposalId, hash: Option.getOrNull(hash) },
      },
      requestId,
      (env, id) =>
        Effect.gen(function* () {
          return yield* declineProposed(env, {
            door: yield* cliDoor(env),
            proposal: proposalId,
            hash: Option.isSome(hash) ? hash.value : yield* hashOf(env, proposalId),
            request: id,
          });
        }),
    ),
).pipe(Command.withDescription("Say no to a proposal, so it stops being pending"));

// WARNING: Collie never decides an unknown delivery's fate; only a human settles it.
export const runDeliveries = Command.make(
  "deliveries",
  {
    runId: runIdArg,
    reconcile: Flag.String("reconcile").pipe(
      Flag.withDescription("A delivery id to settle, for one nobody can account for"),
      Flag.optional,
    ),
    as: Flag.String("as").pipe(
      Flag.withDescription("`sent` or `not-sent`: what actually happened to it"),
      Flag.optional,
    ),
    requestId: requestIdFlag,
  },
  ({ runId, reconcile, as, requestId }) =>
    answering((env) =>
      Effect.gen(function* () {
        const read = yield* asksRun(
          env,
          runId,
          (client) => client.deliveries({ runId }),
          yield* cliDoor(env),
        );
        if (!read.ok) {
          return read;
        }
        const mine = read.value;
        if (mine === null) {
          return err("run_not_found", `No Run "${runId}".`);
        }

        const settleId = Option.getOrNull(reconcile);
        if (settleId === null) {
          return {
            ok: true as const,
            data: { deliveries: mine },
            human:
              Arr.join(
                Arr.map(mine, (e) =>
                  Str.trimEnd(
                    Arr.join(
                      [e.id, e.state, e.cause.kind, e.note ?? "", e.workflowNotice ?? ""],
                      "\t",
                    ),
                  ),
                ),
                "\n",
              ) || "Nothing has been sent to this Run's agents.",
          };
        }

        const how = Option.getOrNull(as);
        if (how !== "sent" && how !== "not-sent") {
          return err("invalid_input", "--as is `sent` or `not-sent`.");
        }
        if (!Arr.some(mine, (entry) => entry.id === settleId)) {
          return err("invalid_input", `No delivery "${settleId}" for this Run.`);
        }
        const door = yield* cliDoor(env);
        return yield* mutation(
          env,
          {
            operation: "run-deliveries-reconcile",
            run: runId,
            args: { runId, delivery: settleId, as: how },
          },
          requestId,
          (id) =>
            reconcileDelivered(env, { door, runId, delivery: settleId, as: how, request: id }),
        );
      }),
    ),
).pipe(Command.withDescription("What has been sent to a Run's agents, and settle what is unknown"));

export const proposal = Command.make("proposal").pipe(
  Command.withDescription("Settle a proposal action nobody can account for"),
  Command.withSubcommands([
    Command.make(
      "reconcile",
      {
        proposalId: proposalIdArg,
        index: Argument.String("index").pipe(
          Argument.withDescription("Which action, by its position in the proposal"),
        ),
        as: Flag.String("as").pipe(
          Flag.withDescription("`applied` or `not-applied`: what actually happened"),
        ),
        requestId: requestIdFlag,
      },
      ({ proposalId, index, as, requestId }) =>
        answering((env) =>
          Effect.gen(function* () {
            const at = Number(index);
            if (!Number.isInteger(at) || at < 0) {
              return err("invalid_input", "The index is a whole number.");
            }
            if (as !== "applied" && as !== "not-applied") {
              return err("invalid_input", "--as is `applied` or `not-applied`.");
            }
            const door = yield* cliDoor(env);
            return yield* mutation(
              env,
              {
                operation: "proposal-reconcile",
                run: null,
                args: { proposal: proposalId, index: at, as },
              },
              requestId,
              (id) =>
                reconcileProposed(env, { door, proposal: proposalId, index: at, as, request: id }),
            );
          }),
        ),
    ),
  ]),
);
