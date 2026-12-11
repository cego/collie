import { Effect, Result, Schema } from "effect";
import { Argument, Command } from "effect/cli";
import { ActionSchema } from "../actions";
import { actAsked } from "../lifecycle";
import { err } from "../operations";
import { cliDoor, mutating, requestIdFlag } from "./shared";

const decodeAction = Schema.decodeResult(Schema.fromJsonString(ActionSchema));

export const act = Command.make(
  "act",
  { json: Argument.String("action-json"), requestId: requestIdFlag },
  ({ json, requestId }) =>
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
        });
        if (done?.state !== "applied") {
          return err("operation_failed", done?.note || "The host did not carry out the action.");
        }
        return { ok: true as const, data: done, human: `${done.kind}: ${done.state}` };
      }),
    ),
).pipe(Command.withDescription("Carry out one board action supplied as JSON"));
