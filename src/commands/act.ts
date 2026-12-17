import { Effect, Result, Schema } from "effect";
import { Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { ActionSchema } from "../actions";
import { actAsked } from "../lifecycle";
import { err } from "../operations";
import { STRICT } from "../toolkit";
import { cliDoor, mutating, requestIdFlag } from "./shared";

const decodeAction = Schema.decodeResult(Schema.fromJsonString(ActionSchema), STRICT);

export const act = Command.make(
  "act",
  {
    json: Argument.String("action-json"),
    why: Flag.String("why").pipe(
      Flag.withDescription("Why, in a sentence; a Manager's act keeps it in its Manager log"),
      Flag.optional,
    ),
    evidence: Flag.String("evidence").pipe(
      Flag.withDescription("What it is based on: a Run, Task, merge request or link. Repeatable"),
      Flag.atLeast(0),
    ),
    requestId: requestIdFlag,
  },
  ({ json, why, evidence, requestId }) =>
    mutating({ operation: "act", run: null, args: { action: json } }, requestId, (env, request) =>
      Effect.gen(function* () {
        const action = decodeAction(json);
        if (Result.isFailure(action)) {
          return err("invalid_input", action.failure.message);
        }
        const [done] = yield* actAsked(env, {
          door: yield* cliDoor(env),
          actions: [action.success],
          request,
          why: Option.getOrUndefined(why),
          evidence,
        });
        if (done?.state !== "applied") {
          return err("operation_failed", done?.note || "The host did not carry out the action.");
        }
        return {
          ok: true as const,
          data: done,
          human: `${done.kind}: ${done.state}${done.note ? ` — ${done.note}` : ""}`,
        };
      }),
    ),
).pipe(Command.withDescription("Carry out one board action supplied as JSON"));
