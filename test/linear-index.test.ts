import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { connect } from "../src/host";
import { LinearIndex } from "../src/linear-index";
import { runEffect } from "./support/effect";
import { stopHost } from "./support/host";
import { recordsAt } from "./support/records";
import { proves } from "./support/world";

let stateDir: string;

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      stateDir = yield* (yield* FileSystem.FileSystem).makeTempDirectory({
        prefix: "hw-linear-index-",
      });
    }),
  ),
);

afterEach(() =>
  runEffect(
    Effect.gen(function* () {
      yield* (yield* FileSystem.FileSystem).remove(stateDir, { recursive: true, force: true });
    }),
  ),
);

const asked = (
  n: number,
  over: { readonly intent?: string; readonly distinct?: boolean } = {},
) => ({
  workspace: "org-cego",
  issue: "issue-1",
  identifier: "PAY-1",
  installation: `inst-${n % 2}`,
  task: `task-${n}`,
  intent: over.intent ?? `inst-${n % 2}:request-${n}`,
  distinct: over.distinct ?? false,
});

test("twenty Machines selecting one issue at once get one owner-qualified receipt, and only one of them made it", () =>
  runEffect(
    Effect.gen(function* () {
      const index = yield* LinearIndex;
      const receipts = yield* Effect.forEach(Arr.range(1, 20), (n) => index.admit(asked(n)), {
        concurrency: "unbounded",
      });
      const owners = new Set(
        Arr.map(receipts, (one) => `${one.installation}:${one.task}:${one.seq}`),
      );
      expect(owners.size).toBe(1);
      expect(Arr.filter(receipts, (one) => one.made).length).toBe(1);
      expect(receipts[0]?.seq).toBe(1);
    }).pipe(Effect.provide(recordsAt(stateDir))),
  ));

test("a distinct outcome is a second receipt that its own retry answers again, and a plain selection still opens the original", () =>
  runEffect(
    Effect.gen(function* () {
      const index = yield* LinearIndex;
      const original = yield* index.admit(asked(1));
      const distinct = yield* index.admit(asked(2, { intent: "inst-0:d-1", distinct: true }));
      const again = yield* index.admit(asked(3, { intent: "inst-0:d-1", distinct: true }));
      const plain = yield* index.admit(asked(4));
      expect(original).toMatchObject({
        installation: "inst-1",
        task: "task-1",
        seq: 1,
        made: true,
      });
      expect(distinct).toMatchObject({
        installation: "inst-0",
        task: "task-2",
        seq: 2,
        made: true,
      });
      expect(again).toEqual(distinct);
      expect(plain).toMatchObject({ installation: "inst-1", task: "task-1", seq: 1, made: false });
      const other = yield* index.admit({ ...asked(5), issue: "issue-2", identifier: "PAY-2" });
      expect(other).toMatchObject({ task: "task-5", seq: 1, made: true });
    }).pipe(Effect.provide(recordsAt(stateDir))),
  ));

test("the earliest claim on a workspace decides, and a claim told again keeps its first time", () =>
  runEffect(
    Effect.gen(function* () {
      const index = yield* LinearIndex;
      expect(yield* index.authority("org-cego")).toBeNull();
      yield* index.claim({
        workspace: "org-cego",
        installation: "inst-a",
        claimed_at: "2026-12-03T10:00:02.000Z",
      });
      yield* index.claim({
        workspace: "org-cego",
        installation: "inst-b",
        claimed_at: "2026-12-03T10:00:01.000Z",
      });
      yield* index.claim({
        workspace: "org-cego",
        installation: "inst-b",
        claimed_at: "2026-12-03T11:00:00.000Z",
      });
      yield* index.claim({
        workspace: "org-other",
        installation: "inst-a",
        claimed_at: "2026-12-03T09:00:00.000Z",
      });
      expect(yield* index.authority("org-cego")).toEqual({
        installation: "inst-b",
        claimed_at: "2026-12-03T10:00:01.000Z",
      });
      expect((yield* index.authority("org-other"))?.installation).toBe("inst-a");
    }).pipe(Effect.provide(recordsAt(stateDir))),
  ));

