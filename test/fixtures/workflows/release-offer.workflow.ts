import { Host, MergeRequestReadSchema, Run, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";
import * as Activity from "effect/workflow/Activity";

export default defineWorkflow({
  id: "release-offer",
  title: "Offer Release",
  shipsOnStart: "release",
  input: Schema.Struct({ mr: Schema.String, ship: Schema.optionalKey(Schema.String) }),
  hints: { mr: "goal" },
  output: Schema.String,
  followUps: [
    {
      id: "release",
      title: "Release",
      workflow: "self",
      when: "succeeded",
      inputs: { mr: "started-with" },
      given: { ship: "release" },
      ships: "release",
    },
  ],
  run: ({ input }) =>
    Effect.gen(function* () {
      if (input.ship === undefined) {
        return input.mr;
      }
      const host = yield* Host;
      const place = yield* host.place((yield* Run).id);
      const mr = yield* Activity.make({
        name: "read",
        success: MergeRequestReadSchema,
        execute: host.readMergeRequest({ cwd: place.cwd, mr: input.mr }),
      });
      return JSON.stringify({
        ship: input.ship,
        mr,
        started: place.authority.started,
        parent: place.lineage[1],
      });
    }),
});
