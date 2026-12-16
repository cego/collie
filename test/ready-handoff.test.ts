import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Option, Schema, Stream } from "effect";
import { BoardSnapshot, cardActions, mrId, primaryAction, sectionOf } from "../src/board-model";
import { evidenceDir } from "../src/engine";
import { MergeRequests } from "../src/merge-requests";
import type { MrEntry } from "../src/merge-requests";
import { writeProject } from "../src/project";
import { Wired } from "../src/publication";
import { Host } from "../src/sdk";
import { writeTask } from "../src/task";
import { nowIso } from "../src/time";
import { appendVerification } from "../src/verify";
import { checked, TASK } from "./board.test-utils";
import { runEffect } from "./support/effect";
import { PROJECT } from "./support/forge";
import { fixtures } from "./support/host";
import { Rig } from "./support/recorder";
import { until, watching } from "./support/watching";

const MR = "https://gitlab.example.com/group/app/-/merge_requests/30";
const OTHER = "https://gitlab.example.com/group/app/-/merge_requests/31";
const HEAD = "abcdef123456";
const NEXT = "123456abcdef";
const SHARED = "feature/checkout";
const project = { installation: "test-install", id: "project-app" };
const wired = Schema.decodeUnknownEffect(Wired);
const snapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(BoardSnapshot));
let rig: Rig;
let host: ReturnType<typeof watching>;

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      host = watching(rig, undefined, {}, true, "250 millis");
      yield* (yield* FileSystem.FileSystem).writeFileString(
        `${host.dir()}/installation`,
        project.installation,
      );
    }),
  ),
);
afterEach(() => runEffect(rig.close()));

const onBoard = Effect.fn("test.readyBoard")(function* (
  target: string,
  mrs: ReadonlyArray<string>,
  workflow = "ready-handoff",
) {
  yield* writeProject({
    id: project.id,
    name: "App",
    created_at: TASK.created_at,
    repository: "gitlab.example.com/group/app",
    shared_branches: [{ name: "Checkout", branch: SHARED, created_at: TASK.created_at, by: "mk" }],
  });
  yield* writeTask({ ...TASK, workspace: null, cwd: rig.projectDir, project });
  const forge = yield* MergeRequests;
  const publish = (mr: string, over: MrEntry = {}) =>
    Effect.gen(function* () {
      const read = yield* nowIso;
      yield* forge.merge(
        new Map([
          [
            mrId(mr)!,
            {
              state: "open",
              head: mr === MR ? HEAD : NEXT,
              read,
              asked: read,
              target,
              checks: { state: "passed" },
              mergeable: { state: "mergeable", said: "approved" },
              ...over,
            },
          ],
        ]),
      );
    });
  const runs = yield* Effect.forEach(mrs, (mr) =>
    Effect.gen(function* () {
      const { runId } = yield* host.started(
        `${fixtures}/${workflow}.workflow.ts`,
        mr,
        { mr },
        TASK.id,
      );
      yield* until(
        () => host.status(runId),
        (run) => run?.status.status === "complete",
      );
      yield* appendVerification(evidenceDir(host.dir(), runId), {
        ...checked("unit", mr === MR ? HEAD : NEXT),
        run: runId,
      });
      yield* publish(mr);
      return runId;
    }),
  );
  const door = yield* host.door;
  yield* door.declare({ frontDoor: "desktop" });
  const read = () =>
    door.board().pipe(
      Stream.runHead,
      Effect.flatMap((first) => wired(Option.getOrThrow(first))),
      Effect.flatMap((message) => snapshot(message.wire)),
    );
  const ready = until(
    read,
    (board) =>
      board.tasks[0]?.mrs?.length === mrs.length && Arr.every(board.tasks[0].mrs, (mr) => mr.ready),
    120,
  );
  return { door, publish, runs, read, ready };
});

type Session = Parameters<typeof host.session>[1];
const inHost = <A, E>(work: Effect.Effect<A, E, Effect.Services<Session>>) =>
  host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab({
        installed: true,
        loggedIn: ["gitlab.example.com"],
        login: "mk",
        mrs: [
          { project: PROJECT.gitlab, iid: "30", state: "open", head: HEAD, approvers: ["alice"] },
          { project: PROJECT.gitlab, iid: "31", state: "open", head: NEXT, approvers: ["bob"] },
        ],
      });
      return yield* host.session(forge, work);
    }),
  );

