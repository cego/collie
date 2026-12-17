import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Option, Queue, Schedule, Stream } from "effect";
import { earliestDue } from "../src/board";
import type { KeptCards } from "../src/board";
import { Branches, branchKey } from "../src/branches";
import { CardRows, cardWrites, writeCards } from "../src/card-rows";
import type { Written } from "../src/card-rows";
import {
  idleAgentsSweeper,
  keptVerdicts,
  runCheckoutsSweeper,
  settlingOf,
  worktreesSweeper,
} from "../src/cleanup";
import type { FinishedSince, IdleSince } from "../src/cleanup";
import { recordDisposition } from "../src/disposition";
import { forgeHttpLayer } from "../src/forge/http";
import { Herdr } from "../src/herdr";
import type { AgentInfo } from "../src/herdr";
import { stringifyJson } from "../src/json";
import { writeMrStates } from "../src/merges";
import { shell } from "../src/mr";
import { writeProject } from "../src/project";
import type { ProposalRecord } from "../src/proposals";
import { recordAudit } from "../src/audit";
import { MERGE_REQUEST, RunRecords } from "../src/run-records";
import { Controlled, sectionOf, stillOwes } from "../src/board-model";
import { boardLookup, gitSync } from "../src/side-jobs";
import { settlementOf } from "../src/standing";
import type { Recorded } from "../src/standing";
import { Store } from "../src/store";
import { isArchivableQueued, newQueuedTask, writeTask } from "../src/task";
import { TaskContext } from "../src/task-context";
import { epochMs } from "../src/time";
import { checkoutFor } from "../src/worktree";
import { recordLaunch } from "../src/launches";
import { appendLine } from "../src/steering";
import { board, scratch } from "./board.test-utils";
import { memoryRecords, runEffect } from "./support/effect";
import { madeRun } from "./support/records";
import { Rig } from "./support/recorder";
import { task as taskView, taskMr } from "./support/task";

const MR = "https://github.com/MyOrg/MyRepo/pull/42";
const MR_ID = "github.com/myorg/myrepo#42";

test("#19 standing: MR-scoped leader abandonment does not abandon an unrelated branch-only Run, and newer merged beats older abandoned", () => {
  const mrAbandoned: Recorded = {
    run: "r-leader",
    mr: MR_ID,
    elsewhere: false,
    line: {
      at: "2026-09-14T09:00:00Z",
      by: "mk",
      kind: "abandoned",
      ref: MR_ID,
      note: null,
    },
  };
  const branchSettlement = settlementOf(
    { id: null, runs: ["r-branch"], forge: null, read: null },
    [mrAbandoned],
    "r-leader",
  );
  expect(branchSettlement.by).toBeNull();

  const oldAbandoned: Recorded = {
    run: "r-1",
    mr: MR_ID,
    elsewhere: false,
    line: {
      at: "2026-09-14T09:00:00Z",
      by: "mk",
      kind: "abandoned",
      ref: MR_ID,
      note: null,
    },
  };
  const newerMerged: Recorded = {
    run: "r-2",
    mr: MR_ID,
    elsewhere: false,
    line: {
      at: "2026-09-14T10:00:00Z",
      by: "mk",
      kind: "merged",
      ref: MR_ID,
      note: null,
    },
  };
  const mrSettlement = settlementOf(
    { id: MR_ID, runs: ["r-1", "r-2"], forge: null, read: null },
    [oldAbandoned, newerMerged],
    "r-2",
  );
  expect(mrSettlement.by).toBe("merged");
  expect(mrSettlement.line?.at).toBe("2026-09-14T10:00:00Z");
});

test("#19 board: a non-watch Run resumed after abandonment, or followed by a newer Run on the same MR, is no longer settled as abandoned", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const first = yield* madeRun(dir, {
        id: "r-1",
        task: "task-1",
        state: "succeeded",
        branch: "mk/feat",
        mr: MR,
        created: "2026-09-14T08:00:00Z",
        finished: "2026-09-14T08:30:00Z",
      });
      yield* recordDisposition(first.dir, {
        at: "2020-09-14T09:00:00Z",
        by: "mk",
        kind: "abandoned",
        ref: "",
        note: null,
      });

      const [abandoned] = yield* board(env, [first], {
        mrStates: new Map([[MR_ID, "open"]]),
      });
      expect(abandoned!.landed).toBe(true);

      yield* recordAudit(first.dir, {
        operation: "resume",
        request: "req-resume",
        origin: "cli",
        asked: {},
        result: Controlled,
        value: {
          runId: first.id,
          control: "stop",
          set: false,
          applied: true,
          detail: "resumed",
          left: [],
        },
      });
      const [resumed] = yield* board(env, [first], {
        mrStates: new Map([[MR_ID, "open"]]),
      });
      expect(resumed!.landed).toBe(false);
      expect(sectionOf(resumed!)).toBe("waiting");

      const other = yield* madeRun(dir, {
        id: "r-old",
        task: "task-2",
        state: "succeeded",
        branch: "mk/feat-2",
        mr: MR,
        created: "2026-09-14T08:00:00Z",
        finished: "2026-09-14T08:30:00Z",
      });
      yield* recordDisposition(other.dir, {
        at: "2026-09-14T09:00:00Z",
        by: "mk",
        kind: "abandoned",
        ref: "",
        note: null,
      });
      const followup = yield* madeRun(dir, {
        id: "r-new",
        task: "task-2",
        state: "succeeded",
        branch: "mk/feat-2",
        mr: MR,
        created: "2026-09-14T09:30:00Z",
        finished: "2026-09-14T09:45:00Z",
      });
      const [followed] = yield* board(env, [other, followup], {
        mrStates: new Map([[MR_ID, "open"]]),
      });
      expect(followed!.landed).toBe(false);
      expect(sectionOf(followed!)).toBe("waiting");
    }),
  ));

