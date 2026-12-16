import { Database } from "bun:sqlite";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { until } from "./support/host";
import { managed, logOf } from "./manager-log.test-utils";
import { sendsTo } from "./manager.test-utils";
import type { FakeHc } from "./support/fake-hc";
import { proves } from "./support/world";

const question = "What should happen to the refunds change?";
const options = [
  { id: "wait", title: "Wait", detail: "Leave the change alone." },
  { id: "review", title: "Review", detail: "Ask for a second opinion.", recommended: true },
  { id: "retire", title: "Retire", detail: "Close this effort." },
];

const hostDb = (state: string) => {
  const db = new Database(`${state}/host.db`);
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
};

const toldManager = (core: FakeHc, terminal: string, words: string) =>
  until(
    () => Effect.andThen(core.report(terminal, "idle"), sendsTo(core, terminal)),
    (sent) => Arr.some(sent, Str.includes(words)),
  );

test("a confirmation retried after the Manager log write failed finishes the log answer, Decision and notice once", () =>
  proves(
    "collie-guided-answer-retry-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task, terminal } = yield* managed(world, core);
        const choices = [
          { ...options[1]!, actions: [{ kind: "task_post", task, text: "Review requested" }] },
          options[0]!,
          options[2]!,
        ];
        const asked = yield* manager.propose({
          herd: "payments",
          interpretation: "The reviewers disagree",
          actions: [],
          request: "esc-retry",
          escalate: { task, question, options: choices },
          why: "Review is split",
        });
        expect(asked.ok).toBe(true);
        const escalation = (yield* logOf(human, project)).entries[0]?.escalation;
        const proposal = escalation?.proposal ?? "";
        const answer = {
          proposal,
          hash: escalation?.hash ?? "",
          option: "review",
          words: "Ask the payments team before Friday",
          request: "pick-retry",
        };
        using db = hostDb(world.state);
        db.run(
          "CREATE TRIGGER ignore_answer BEFORE UPDATE ON collie_manager_log BEGIN SELECT RAISE(IGNORE); END",
        );
        expect((yield* Effect.exit(human.confirm(answer)))._tag).toBe("Failure");
        db.run("DROP TRIGGER ignore_answer");
        const done = yield* human.confirm(answer);
        expect(done.results).toMatchObject([{ kind: "task_post", state: "applied" }]);
        expect(yield* human.confirm(answer)).toEqual(done);
        const log = yield* logOf(human, project);
        expect(log.count).toBe(1);
        expect(log.entries[0]?.escalation?.answered).toMatchObject({
          option: "review",
          words: "Ask the payments team before Friday",
        });
        const posts = (yield* human.taskContext({ task }))?.activity.posts ?? [];
        expect(Arr.filter(posts, (one) => one.text === "Review requested")).toHaveLength(1);
        const decisions = Arr.filter(posts, (one) => one.about.includes(proposal));
        expect(decisions).toMatchObject([{ kind: "decision", actor: { kind: "human" } }]);
        expect(decisions[0]?.text).toContain("Ask the payments team before Friday");
        const told = yield* toldManager(core, terminal, "Ask the payments team before Friday");
        expect(Arr.some(told, (one) => Str.includes("Approved and applied")(one))).toBe(true);
      }),
    [],
  ));

test("a decline retried after the Manager log write failed finishes the log answer, Decision and notice once", () =>
  proves(
    "collie-guided-decline-retry-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task, terminal } = yield* managed(world, core);
        const asked = yield* manager.propose({
          herd: "payments",
          interpretation: "The reviewers disagree",
          actions: [],
          request: "esc-decline-retry",
          escalate: { task, question, options },
          why: "Review is split",
        });
        expect(asked.ok).toBe(true);
        const escalation = (yield* logOf(human, project)).entries[0]?.escalation;
        const proposal = escalation?.proposal ?? "";
        const answer = { proposal, hash: escalation?.hash ?? "", request: "decline-retry" };
        using db = hostDb(world.state);
        db.run(
          "CREATE TRIGGER ignore_answer BEFORE UPDATE ON collie_manager_log BEGIN SELECT RAISE(IGNORE); END",
        );
        expect((yield* Effect.exit(human.decline(answer)))._tag).toBe("Failure");
        db.run("DROP TRIGGER ignore_answer");
        expect(yield* human.decline(answer)).toEqual({ proposal });
        expect(yield* human.decline(answer)).toEqual({ proposal });
        expect((yield* logOf(human, project)).entries[0]?.escalation?.answered).toMatchObject({
          option: null,
        });
        const posts = (yield* human.taskContext({ task }))?.activity.posts ?? [];
        const decisions = Arr.filter(posts, (one) => one.about.includes(proposal));
        expect(decisions).toMatchObject([{ kind: "decision", actor: { kind: "human" } }]);
        expect(decisions[0]?.text).toContain("Declined");
        const told = yield* toldManager(core, terminal, "Declined");
        expect(Arr.some(told, (one) => Str.includes(question)(one))).toBe(true);
      }),
    [],
  ));

test("a confirmation retried after the Task Decision write failed finishes it once", () =>
  proves(
    "collie-guided-answer-post-retry-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        const asked = yield* manager.propose({
          herd: "payments",
          interpretation: "The reviewers disagree",
          actions: [],
          request: "esc-post-retry",
          escalate: { task, question, options },
          why: "Review is split",
        });
        expect(asked.ok).toBe(true);
        const escalation = (yield* logOf(human, project)).entries[0]?.escalation;
        const proposal = escalation?.proposal ?? "";
        const answer = {
          proposal,
          hash: escalation?.hash ?? "",
          option: "review",
          words: "Second opinion",
          request: "pick-post-retry",
        };
        using db = hostDb(world.state);
        db.run(
          "CREATE TRIGGER refuse_post BEFORE INSERT ON collie_task_posts BEGIN SELECT RAISE(ABORT, 'refused'); END",
        );
        expect((yield* Effect.exit(human.confirm(answer)))._tag).toBe("Failure");
        db.run("DROP TRIGGER refuse_post");
        const done = yield* human.confirm(answer);
        expect(done.results).toEqual([]);
        expect((yield* logOf(human, project)).entries[0]?.escalation?.answered).toMatchObject({
          option: "review",
          words: "Second opinion",
        });
        const posts = (yield* human.taskContext({ task }))?.activity.posts ?? [];
        const decisions = Arr.filter(posts, (one) => one.about.includes(proposal));
        expect(decisions).toMatchObject([{ kind: "decision", actor: { kind: "human" } }]);
        expect(decisions[0]?.text).toContain("Second opinion");
      }),
    [],
  ));
