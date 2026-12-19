import * as Arr from "effect/Array";
import { Predicate } from "effect";
import type { Schema } from "effect";

export type DecisionField = "assumed" | "summary" | null;

export function recordsIn(output: Schema.Top) {
  const fields = Predicate.hasProperty(output, "fields") ? output.fields : null;
  const returned: DecisionField = Predicate.hasProperty(fields, "assumed")
    ? "assumed"
    : Predicate.hasProperty(fields, "summary")
      ? "summary"
      : null;
  return returned;
}

export function askRouteTo(
  planner: { readonly agent: string; readonly runId: string } | null,
  chat: { readonly task: string; readonly terminal: string } | null = null,
  records: DecisionField = null,
) {
  return Arr.join(
    [
      ...(chat === null
        ? []
        : [
            `Your Task's Task chat, the conversation that planned this work, is live in core terminal \`${chat.terminal}\`.`,
          ]),
      ...(planner === null
        ? []
        : [
            `The planner that wrote this plan is still live as agent \`${planner.agent}\` of Run \`${planner.runId}\`.`,
          ]),
      'If you need a decision the plan does not cover, ask with collie_ask {"to":"task","question":"<your question>"} rather than stopping: the host takes it to the Task chat, else the live planner, else the Task chat reopened, the Project Manager or the human, and the answer comes back inline or as a Delivery to this Run.',
      "Build from the answer itself: a plan amendment it carries reaches the tickets you have not started, never the one you are building.",
      records === null
        ? "Where the answer does not settle it, decide."
        : `Where the answer does not settle it, decide, and record it and why under \`${records}\` in your Output.`,
    ],
    " ",
  );
}
