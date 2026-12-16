import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema } from "effect";
import { newsPath, pending, read } from "../src/news";
import { until } from "./support/host";
import { doorAs, logOf, managed } from "./manager-log.test-utils";
import { projectsDrawn, sendsTo } from "./manager.test-utils";
import { proves } from "./support/world";

const proposalOf = Schema.decodeUnknownEffect(
  Schema.Struct({
    proposal: Schema.Struct({ id: Schema.String, hash: Schema.String }),
  }),
);
const question = "What should happen to the refunds change?";
const options = [
  { id: "wait", title: "Wait", detail: "Leave the change alone." },
  { id: "review", title: "Review", detail: "Ask for a second opinion.", recommended: true },
  { id: "retire", title: "Retire", detail: "Close this effort." },
];
const ask = {
  herd: "payments",
  interpretation: "The reviewers disagree",
  actions: [],
  request: "esc-1",
};

test("a Manager's Task question waits under Needs you and reaches the Flock once without waking its Manager", () =>
  proves(
    "collie-guided-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task, terminal } = yield* managed(world, core);
        const drawn = yield* projectsDrawn(world);
        const input = { ...ask, escalate: { task, question, options }, why: "Review is split" };
        const asked = yield* manager.propose(input);
        expect(asked.ok).toBe(true);
        expect(yield* manager.propose(input)).toEqual(asked);
        const {
          proposal: { id, hash },
        } = yield* proposalOf(asked.data);
        expect((yield* drawn((one) => one?.needs === 1, project))?.needs).toBe(1);
        const log = yield* logOf(human, project);
        expect(log.count).toBe(1);
        expect(log.entries[0]).toMatchObject({
          kind: "escalated",
          task,
          why: input.why,
          escalation: { proposal: id, hash, question, recommended: "review" },
        });
        const news = yield* human.news({
          herd: ask.herd,
          conversation: "flock",
          as: "sent",
          keys: [],
          request: "news",
        });
        expect(news.items).toHaveLength(1);
        expect(news.items[0]?.project).toBeUndefined();
        expect(news.items[0]).toMatchObject({
          key: `escalation:${id}`,
          significance: "decision",
          escalation: { project, task, question, proposal: id, hash },
        });
        expect(Arr.map(news.items[0]?.escalation?.options ?? [], (one) => one.id)).toEqual([
          "review",
          "wait",
          "retire",
        ]);
        expect(pending(yield* read(yield* newsPath(world.state, ask.herd))).items).toEqual([
          ...news.items,
        ]);
        expect(Arr.join(yield* sendsTo(core, terminal), " ")).not.toContain(question);
      }),
    [],
  ));

test("chat carries the human's pick and words through one act, Decision, log and Manager Delivery", () =>
  proves(
    "collie-guided-pick-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task, terminal } = yield* managed(world, core);
        const post = (text: string) => [{ kind: "task_post", task, text }];
        const choices = [
          { ...options[0]!, actions: post("Postponed") },
          { ...options[1]!, actions: post("Second opinion requested") },
          options[2]!,
        ];
        const asked = yield* manager.propose({
          ...ask,
          escalate: { task, question, options: choices },
        });
        const {
          proposal: { id, hash },
        } = yield* proposalOf(asked.data);
        const words = "Ask the payments team before Friday";
        const chat = yield* doorAs(world, {
          frontDoor: "chat",
          conversation: "flock",
          said: words,
        });
        const answer = { proposal: id, hash, option: "review", words, request: "pick" };
        const done = yield* chat.confirm(answer);
        expect(done.results).toMatchObject([{ kind: "task_post", state: "applied" }]);
        expect(yield* chat.confirm(answer)).toEqual(done);
        expect((yield* chat.confirm({ ...answer, option: "wait" }).pipe(Effect.flip))._tag).toBe(
          "RequestConflict",
        );
        const posts = (yield* human.taskContext({ task }))?.activity.posts ?? [];
        expect(Arr.filter(posts, (one) => one.text === "Second opinion requested")).toMatchObject([
          { actor: { kind: "human" } },
        ]);
        expect(Arr.some(posts, (one) => one.text === "Postponed")).toBe(false);
        const decisions = Arr.filter(posts, (one) => one.about.includes(id));
        expect(decisions).toMatchObject([{ kind: "decision", actor: { kind: "human" } }]);
        expect(decisions[0]?.text).toContain("review");
        expect(decisions[0]?.text).toContain(words);
        expect((yield* logOf(human, project)).entries).toMatchObject([
          { escalation: { answered: { option: "review", words } } },
        ]);
        const told = yield* until(
          () => Effect.andThen(core.report(terminal, "idle"), sendsTo(core, terminal)),
          (sent) => Arr.some(sent, Str.includes(words)),
        );
        expect(
          Arr.some(told, (one) => Str.includes("review")(one) && Str.includes(words)(one)),
        ).toBe(true);
        expect(pending(yield* read(yield* newsPath(world.state, ask.herd))).items).toHaveLength(0);
      }),
    [],
  ));