test("#21 & #36 board: case-insensitive repo slug matches mixed-case synced branch against lowercased mrIdProject and requests unsynced branches", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const branchOnly = yield* madeRun(dir, {
        id: "r-branch",
        task: "task-1",
        state: "succeeded",
        project: "/work/path-a",
        cwd: "/work/path-a",
        branch: "mk/mixed",
        mr: null,
        created: "2026-09-14T08:00:00Z",
        finished: "2026-09-14T08:10:00Z",
      });
      const mrRun = yield* madeRun(dir, {
        id: "r-mr",
        task: "task-1",
        state: "succeeded",
        project: "/work/path-b",
        cwd: "/work/path-b",
        branch: "mk/mixed",
        mr: MR,
        created: "2026-09-14T08:20:00Z",
        finished: "2026-09-14T08:30:00Z",
      });
      yield* Branches.use((branches) =>
        branches.put(
          new Map([
            [
              branchKey("/work/path-a", "mk/mixed"),
              { head: "aaa", project: "github.com/MyOrg/MyRepo", movement: null },
            ],
          ]),
        ),
      );

      const [card] = yield* board(env, [branchOnly, mrRun], {
        mrStates: new Map([[MR_ID, "merged"]]),
      });
      expect(card!.landed).toBe(true);
      expect(sectionOf(card!)).toBe("finished");

      const wanted = yield* Branches.use((branches) => branches.wanted);
      expect(Arr.map(wanted, (one) => branchKey(one.cwd, one.branch))).toContain(
        branchKey("/work/path-b", "mk/mixed"),
      );
    }),
  ));

test("#16 board: archiving a superseded successor Run's Task keeps the superseded Task landed via Store fallback", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const store = yield* Store;
      const run1 = yield* madeRun(dir, {
        id: "r-1",
        task: "task-a",
        state: "succeeded",
        branch: "mk/work",
        cwd: "/repo",
        project: "/repo",
        mr: null,
        created: "2026-09-14T08:00:00Z",
        finished: "2026-09-14T08:10:00Z",
      });
      yield* store.admit({
        run: "r-2",
        request: "req-r2",
        workflow: "implement",
        project: "/repo",
        input: {},
        generation: "g1",
        execution: "e-r2",
        task: "task-b",
        parent: null,
        provenance: {},
        options: {},
      });
      yield* store.place("r-2", {
        checkout: stringifyJson({ cwd: "/repo", branch: "mk/work" }),
        task: "task-b",
      });
      yield* RunRecords.use((records) => records.put("r-2", MERGE_REQUEST, `${MR}\n`));
      yield* recordDisposition(run1.dir, {
        at: "2026-09-14T09:00:00Z",
        by: "mk",
        kind: "superseded",
        ref: "r-2",
        note: null,
      });

      const [card] = yield* board(env, [run1]);
      expect(card!.landed).toBe(true);
      expect(sectionOf(card!)).toBe("finished");
    }).pipe(Effect.provide(memoryRecords)),
  ));

