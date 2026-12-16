import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { newsPath, pending, read } from "../src/news";
import { managed, logOf } from "./manager-log.test-utils";
import { projectsDrawn } from "./manager.test-utils";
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

const raise = (task: string, request: string) => ({
  herd: "payments",
  interpretation: "The reviewers disagree",
  actions: [],
  request,
  escalate: { task, question, options },
  why: "Review is split",
});

test("a raise retried after its News write failed keeps one log entry, one Escalation and one News item", () =>
  proves(
    "collie-guided-missing-news-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        const drawn = yield* projectsDrawn(world);
        const file = yield* newsPath(world.state, "payments");
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(file, { recursive: true });
        const input = raise(task, "esc-missing-news");
        expect((yield* Effect.exit(manager.propose(input)))._tag).toBe("Failure");
        yield* fs.remove(file, { recursive: true, force: true });
        const asked = yield* manager.propose(input);
        expect(asked.ok).toBe(true);
        const log = yield* logOf(human, project);
        expect(log.count).toBe(1);
        const id = log.entries[0]?.escalation?.proposal ?? "";
        expect(id).not.toBe("");
        const news = yield* human.news({
          herd: "payments",
          conversation: "flock",
          as: "sent",
          keys: [],
          request: "news",
        });
        expect(news.items).toHaveLength(1);
        expect(news.items[0]).toMatchObject({
          key: `escalation:${id}`,
          escalation: { proposal: id, question },
        });
        expect(pending(yield* read(file)).items).toEqual([...news.items]);
        expect((yield* drawn((one) => one?.needs === 1, project))?.needs).toBe(1);
      }),
    [],
  ));

test("a raise retried after its proposal write failed keeps one log entry and News item for one Escalation", () =>
  proves(
    "collie-guided-missing-proposal-",
    (world, core) =>
      Effect.gen(function* () {
        const { human, manager, project, task } = yield* managed(world, core);
        const input = raise(task, "esc-missing-proposal");
        using db = hostDb(world.state);
        db.run(
          "CREATE TRIGGER refuse_proposal BEFORE INSERT ON collie_proposals BEGIN SELECT RAISE(ABORT, 'refused'); END",
        );
        expect((yield* Effect.exit(manager.propose(input)))._tag).toBe("Failure");
        db.run("DROP TRIGGER refuse_proposal");
        const asked = yield* manager.propose(input);
        expect(asked.ok).toBe(true);
        const log = yield* logOf(human, project);
        expect(log.count).toBe(1);
        const id = log.entries[0]?.escalation?.proposal ?? "";
        expect(id).not.toBe("");
        const news = yield* human.news({
          herd: "payments",
          conversation: "flock",
          as: "sent",
          keys: [],
          request: "news",
        });
        expect(news.items).toHaveLength(1);
        expect(news.items[0]).toMatchObject({
          key: `escalation:${id}`,
          escalation: { proposal: id, question },
        });
      }),
    [],
  ));