test("only an explicit human pick on the bound revision can win a race to answer", () =>
  proves(
    "collie-guided-bound-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, task, start } = yield* managed(world, core);
        const run = (yield* start("s-1"))?.run ?? "";
        const raise = (request: string, text: string) =>
          manager
            .propose({
              ...ask,
              request,
              escalate: {
                task,
                question,
                options: [
                  { ...options[0]!, actions: [{ kind: "stop", run }] },
                  { ...options[1]!, actions: [{ kind: "task_post", task, text }] },
                ],
              },
            })
            .pipe(
              Effect.flatMap((result) => proposalOf(result.data)),
              Effect.map((result) => result.proposal),
            );
        const first = yield* raise("e-1", "First");
        const second = yield* raise("e-2", "Second");
        expect(first.hash).not.toBe(second.hash);
        const yes = { proposal: first.id, hash: first.hash, request: "pick-1", option: "review" };
        expect(yield* manager.confirm(yes).pipe(Effect.flip)).toMatchObject({
          refused: "operator_only",
        });
        expect(yield* manager.decline(yes).pipe(Effect.flip)).toMatchObject({
          refused: "operator_only",
        });
        const missing = yield* human
          .confirm({ proposal: first.id, hash: first.hash, request: "old" })
          .pipe(Effect.flip);
        expect(missing).toMatchObject({ detail: expect.stringContaining("review") });
        expect(yield* human.confirm({ ...yes, option: "other" }).pipe(Effect.flip)).toMatchObject({
          refused: "invalid_input",
        });
        expect(yield* human.confirm({ ...yes, hash: second.hash }).pipe(Effect.flip)).toMatchObject(
          { refused: "hash_mismatch" },
        );
        const race = yield* Effect.all(
          [
            human.confirm(yes).pipe(Effect.result),
            human.confirm({ ...yes, request: "pick-2" }).pipe(Effect.result),
          ],
          { concurrency: "unbounded" },
        );
        expect(Arr.filter(race, (one) => one._tag === "Success")).toHaveLength(1);
        expect(yield* human.confirm({ ...yes, request: "pick-3" }).pipe(Effect.flip)).toMatchObject(
          { refused: "not_pending" },
        );
        yield* (yield* FileSystem.FileSystem).writeFileString(
          `${world.project}/moved.txt`,
          "new revision",
        );
        expect(
          yield* human
            .confirm({ ...yes, proposal: second.id, hash: second.hash, request: "pick-4" })
            .pipe(Effect.flip),
        ).toMatchObject({ refused: "revision_moved" });
        const posts = (yield* human.taskContext({ task }))?.activity.posts ?? [];
        expect(
          Arr.map(
            Arr.filter(posts, (one) => one.kind === "comment"),
            (one) => one.text,
          ),
        ).toEqual(["First"]);
      }),
    ["attended.workflow.ts"],
  ));