test("#17 & #35 board: task escalations, contextMark, and project shared_branches invalidate KeptCards and escalations block auto-archive", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const task = {
        id: "task-esc",
        workspace: null,
        label: "repo | Escalated",
        cwd: "/repo",
        created_at: "2026-09-12T08:00:00Z",
        project: { installation: "inst-1", id: "proj-1" },
      };
      yield* writeTask(task);
      const run = yield* madeRun(dir, {
        id: "r-esc",
        task: task.id,
        state: "succeeded",
        branch: null,
        mr: MR,
        created: "2026-09-12T08:00:00Z",
        finished: "2026-09-12T09:00:00Z",
      });
      const cards: KeptCards = { revision: () => 1, kept: new Map() };
      const now = epochMs("2026-09-14T10:00:00Z");

      const escalation: ProposalRecord = {
        kind: "proposal",
        id: "prop-esc",
        created_at: "2026-09-14T09:00:00Z",
        expires_at: "2026-09-14T12:00:00Z",
        content_hash: "h1",
        interpretation: "Manager needs a decision",
        targets: [],
        actions: [],
        allowed_now: [],
        intent_versions: {},
        escalation: {
          project: "proj-1",
          task: task.id,
          question: "Ship to staging?",
          revisions: {},
        },
        by: "manager",
        state: "pending",
      };
      const [withEsc] = yield* board(env, [run], {
        cards,
        now,
        tasks: [task],
        proposals: [escalation],
        mrStates: new Map([[MR_ID, "merged"]]),
      });
      expect(withEsc).toBeDefined();
      expect(sectionOf(withEsc!)).toBe("needs-you");
      expect(withEsc!.decision?.kind).toBe("proposal");
      expect(earliestDue(cards)).toBe(epochMs("2026-09-14T12:00:00Z") + 1);

      const afterAnswered = yield* board(env, [run], {
        cards,
        now: epochMs("2026-09-12T10:00:00Z"),
        tasks: [task],
        proposals: [],
        mrStates: new Map([[MR_ID, "merged"]]),
      });
      expect(afterAnswered[0]!.decision).toBeNull();
      expect(sectionOf(afterAnswered[0]!)).toBe("finished");

      const initialSeq = afterAnswered[0]!.contextSeq ?? 0;
      yield* TaskContext.use((ctx) =>
        ctx.add({
          task: task.id,
          seq: 1,
          id: "post-1",
          kind: "comment",
          at: "2026-09-12T10:01:00Z",
          actor: { by: "mk", kind: "human" },
          text: "Note",
          about: [],
          source: null,
          question: false,
        }),
      );
      const [withContext] = yield* board(env, [run], {
        cards,
        now: epochMs("2026-09-12T10:02:00Z"),
        tasks: [task],
        proposals: [],
        mrStates: new Map([[MR_ID, "merged"]]),
      });
      expect(withContext!.contextSeq).toBeGreaterThan(initialSeq);

      yield* writeProject({
        id: "proj-1",
        name: "MyRepo",
        repository: "github.com/myorg/myrepo",
        forge: "github",
        created_at: "2026-09-01T00:00:00Z",
        shared_branches: [
          {
            name: "release-train",
            branch: "release/v2",
            created_at: "2026-09-12T10:00:00Z",
            by: "mk",
          },
        ],
      });
      const [withShared] = yield* board(env, [run], {
        cards,
        now: epochMs("2026-09-12T10:03:00Z"),
        tasks: [task],
        proposals: [],
        mrStates: new Map([[MR_ID, "merged"]]),
        forge: new Map([
          [
            MR_ID,
            {
              checks: { state: "passed" },
              head: "abc",
              target: "release/v2",
              read: "2026-09-12T10:02:00Z",
            },
          ],
        ]),
      });
      expect(withShared!.target?.shared).toBe("release-train");
    }),
  ));

test("#18 board & card-rows: age-based auto-archive does not archive reopened or approval-waiting Tasks, and cardWrites threads turns", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const finished = yield* madeRun(dir, {
        id: "r-reopen",
        task: "task-reopen",
        state: "succeeded",
        branch: null,
        mr: null,
        created: "2026-09-12T08:00:00Z",
        finished: "2026-09-12T09:00:00Z",
      });
      yield* appendLine({
        id: "d-reopen",
        at: "2026-09-14T09:50:00Z",
        run: finished.id,
        incarnation: "term-1",
        agent: "impl",
        causal_key: "k-reopen",
        request_id: "req-reopen",
        cause: { kind: "steer", ref: "s1" },
        mode: "boundary",
        text_hash: "h",
        intent_version: 1,
        attempt: 1,
        state: "acknowledged",
      });

      const now = epochMs("2026-09-14T10:00:00Z");
      const [stillLive] = yield* board(env, [finished], {
        now,
        alive: [
          {
            name: "impl",
            status: "working",
            paneId: "p1",
            terminalId: "term-1",
            cwd: "/project",
            foregroundCwd: "/project",
          },
        ],
      });
      expect(stillLive).toBeDefined();
      expect(stillLive!.state).toBe("active");

      const awaitingApproval = yield* madeRun(dir, {
        id: "r-appr",
        task: "task-appr",
        state: "succeeded",
        branch: null,
        mr: null,
        created: "2026-09-12T08:00:00Z",
        finished: "2026-09-12T09:00:00Z",
        awaiting: {
          on: "approval",
          who: "mk",
          since: "2026-09-14T09:50:00Z",
          approval: {
            mr: MR,
            forge: "github",
            branch: "main",
            rules: [],
            mine: true,
          },
        },
      });
      const [approvedCard] = yield* board(env, [awaitingApproval], { now });
      expect(approvedCard).toBeDefined();
      expect(sectionOf(approvedCard!)).toBe("needs-you");

      const cards: KeptCards = { revision: () => 1, kept: new Map() };
      cards.kept.set("task-aged", {
        key: "k",
        digest: "d",
        due: Infinity,
        view: null,
      });
      const written: Written = new Map();
      const { archive } = cardWrites(cards, written, [], now, 5, 7);
      expect(archive).toEqual([{ task: "task-aged", at: now, moved: 5, turns: 7 }]);

      const rows = yield* CardRows;
      const turnsBefore = yield* rows.agentTurns;
      yield* rows.agentTurned;
      const cards2: KeptCards = { revision: () => 1, kept: new Map() };
      cards2.kept.set("task-race", { key: "k", digest: "d", due: Infinity, view: null });
      yield* writeCards(cards2, new Map())([], 0, turnsBefore);
      expect((yield* rows.archiveOf(["task-race"])).get("task-race")?.archived ?? null).toBeNull();
    }),
  ));