test("two ready requests count once, then only the still-green handoff gives a human Go at its proved head", () =>
  inHost(
    Effect.gen(function* () {
      const {
        door,
        publish,
        runs: [first, second],
        read,
        ready,
      } = yield* onBoard("main", [MR, OTHER]);
      const board = yield* ready;
      expect(board.tasks).toHaveLength(1);
      expect(board.projects?.[0]?.needs).toBe(1);
      expect(board.tasks[0]?.releaseSet).toBeUndefined();
      expect(primaryAction(board.tasks[0]!)).toMatchObject({ kind: "offer" });
      const offered = yield* door.offers({ runId: first! });
      expect(offered[0]?.pinsHead).toBe(true);
      const releases = Arr.flatMap(cardActions(board.tasks[0]!), (action) =>
        action.kind === "offer" && action.offer.id === "release" && !action.offer.unavailable
          ? [action.offer.run]
          : [],
      );
      expect(releases).toEqual([first, second]);

      yield* publish(OTHER, { checks: { state: "failed", name: "test" } });
      const remaining = yield* until(
        read,
        (next) => next.tasks[0]?.mrs?.[1]?.checks?.state === "failed",
        120,
      );
      const card = remaining.tasks[0]!;
      expect(card.releaseSet).toBeUndefined();
      const shippingRuns = (task: typeof card) =>
        Arr.flatMap(cardActions(task), (action) =>
          action.kind === "offer" && !action.offer.unavailable ? [action.offer.run] : [],
        );
      expect(shippingRuns(card)).toEqual([first, first]);
      yield* publish(OTHER, { state: "closed" });
      const closed = yield* until(read, (next) => next.tasks[0]?.mrs?.[1]?.state === "closed", 120);
      expect(shippingRuns(closed.tasks[0]!)).toEqual([first, first]);
      expect(sectionOf(card)).toBe("ready-to-ship");
      expect(card.needs).toBe(true);
      expect(remaining.projects?.[0]?.needs).toBe(1);
      const action = primaryAction(card);
      if (action?.kind !== "offer") {
        throw new Error("expected a Release offer");
      }
      expect(action.offer).toMatchObject({ id: "release", run: first });
      const invoke = {
        runId: action.offer.run!,
        offer: action.offer.id,
        head: card.mrs![0]!.head!,
        input: {},
        request: "ship",
      };
      const started = yield* door.invoke(invoke);
      expect((yield* door.invoke(invoke)).runId).toBe(started.runId);
      expect((yield* host.status(started.runId))?.input).toMatchObject({
        mr: MR,
        head: HEAD,
        ship: "release",
      });
      expect((yield* (yield* Host).place(started.runId)).authority.started?.door).toBe("desktop");
      const working = yield* until(
        read,
        (next) => next.tasks[0]?.run === started.runId && sectionOf(next.tasks[0]) === "working",
        120,
      );
      expect(working.tasks[0]?.needs).toBeUndefined();
      expect(working.projects?.[0]?.needs).toBe(0);
    }),
  ));

test("the release set takes each reviewed head through its offer and refuses a changed member", () =>
  inHost(
    Effect.gen(function* () {
      const {
        door,
        ready,
        runs: [first, second],
      } = yield* onBoard("main", [MR, OTHER], "ready-set");
      const board = yield* ready;
      expect(board.projects?.[0]?.needs).toBe(1);
      expect(primaryAction(board.tasks[0]!)).toEqual({
        kind: "release-set",
        workflow: "ready-set",
        members: [
          { run: first!, offer: "release", mr: MR, head: HEAD },
          { run: second!, offer: "release", mr: OTHER, head: NEXT },
        ],
      });
      const reviewed = { [MR]: HEAD, [OTHER]: NEXT };
      const invoke = { runId: first!, offer: "release", input: {}, reviewed, request: "set" };
      const stale = yield* door
        .invoke({ ...invoke, request: "moved", reviewed: { [MR]: HEAD, [OTHER]: HEAD } })
        .pipe(Effect.result);
      expect(stale._tag).toBe("Failure");
      const started = yield* door.invoke(invoke);
      const run = yield* until(
        () => host.status(started.runId),
        (one) => one?.status.status === "complete",
      );
      expect(run?.input).toMatchObject({ mr: `${MR} ${OTHER}`, ship: "release" });
      expect((yield* (yield* Host).place(started.runId)).authority.started).toMatchObject({
        door: "desktop",
        reviewed,
        approvers: { [MR]: ["alice"], [OTHER]: ["bob"] },
      });
    }),
  ));

test("a Shared branch handoff needs you until checks fail or the request closes or merges", () =>
  inHost(
    Effect.gen(function* () {
      const { publish, ready, read } = yield* onBoard(SHARED, [MR]);
      const board = yield* ready;
      expect(board.tasks[0]?.target?.shared).toBe("Checkout");
      expect(board.tasks[0]?.needs).toBe(true);
      expect(board.tasks[0]?.offer?.id).toBe("merge");
      expect(board.projects?.[0]?.needs).toBe(1);
      for (const change of [
        { checks: { state: "failed", name: "test" } },
        { state: "closed" },
        { state: "merged" },
      ] as const) {
        yield* publish(MR);
        expect((yield* ready).tasks[0]?.needs).toBe(true);
        yield* publish(MR, change);
        const lost = yield* until(
          read,
          (next) =>
            "checks" in change
              ? next.tasks[0]?.checks?.state === "failed"
              : next.tasks[0]?.mrState === change.state,
          120,
        );
        expect(lost.tasks[0]?.needs).toBeUndefined();
        expect(lost.tasks[0]?.offer).toBeNull();
        expect(
          Arr.some(
            cardActions(lost.tasks[0]!),
            (action) => action.kind === "offer" && !action.offer.unavailable,
          ),
        ).toBe(false);
        expect(lost.projects?.[0]?.needs).toBe(0);
      }
    }),
  ));
