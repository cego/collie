import { expect, test } from "bun:test";
import { Effect } from "effect";
import { stringifyJson } from "../src/json";
import { logOf, managed } from "./manager-log.test-utils";
import { projectsDrawn } from "./manager.test-utils";
import { collie, collieAtTerminal, proves } from "./support/world";

test("the Manager's CLI asks about its Project without creating a Task and a decline clears Waiting on you", () =>
  proves(
    "collie-guided-project-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, project } = yield* managed(world, core);
        const drawn = yield* projectsDrawn(world);
        const options = [
          {
            id: "yes",
            title: "Start",
            detail: "Queue an investigation.",
            recommended: true,
            actions: [
              { kind: "create_task", project, instruction: "Investigate duplicate charges" },
            ],
          },
          { id: "no", title: "Wait", detail: "Revisit tomorrow." },
        ];
        const input = {
          actions: [],
          interpretation: "Duplicates reported",
          escalate: { project, question: "Investigate now?", options },
        };
        const ask = yield* collie(
          world,
          ["tools", "call", "collie_propose", "--input", stringifyJson(input)],
          { COLLIE_MANAGER: project },
        );
        expect(ask.exit).toBe(0);
        const [entry] = (yield* logOf(human, project)).entries;
        expect(entry?.escalation?.project).toBe(project);
        expect(entry?.task).toBeUndefined();
        const waiting = yield* drawn((one) => one?.manager?.state === "waiting", project);
        expect(waiting?.tasks).toBe(1);
        const id = entry?.escalation?.proposal ?? "";
        const handover = yield* human.read({ tool: "collie_handover", input: { project } });
        expect(handover).toContain("Investigate now?");
        expect(handover).toContain("Open Escalation");
        yield* human.decline({
          proposal: id,
          hash: entry?.escalation?.hash ?? "",
          request: "decline",
        });
        const settled = yield* drawn(
          (one) => one?.manager?.state !== "waiting" && one !== undefined,
          project,
        );
        expect(settled?.tasks).toBe(1);
        expect((yield* logOf(human, project)).entries[0]?.escalation?.answered?.option).toBeNull();
        yield* collie(world, ["tools", "call", "collie_propose", "--input", stringifyJson(input)], {
          COLLIE_MANAGER: project,
        });
        const again = (yield* logOf(human, project)).entries[0]?.escalation;
        const confirmed = yield* collieAtTerminal(world, [
          "confirm",
          again?.proposal ?? "",
          "--option",
          "no",
          "--words",
          "Tomorrow morning",
        ]);
        expect(confirmed.exit).toBe(0);
        expect((yield* logOf(human, project)).entries[0]?.escalation?.answered).toMatchObject({
          option: "no",
          words: "Tomorrow morning",
        });
      }),
    [],
  ));

test("every option must be valid, unambiguous and in scope before any question is recorded", () =>
  proves(
    "collie-guided-scope-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        const [other] = yield* human.act({
          request: "other",
          actions: [{ kind: "create_task", instruction: "Unrelated" }],
        });
        const wait = { id: "wait", title: "Wait", detail: "Pause for a day." };
        const review = {
          id: "review",
          title: "Review",
          detail: "Get a second opinion.",
          recommended: true,
        };
        const cases = [
          { task, options: [review] },
          { task, options: [wait, { ...review, recommended: false }] },
          { task, options: [{ ...wait, recommended: true }, review] },
          { task, options: [{ ...wait, id: "review" }, review] },
          { task, options: [{ ...wait, detail: "" }, review] },
          { task, options: [{ ...wait, title: "Wait (Recommended)" }, review] },
          {
            task,
            options: [
              review,
              wait,
              { ...wait, id: "two" },
              { ...wait, id: "three" },
              { ...wait, id: "four" },
            ],
          },
          { task, options: [review, { ...wait, actions: [{ kind: "unknown" }] }] },
          {
            task,
            options: [
              review,
              { ...wait, actions: [{ kind: "task_post", task: other?.task ?? "", text: "Other" }] },
            ],
          },
          { task: other?.task ?? "", options: [review, wait] },
          { project: "not-this-project", options: [review, wait] },
          { task, project, options: [review, wait] },
        ];
        for (const [index, given] of cases.entries()) {
          const asked = yield* manager.propose({
            herd: null,
            request: `bad-${index}`,
            actions: [],
            interpretation: "Review",
            escalate: { ...given, question: "Review it?" },
          });
          expect(asked.ok).toBe(false);
        }
        expect((yield* logOf(human, project)).count).toBe(0);
      }),
    [],
  ));