test("#20 board-model & task: stillOwes allows zero-Run queued Tasks and names approval, findings, planReady, and branch blockers", () =>
  runEffect(
    Effect.gen(function* () {
      const queued = yield* newQueuedTask({ instruction: "Do thing", cwd: "/repo" });
      expect(isArchivableQueued(queued)).toBe(true);
      expect(isArchivableQueued({ ...queued, archived_at: "2026-09-14T10:00:00Z" })).toBe(false);

      expect(stillOwes(taskView({ queued: true, state: "quiet", landed: false }))).toBeNull();
      expect(
        stillOwes(
          taskView({
            queued: true,
            state: "blocked",
            landed: false,
            decision: {
              kind: "proposal",
              id: "p1",
              hash: "h",
              text: "Confirm scope?",
              actions: [],
            },
          }),
        ),
      ).toContain("Confirm scope?");

      expect(
        stillOwes(
          taskView({
            run: "r-appr",
            state: "done",
            landed: true,
            approval: {
              mr: MR,
              forge: "github",
              branch: "main",
              rules: [],
              mine: true,
            },
          }),
        ),
      ).toContain("r-appr is waiting on your approval");

      expect(
        stillOwes(
          taskView({
            run: "r-find",
            state: "done",
            landed: false,
            offers: [{ id: "pick", title: "Pick findings", run: "r-find", selects: "many" }],
          }),
        ),
      ).toContain("r-find has open review findings");

      expect(
        stillOwes(
          taskView({
            run: "r-plan",
            state: "done",
            landed: false,
            planReady: true,
          }),
        ),
      ).toContain("r-plan has a plan ready to implement");

      expect(
        stillOwes(
          taskView({
            run: "r-branch",
            state: "done",
            landed: false,
            branch: "mk/unlanded",
          }),
        ),
      ).toContain("mk/unlanded");

      const merged = taskMr("payments/api", 41, { state: "merged", settled: "merged" });
      const open = taskMr("payments/api", 42);
      expect(
        stillOwes(taskView({ state: "done", landed: false, mr: merged.mr, mrs: [merged, open] })),
      ).toBe(`it still owes its merge request ${open.url}`);
    }),
  ));

test("#36 side-jobs: gitSync walks view.children so child repo Runs get synced", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-child-sync-" });
      expect((yield* shell("git", ["init", "-q", "-b", "mk/child"], dir)).code).toBe(0);
      expect(
        (yield* shell(
          "git",
          [
            "-c",
            "user.email=t@example.com",
            "-c",
            "user.name=t",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "c1",
          ],
          dir,
        )).code,
      ).toBe(0);
      const head = Str.trim((yield* shell("git", ["rev-parse", "HEAD"], dir)).stdout);
      const child = yield* madeRun(dir, {
        id: "r-child",
        state: "running",
        cwd: dir,
        branch: "mk/child",
      });
      const boards = yield* Queue.unbounded<{
        readonly runs: ReadonlyArray<typeof child>;
        readonly views: ReadonlyArray<{
          readonly id: string;
          readonly revision: { readonly epoch: string; readonly seq: number };
          readonly runs: ReadonlyArray<string>;
          readonly children: ReadonlyArray<{
            readonly repo: string;
            readonly run: string | null;
            readonly state: "active";
            readonly mr: string | null;
          }>;
        }>;
      }>();
      yield* Effect.forkScoped(
        gitSync(Stream.map(Stream.fromQueue(boards), (at) => ({ ...at, ...boardLookup(at.runs) }))),
      );
      yield* Queue.offer(boards, {
        runs: [child],
        views: [
          {
            id: "task-fan",
            revision: { epoch: "e1", seq: 1 },
            runs: ["r-parent"],
            children: [{ repo: "child-repo", run: child.id, state: "active", mr: null }],
          },
        ],
      });
      const row = yield* Branches.use((branches) => branches.all).pipe(
        Effect.map((rows) => rows.get(branchKey(dir, "mk/child"))),
        Effect.filterOrFail((found) => found?.head === head),
        Effect.retry({ times: 200, schedule: Schedule.spaced("25 millis") }),
      );
      expect(row?.head).toBe(head);
    }),
  ));