test("a host that knows an earlier claim than its own admits nothing and names the Machine that decides", () =>
  proves(
    "collie-linear-admit-",
    (world) =>
      Effect.gen(function* () {
        yield* LinearIndex.use((index) =>
          index.claim({
            workspace: "org-cego",
            installation: "inst-elsewhere",
            claimed_at: "2026-12-01T00:00:00.000Z",
          }),
        ).pipe(Effect.provide(recordsAt(world.state)));
        const client = yield* connect(world.state).pipe(Effect.orDie);
        const refused = yield* Effect.flip(client.linearAdmit(asked(1)));
        const admitted = yield* client
          .linearAdmit({ ...asked(2), workspace: "org-other" })
          .pipe(Effect.orDie);
        yield* stopHost(world.state);
        expect(refused).toMatchObject({
          _tag: "HostRefused",
          reason: "pending: inst-elsewhere decides for this Linear workspace",
        });
        expect(admitted).toMatchObject({ task: "task-2", seq: 1, made: true });
      }),
    [],
  ));

test("a Task's journal on its issue is its own updates in the order they were made, with the unreadable ones counted", () =>
  runEffect(
    Effect.gen(function* () {
      const index = yield* LinearIndex;
      const update = (task: string, event: string, at: string) => ({
        task,
        workspace: "org-cego",
        issue: "issue-1",
        identifier: "PAY-1",
        event,
        kind: "decision" as const,
        text: `said by ${event}`,
        comment: `comment-${event}`,
        intent: `intent-${event}`,
        viewer: null,
        state: "linked" as const,
        attempted: true,
        failure: null,
        linked: { url: `https://linear.app/cego/issue/PAY-1#comment-${event}`, at },
        at,
      });
      yield* index.note(update("task-1", "later", "2026-12-07T10:00:00.000Z"));
      yield* index.note(update("task-2", "theirs", "2026-12-07T09:30:00.000Z"));
      yield* index.note(update("task-1", "earlier", "2026-12-07T09:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO collie_linear_progress (issue, event, comment, record)
        VALUES ('issue-1', 'torn', 'comment-torn', '{"task":')
      `;
      const read = yield* index.journal("issue-1", "task-1");
      expect(Arr.map(read.progress, (one) => one.event)).toEqual(["earlier", "later"]);
      expect(read.unreadable).toBe(1);
      expect((yield* index.journal("issue-2", "task-1")).progress).toEqual([]);
    }).pipe(Effect.provide(recordsAt(stateDir))),
  ));

test("taken prefers live intake rows over archived ones, falls back to the latest archived row, and admit never resurrects a forgotten seq=1 Task", () =>
  runEffect(
    Effect.gen(function* () {
      const index = yield* LinearIndex;
      const sql = yield* SqlClient.SqlClient;
      const first = yield* index.admit(asked(1));
      expect(first).toMatchObject({ task: "task-1", seq: 1, made: true });
      const second = yield* index.admit(asked(2, { distinct: true }));
      expect(second).toMatchObject({ task: "task-2", seq: 2, made: true });

      expect(yield* index.taken("org-cego", ["issue-1"])).toEqual([
        { issue: "issue-1", installation: "inst-1", task: "task-1" },
      ]);

      yield* sql`INSERT INTO collie_archive (task, archived_at, revived_at) VALUES ('task-1', 1000, NULL)`;
      expect(yield* index.taken("org-cego", ["issue-1"])).toEqual([
        { issue: "issue-1", installation: "inst-0", task: "task-2" },
      ]);

      yield* sql`INSERT INTO collie_archive (task, archived_at, revived_at) VALUES ('task-2', 2000, NULL)`;
      expect(yield* index.taken("org-cego", ["issue-1"])).toEqual([
        { issue: "issue-1", installation: "inst-0", task: "task-2" },
      ]);

      yield* sql`INSERT INTO collie_forgotten_tasks (task) VALUES ('task-1'), ('task-2')`;
      expect(yield* index.taken("org-cego", ["issue-1"])).toEqual([]);

      const fresh = yield* index.admit(asked(3));
      expect(fresh).toMatchObject({ task: "task-3", seq: 3, made: true });
      expect(yield* index.taken("org-cego", ["issue-1"])).toEqual([
        { issue: "issue-1", installation: "inst-1", task: "task-3" },
      ]);
    }).pipe(Effect.provide(recordsAt(stateDir))),
  ));
