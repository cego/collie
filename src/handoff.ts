import * as Arr from "effect/Array";

export function taskChatRoute(chat: { readonly task: string; readonly terminal: string }) {
  return Arr.join(
    [
      `Your Task's Task chat, the conversation that planned this work, is live in core terminal \`${chat.terminal}\`.`,
      "If you need a decision the plan does not cover, ask it there first with collie_do task_chat:",
      `\`{"kind":"task_chat","task":"${chat.task}","text":"<your question>"}\`. Its answer comes back as a Delivery to this Run.`,
    ],
    " ",
  );
}

export function askRouteTo(
  planner: { readonly agent: string; readonly runId: string } | null,
  chat: { readonly task: string; readonly terminal: string } | null = null,
) {
  if (!planner) {
    return chat === null
      ? Arr.join(
          [
            "There is no planner live for this work. If you need a decision the plan does not",
            "cover, make it, and record it and why under `assumptions` in your Output.",
          ],
          " ",
        )
      : `${taskChatRoute(chat)} If it cannot answer, decide, and record it and why under \`assumptions\` in your Output.`;
  }
  const toPlanner = Arr.join(
    [
      `The planner that wrote this plan is still live as agent \`${planner.agent}\` of Run \`${planner.runId}\`.`,
      `If you need a decision the plan does not cover, ask with collie_do deliver to ${planner.runId}, agent ${planner.agent},`,
      `or \`collie run steer ${planner.runId} --operation ${planner.agent} "<your question>"\`. Its answer comes back as a Delivery. If it cannot answer, decide, and`,
      "record it under `assumptions` in your Output. Ask it for one authority: an answer in the pane with the tickets left alone, or",
      "the answer written into the ticket and the pane saying only that it amended it. Its",
      "pane answer may be narrower than what it wrote, so where it says it changed a ticket,",
      "re-read that ticket and build from it.",
    ],
    " ",
  );
  return chat === null ? toPlanner : `${taskChatRoute(chat)}\n\n${toPlanner}`;
}