test("#55 board: handoffs include target branch/repo in KeptCards and reads so target branch sync invalidates cache", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, env } = yield* scratch();
      const runA = yield* madeRun(dir, {
        id: "r-a",
        task: "task-a",
        state: "succeeded",
        project: "/path-1",
        cwd: "/path-1",
        branch: "mk/shared",
        mr: null,
        created: "2026-09-14T08:00:00Z",
        finished: "2026-09-14T08:10:00Z",
      });
      const runB = yield* madeRun(dir, {
        id: "r-b",
        task: "task-b",
        state: "succeeded",
        project: "/path-2",
        cwd: "/path-2",
        branch: "mk/shared",
        mr: null,
        created: "2026-09-14T08:20:00Z",
        finished: "2026-09-14T08:30:00Z",
      });
      yield* recordDisposition(runA.dir, {
        at: "2026-09-14T09:00:00Z",
        by: "mk",
        kind: "superseded",
        ref: "r-b",
        note: null,
      });
      yield* Branches.use((branches) =>
        branches.put(
          new Map([
            [
              branchKey("/path-1", "mk/shared"),
              { head: "111", project: "github.com/myorg/myrepo", movement: null },
            ],
          ]),
        ),
      );
      const cards: KeptCards = { revision: () => 1, kept: new Map() };
      const firstViews = yield* board(env, [runA, runB], { cards });
      const firstA = Option.getOrThrow(Arr.findFirst(firstViews, (v) => v.id === "task-a"));
      expect(firstA.landed).toBe(false);
      expect(cards.kept.get("task-a")?.reads).toContain(
        `branch:${branchKey("/path-2", "mk/shared")}`,
      );

      yield* Branches.use((branches) =>
        branches.put(
          new Map([
            [
              branchKey("/path-2", "mk/shared"),
              { head: "222", project: "github.com/MyOrg/MyRepo", movement: null },
            ],
          ]),
        ),
      );
      const secondViews = yield* board(env, [runA, runB], { cards });
      const secondA = Option.getOrThrow(Arr.findFirst(secondViews, (v) => v.id === "task-a"));
      expect(secondA.landed).toBe(true);
    }),
  ));

test("#15 & #36 cleanup: settlingOf uses mrOf(run) and canonical lowercased repo slug across mismatched run.project paths", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.make();
      try {
        const run = yield* madeRun(rig.stateDir, {
          id: "r-target-mr",
          state: "succeeded",
          project: "/raw/path-a",
          cwd: "/raw/path-a",
          branch: "mk/fix",
          mr: null,
          settled: {
            inputs: { target: `mr:${MR_ID}` },
            strategies: { target: "diff-target" },
            sources: {},
          },
        });
        yield* writeMrStates(
          rig.stateDir,
          new Map([[MR_ID, "merged"]]),
          new Map([
            [
              MR_ID,
              {
                checks: { state: "passed" },
                head: "deadbeef",
                read: "2026-11-16T10:00:00Z",
              },
            ],
          ]),
        );
        const settling = yield* settlingOf({
          stateDir: rig.stateDir,
          runs: [run],
          views: [],
          tasks: [],
          protect: [],
        });
        expect(settling.landedOn.get("github.com/myorg/myrepo\nmk/fix")).toEqual({
          why: "merged in myorg/myrepo#42",
          heads: ["deadbeef"],
        });
      } finally {
        yield* rig.close();
      }
    }),
  ));

test("#19 cleanup: idleAgentsSweeper does not close an agent of a Run resumed after an earlier Disposition", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.make();
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const core = yield* rig.startCore();
          const terminalId = yield* rig.addAgent("impl");
          yield* core.report("impl", "idle");
          const run = yield* madeRun(rig.stateDir, {
            id: "r-resumed",
            state: "waiting",
            finished: null,
          });
          yield* recordLaunch({
            agent: "impl",
            output: `${run.dir}/out.json`,
            reused: false,
            runId: run.id,
            operation: "build",
            role: "implementer",
            workflow: "implement",
            harness: "claude",
            terminalId,
          });
          yield* recordDisposition(run.dir, {
            at: "2020-09-14T09:00:00Z",
            by: "mk",
            kind: "abandoned",
            ref: "",
            note: null,
          });
          yield* recordAudit(run.dir, {
            operation: "resume",
            request: "req-1",
            origin: "cli",
            asked: {},
            result: Controlled,
            value: {
              runId: run.id,
              control: "stop",
              set: false,
              applied: true,
              detail: "resumed",
              left: [],
            },
          });
          const now = yield* Clock.currentTimeMillis;
          const idle: IdleSince = new Map([[terminalId, now - 2 * 60 * 60_000]]);
          const finishedSince: FinishedSince = new Map();
          const herdr = new Herdr(rig.pluginEnv());
          const judged = yield* idleAgentsSweeper({
            stateDir: rig.stateDir,
            sessions: [{ herd: null, herdr }],
            runs: [run],
            idle,
            finishedSince,
            idleCloseMs: 60 * 60_000,
          }).judge;
          expect(judged.remove).toEqual([]);
          expect(judged.keep).toEqual([]);
        }),
        rig.close().pipe(Effect.ignore),
      );
    }),
  ));

