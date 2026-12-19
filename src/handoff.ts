import * as Arr from "effect/Array";

const ASK_TASK =
  'If you need a decision the plan does not cover, ask with collie_ask {"to":"task","question":"<your question>"}: the host takes it to the Task chat, else the live planner, and the answer comes back inline or as a Delivery to this Run.';

export function taskChatRoute(chat: { readonly task: string; readonly terminal: string }) {
  return `Your Task's Task chat, the conversation that planned this work, is live in core terminal \`${chat.terminal}\`. ${ASK_TASK}`;
}

export function askRouteTo(
  planner: { readonly agent: string; readonly runId: string } | null,
  chat: { readonly task: string; readonly terminal: string } | null = null,
) {
  if (planner === null && chat === null) {
    return Arr.join(
      [
        "There is no planner live for this work. If you need a decision the plan does not",
        "cover, make it, and record it and why under `assumptions` in your Output.",
      ],
      " ",
    );
  }
  return Arr.join(
    [
      ...(chat === null ? [] : [taskChatRoute(chat)]),
      ...(planner === null
        ? []
        : [
            `The planner that wrote this plan is still live as agent \`${planner.agent}\` of Run \`${planner.runId}\`.`,
            ...(chat === null ? [ASK_TASK] : []),
          ]),
      "If it cannot answer, decide, and record it and why under `assumptions` in your Output.",
      "Where its answer says it amended a ticket, re-read that ticket and build from it.",
    ],
    " ",
  );
}