test("#38 cleanup: runCheckoutsSweeper rechecks immediately when agent closes or bypassCache is true", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rig = yield* Rig.make();
      try {
        const run = yield* madeRun(rig.stateDir, {
          id: "r-co",
          state: "succeeded",
          finished: "2026-09-14T09:00:00Z",
        });
        const sub = `${run.dir}/sub-repo`;
        yield* fs.makeDirectory(sub, { recursive: true });
        expect((yield* shell("git", ["init", "-q", "-b", "main"], sub)).code).toBe(0);
        yield* recordLaunch({
          agent: "impl",
          output: `${run.dir}/out.json`,
          reused: false,
          runId: run.id,
          operation: "build",
          role: "implementer",
          workflow: "implement",
          harness: "claude",
          terminalId: "term-open",
        });
        const kept = keptVerdicts();
        let agents: Array<AgentInfo> = [
          {
            name: "impl",
            status: "idle",
            paneId: "p-1",
            terminalId: "term-open",
            cwd: rig.projectDir,
            foregroundCwd: rig.projectDir,
          },
        ];
        const session = {
          herdr: {
            agentList: () => Effect.succeed(agents),
          },
        };

        const first = yield* runCheckoutsSweeper({
          runs: [run],
          sessions: [session],
          kept,
        }).judge;
        expect(first.keep).toEqual([
          { kind: "run-checkout", target: sub, reason: "an agent of r-co is still open" },
        ]);
        expect(first.remove).toEqual([]);

        agents = [];
        const second = yield* runCheckoutsSweeper({
          runs: [run],
          sessions: [session],
          kept,
        }).judge;
        expect(second.keep).toEqual([]);
        expect(Arr.map(second.remove, (one) => one.target)).toEqual([sub]);

        agents = [
          {
            name: "impl",
            status: "idle",
            paneId: "p-1",
            terminalId: "term-open",
            cwd: rig.projectDir,
            foregroundCwd: rig.projectDir,
          },
        ];
        yield* runCheckoutsSweeper({ runs: [run], sessions: [session], kept }).judge;
        const bypassed = yield* runCheckoutsSweeper({
          runs: [run],
          sessions: [session],
          kept,
          bypassCache: true,
        }).judge;
        expect(bypassed.keep).toEqual([
          { kind: "run-checkout", target: sub, reason: "an agent of r-co is still open" },
        ]);
      } finally {
        yield* rig.close();
      }
    }),
  ));

test("#14a worktree: cutBranchCheckout prunes a vanished/prunable worktree instead of reusing its missing path", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rig = yield* Rig.make();
      try {
        expect((yield* shell("git", ["init", "-q", "-b", "master"], rig.projectDir)).code).toBe(0);
        expect(
          (yield* shell(
            "git",
            [
              "-c",
              "user.email=t@example.com",
              "-c",
              "user.name=t",
              "commit",
              "-q",
              "--allow-empty",
              "-m",
              "init",
            ],
            rig.projectDir,
          )).code,
        ).toBe(0);
        expect(
          (yield* shell(
            "git",
            ["remote", "add", "origin", "https://github.com/myorg/myrepo.git"],
            rig.projectDir,
          )).code,
        ).toBe(0);
        const oldPath = `${rig.root}/vanished-wt`;
        expect(
          (yield* shell("git", ["worktree", "add", "-b", "mk/vanished", oldPath], rig.projectDir))
            .code,
        ).toBe(0);
        yield* fs.remove(oldPath, { recursive: true });
        expect(yield* fs.exists(oldPath)).toBe(false);

        const checkout = yield* checkoutFor(new Herdr(rig.pluginEnv()), {
          stateDir: rig.stateDir,
          cwd: rig.projectDir,
          workflow: "implement",
          checkout: "branch",
          explicit: "mk/vanished",
          name: "vanished",
          inputs: {},
          login: "mk",
          fetches: false,
        }).pipe(Effect.provide(forgeHttpLayer));
        expect(checkout.refused).toBeNull();
        expect(checkout.cwd).not.toBe(oldPath);
        expect(yield* fs.exists(checkout.cwd)).toBe(true);
      } finally {
        yield* rig.close();
      }
    }),
  ));

test("#38 cleanup: worktreesSweeper invalidates keptVerdicts immediately when settling state changes or bypassCache is true", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rig = yield* Rig.make();
      try {
        expect((yield* shell("git", ["init", "-q", "-b", "master"], rig.projectDir)).code).toBe(0);
        expect(
          (yield* shell(
            "git",
            [
              "-c",
              "user.email=t@example.com",
              "-c",
              "user.name=t",
              "commit",
              "-q",
              "--allow-empty",
              "-m",
              "init",
            ],
            rig.projectDir,
          )).code,
        ).toBe(0);
        const origin = `${rig.root}/origin.git`;
        expect((yield* shell("git", ["init", "-q", "--bare", origin], rig.root)).code).toBe(0);
        expect(
          (yield* shell("git", ["remote", "add", "origin", origin], rig.projectDir)).code,
        ).toBe(0);
        expect((yield* shell("git", ["push", "-q", "origin", "master"], rig.projectDir)).code).toBe(
          0,
        );
        const wtPath = `${rig.root}/wt-settle`;
        expect(
          (yield* shell("git", ["worktree", "add", "-b", "mk/settle", wtPath], rig.projectDir))
            .code,
        ).toBe(0);
        expect((yield* shell("git", ["push", "-q", "origin", "mk/settle"], wtPath)).code).toBe(0);
        const stat = yield* fs.stat(`${wtPath}/.git`);
        const madeAt = stat.birthtime._tag === "Some" ? stat.birthtime.value.getTime() : 0;

        const run = yield* madeRun(rig.stateDir, {
          id: "r-wt",
          task: "task-wt",
          state: "succeeded",
          project: rig.projectDir,
          cwd: wtPath,
          branch: "mk/settle",
          mr: MR,
          worktree: {
            path: wtPath,
            branch: "mk/settle",
            managed_by: "git",
            created_by_collie: true,
            created_branch: true,
            created_on: null,
            workspace_id: null,
            made_at: madeAt,
            root_tab_id: null,
            root_pane_id: null,
          },
        });
        const kept = keptVerdicts();
        yield* rig.startCore();
        const herdr = new Herdr(rig.pluginEnv());

        const owedSettling = {
          owedAt: new Set([wtPath]),
          owedOn: new Set<string>(),
          landedAt: new Map(),
          landedOn: new Map(),
          openOn: new Map(),
          taskHolds: new Map([[wtPath, "its Task still owes work"]]),
          protect: new Set<string>(),
        };
        const first = yield* worktreesSweeper({
          herdr,
          stateDir: rig.stateDir,
          runs: [run],
          registered: [],
          cwd: rig.projectDir,
          settling: Effect.succeed(owedSettling),
          kept,
        }).judge;
        expect(first.keep).toEqual([
          { kind: "worktree", target: wtPath, reason: "its Task still owes work" },
        ]);
        expect(first.remove).toEqual([]);

        const landedSettling = {
          owedAt: new Set<string>(),
          owedOn: new Set<string>(),
          landedAt: new Map([[wtPath, { why: "merged in MyOrg/MyRepo#42", heads: [] }]]),
          landedOn: new Map(),
          openOn: new Map(),
          taskHolds: new Map(),
          protect: new Set<string>(),
        };
        const second = yield* worktreesSweeper({
          herdr,
          stateDir: rig.stateDir,
          runs: [run],
          registered: [],
          cwd: rig.projectDir,
          settling: Effect.succeed(landedSettling),
          kept,
        }).judge;
        expect(second.keep).toEqual([]);
        expect(Arr.map(second.remove, (one) => one.target)).toEqual([wtPath]);
      } finally {
        yield* rig.close();
      }
    }),
  ));

test("#36 worktree fromRuns & settlingOf: stopped Run worktree is released when a sibling Run merges the same branch via canonical slug", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rig = yield* Rig.make();
      try {
        expect((yield* shell("git", ["init", "-q", "-b", "master"], rig.projectDir)).code).toBe(0);
        expect(
          (yield* shell(
            "git",
            [
              "-c",
              "user.email=t@example.com",
              "-c",
              "user.name=t",
              "commit",
              "-q",
              "--allow-empty",
              "-m",
              "init",
            ],
            rig.projectDir,
          )).code,
        ).toBe(0);
        const origin = `${rig.root}/origin.git`;
        expect((yield* shell("git", ["init", "-q", "--bare", origin], rig.root)).code).toBe(0);
        expect(
          (yield* shell("git", ["remote", "add", "origin", origin], rig.projectDir)).code,
        ).toBe(0);
        expect((yield* shell("git", ["push", "-q", "origin", "master"], rig.projectDir)).code).toBe(
          0,
        );
        const wtPath = `${rig.root}/wt-stopped`;
        expect(
          (yield* shell("git", ["worktree", "add", "-b", "mk/shared-stop", wtPath], rig.projectDir))
            .code,
        ).toBe(0);
        expect(
          (yield* shell("git", ["push", "-q", "-u", "origin", "mk/shared-stop"], wtPath)).code,
        ).toBe(0);
        expect(
          (yield* shell(
            "git",
            ["remote", "set-url", "origin", "https://github.com/MyOrg/MyRepo.git"],
            rig.projectDir,
          )).code,
        ).toBe(0);
        const head = Str.trim((yield* shell("git", ["rev-parse", "HEAD"], wtPath)).stdout);
        const stat = yield* fs.stat(`${wtPath}/.git`);
        const madeAt = stat.birthtime._tag === "Some" ? stat.birthtime.value.getTime() : 0;

        const stoppedRun = yield* madeRun(rig.stateDir, {
          id: "r-stopped",
          task: "task-shared",
          state: "stopped",
          project: rig.projectDir,
          cwd: wtPath,
          branch: "mk/shared-stop",
          mr: null,
          worktree: {
            path: wtPath,
            branch: "mk/shared-stop",
            managed_by: "git",
            created_by_collie: true,
            created_branch: true,
            created_on: null,
            workspace_id: null,
            made_at: madeAt,
            root_tab_id: null,
            root_pane_id: null,
          },
        });
        const mergedSibling = yield* madeRun(rig.stateDir, {
          id: "r-merged-sibling",
          task: "task-shared",
          state: "succeeded",
          project: "/other/clone",
          cwd: "/other/clone",
          branch: "mk/shared-stop",
          mr: MR,
        });
        yield* writeMrStates(
          rig.stateDir,
          new Map([[MR_ID, "merged"]]),
          new Map([
            [
              MR_ID,
              {
                checks: { state: "passed" },
                head,
                read: "2026-11-16T10:00:00Z",
              },
            ],
          ]),
        );

        yield* rig.startCore();
        const herdr = new Herdr(rig.pluginEnv());
        const settling = yield* settlingOf({
          stateDir: rig.stateDir,
          runs: [stoppedRun, mergedSibling],
          views: [],
          tasks: [],
          protect: [],
        });
        const judged = yield* worktreesSweeper({
          herdr,
          stateDir: rig.stateDir,
          runs: [stoppedRun, mergedSibling],
          registered: [],
          cwd: rig.projectDir,
          settling: Effect.succeed(settling),
        }).judge;
        expect(judged.keep).toEqual([]);
        expect(Arr.map(judged.remove, (one) => one.target)).toEqual([wtPath]);
      } finally {
        yield* rig.close();
      }
    }),
  ));

test("#38 cleanup: settlingContextOf uses canonical repo slug so sibling MR merge invalidates KeptVerdicts immediately", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rig = yield* Rig.make();
      try {
        expect((yield* shell("git", ["init", "-q", "-b", "master"], rig.projectDir)).code).toBe(0);
        expect(
          (yield* shell(
            "git",
            [
              "-c",
              "user.email=t@example.com",
              "-c",
              "user.name=t",
              "commit",
              "-q",
              "--allow-empty",
              "-m",
              "init",
            ],
            rig.projectDir,
          )).code,
        ).toBe(0);
        const origin = `${rig.root}/origin.git`;
        expect((yield* shell("git", ["init", "-q", "--bare", origin], rig.root)).code).toBe(0);
        expect(
          (yield* shell("git", ["remote", "add", "origin", origin], rig.projectDir)).code,
        ).toBe(0);
        expect((yield* shell("git", ["push", "-q", "origin", "master"], rig.projectDir)).code).toBe(
          0,
        );
        const wtPath = `${rig.root}/wt-sibling-merge`;
        expect(
          (yield* shell(
            "git",
            ["worktree", "add", "-b", "mk/sibling-merge", wtPath],
            rig.projectDir,
          )).code,
        ).toBe(0);
        expect(
          (yield* shell("git", ["push", "-q", "-u", "origin", "mk/sibling-merge"], wtPath)).code,
        ).toBe(0);
        expect(
          (yield* shell(
            "git",
            ["remote", "set-url", "origin", "https://github.com/MyOrg/MyRepo.git"],
            rig.projectDir,
          )).code,
        ).toBe(0);
        const head = Str.trim((yield* shell("git", ["rev-parse", "HEAD"], wtPath)).stdout);
        const stat = yield* fs.stat(`${wtPath}/.git`);
        const madeAt = stat.birthtime._tag === "Some" ? stat.birthtime.value.getTime() : 0;

        const wtRun = yield* madeRun(rig.stateDir, {
          id: "r-wt-branch",
          task: "task-sibling",
          state: "succeeded",
          project: rig.projectDir,
          cwd: wtPath,
          branch: "mk/sibling-merge",
          mr: null,
          worktree: {
            path: wtPath,
            branch: "mk/sibling-merge",
            managed_by: "git",
            created_by_collie: true,
            created_branch: true,
            created_on: null,
            workspace_id: null,
            made_at: madeAt,
            root_tab_id: null,
            root_pane_id: null,
          },
        });
        const mrSibling = yield* madeRun(rig.stateDir, {
          id: "r-mr-sibling",
          task: "task-sibling",
          state: "succeeded",
          project: "/other/clone",
          cwd: "/other/clone",
          branch: "mk/sibling-merge",
          mr: MR,
        });
        yield* rig.startCore();
        const herdr = new Herdr(rig.pluginEnv());
        const kept = keptVerdicts();

        yield* writeMrStates(
          rig.stateDir,
          new Map([[MR_ID, "open"]]),
          new Map([
            [
              MR_ID,
              {
                checks: { state: "passed" },
                head,
                read: "2026-11-16T09:00:00Z",
              },
            ],
          ]),
        );
        const openSettling = yield* settlingOf({
          stateDir: rig.stateDir,
          runs: [wtRun, mrSibling],
          views: [],
          tasks: [],
          protect: [],
        });
        const first = yield* worktreesSweeper({
          herdr,
          stateDir: rig.stateDir,
          runs: [wtRun, mrSibling],
          registered: [],
          cwd: rig.projectDir,
          settling: Effect.succeed(openSettling),
          kept,
        }).judge;
        expect(first.keep).toEqual([
          { kind: "worktree", target: wtPath, reason: "MyOrg/MyRepo#42 is still open" },
        ]);
        expect(first.remove).toEqual([]);

        yield* writeMrStates(
          rig.stateDir,
          new Map([[MR_ID, "merged"]]),
          new Map([
            [
              MR_ID,
              {
                checks: { state: "passed" },
                head,
                read: "2026-11-16T10:00:00Z",
              },
            ],
          ]),
        );
        const mergedSettling = yield* settlingOf({
          stateDir: rig.stateDir,
          runs: [wtRun, mrSibling],
          views: [],
          tasks: [],
          protect: [],
        });
        const second = yield* worktreesSweeper({
          herdr,
          stateDir: rig.stateDir,
          runs: [wtRun, mrSibling],
          registered: [],
          cwd: rig.projectDir,
          settling: Effect.succeed(mergedSettling),
          kept,
        }).judge;
        expect(second.keep).toEqual([]);
        expect(Arr.map(second.remove, (one) => one.target)).toEqual([wtPath]);
      } finally {
        yield* rig.close();
      }
    }),
  ));
