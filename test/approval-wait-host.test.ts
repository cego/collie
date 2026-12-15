import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Result, Schema, Stream, flow } from "effect";
import type { Scope } from "effect";
import type { PlatformServices } from "../src/platform";
import { BoardMessage } from "../src/board-model";
import type { TaskView } from "../src/board-model";
import { Rig } from "./support/recorder";
import { runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { fixtures } from "./support/host";
import { until, watching } from "./support/watching";
import { PROJECT } from "./support/forge";
import { writeTask } from "../src/task";
import type { FakeMr, ForgeModel } from "./support/forge";

const HEAD = Str.repeat("a", 40);
const MR = "https://gitlab.example.com/group/app/-/merge_requests/30";

const waitingMr: (over: Partial<FakeMr>) => FakeMr = (over) => ({
  project: PROJECT.gitlab,
  iid: "30",
  state: "open",
  head: HEAD,
  targetBranch: "feature/checkout-v2",
  mergeable: "unapproved",
  rules: [
    {
      name: "/apps/checkout/",
      codeOwner: true,
      required: 1,
      approvers: [],
      eligible: ["carol"],
    },
  ],
  ...over,
});

const forgeWith: (over: Partial<FakeMr>, more?: ReadonlyArray<FakeMr>) => ForgeModel = (
  over,
  more = [],
) => ({
  installed: true,
  loggedIn: ["gitlab.example.com"],
  login: "mk",
  mrs: [waitingMr(over), ...more],
});

const OTHER_MR = "https://gitlab.example.com/group/app/-/merge_requests/31";
const waitingOnCi: FakeMr = {
  project: PROJECT.gitlab,
  iid: "31",
  state: "open",
  head: HEAD,
  targetBranch: "feature/checkout-v2",
  mergeable: "running",
};

let rig: Rig;

beforeEach(() =>
  runLive(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
      );
      yield* installFakeSkills(rig.root);
    }),
  ),
);

afterEach(() => runLive(rig.close()));

const decoded = flow(
  Schema.decodeUnknownResult(Schema.fromJsonString(BoardMessage)),
  Result.getOrThrow,
);

const following = (board: Stream.Stream<BoardMessage | { readonly wire: string }, unknown>) =>
  Effect.gen(function* () {
    const shown = new Map<string, TaskView>();
    yield* board.pipe(
      Stream.runForEach((sent) =>
        Effect.sync(() => {
          const message = "wire" in sent ? decoded(sent.wire) : sent;
          if (message._tag === "Snapshot") {
            shown.clear();
            for (const task of message.tasks) {
              shown.set(task.id, task);
            }
          } else if (message._tag === "Upsert") {
            shown.set(message.task.id, message.task);
          } else if (message._tag === "Remove") {
            shown.delete(message.id);
          }
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    return (run: string) =>
      Option.getOrUndefined(Arr.findFirst([...shown.values()], (card) => card.runs.includes(run)));
  });

type Host = ReturnType<typeof watching>;

const named = <A, E, R>(what: string, waited: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(waited, () => Effect.die(new Error(`${what} never came`)));

const hosting = <A, E>(
  start: ForgeModel,
  work: (
    host: Host,
    forge: Effect.Success<ReturnType<Host["gitlab"]>>,
  ) => Effect.Effect<A, E, PlatformServices | Scope.Scope>,
) => {
  const host = watching(rig, undefined, { harness: "codex", model: "default" }, true);
  return host.runEffect(Effect.flatMap(host.gitlab(start), (forge) => work(host, forge)));
};

for (const [canApprove, mine, needs] of [
  [true, true, true],
  [false, false, undefined],
  [undefined, null, undefined],
] as const) {
  test(`a Task waiting on the forge's approval carries it, and needs you only where the forge says you may give it (${String(mine)})`, () =>
    hosting(forgeWith(canApprove === undefined ? {} : { canApprove }), (host, forge) =>
      host.session(
        forge,
        Effect.gen(function* () {
          const door = yield* host.door;
          const cardOf = yield* following(door.board());
          const { runId } = yield* host.started(`${fixtures}/awaits-review.workflow.ts`, "waits", {
            mr: MR,
            cwd: rig.projectDir,
            proved: HEAD,
          });
          const waiting = yield* until(
            () => Effect.sync(() => cardOf(runId)),
            (card) => card?.approval !== undefined,
            600,
          );
          expect(waiting!.approval).toEqual({
            mr: MR,
            forge: "gitlab",
            branch: "feature/checkout-v2",
            mine,
            rules: [
              {
                name: "the code owners of apps/checkout",
                kind: "code_owner",
                required: 1,
                given: 0,
                who: [{ kind: "user", name: "carol" }],
              },
            ],
          });
          expect(waiting!.needs).toBe(needs);

          yield* forge.set(
            forgeWith({
              mergeable: "yes",
              rules: [
                { name: "/apps/checkout/", codeOwner: true, required: 1, approvers: ["carol"] },
              ],
            }),
          );
          const approved = yield* until(
            () => Effect.sync(() => cardOf(runId)),
            (card) => card !== undefined && card.approval === undefined,
            600,
          );
          expect(approved!.needs).toBeUndefined();
        }).pipe(Effect.orDie),
      ),
    ));
}

const cardWhen = (
  cardOf: (run: string) => TaskView | undefined,
  run: string,
  what: string,
  done: (card: TaskView | undefined) => boolean,
) =>
  named(
    what,
    until(() => Effect.sync(() => cardOf(run)), done, 600),
  );

const startWaiting = (host: Host, request: string, mr: string, task?: string) =>
  host.started(
    `${fixtures}/awaits-review.workflow.ts`,
    request,
    { mr, cwd: rig.projectDir, proved: HEAD },
    task,
  );

test("a newer Run of the same Task waiting on CI does not hide an approval that is still yours to give", () =>
  hosting(forgeWith({ canApprove: true }, [waitingOnCi]), (host, forge) =>
    host.session(
      forge,
      Effect.gen(function* () {
        const cardOf = yield* following((yield* host.door).board());
        yield* writeTask({
          id: "task-checkout",
          workspace: null,
          label: "Project | Checkout",
          cwd: rig.projectDir,
          created_at: "2026-12-14T00:00:00.000Z",
        });
        const first = yield* startWaiting(host, "waits", MR, "task-checkout");
        yield* cardWhen(
          cardOf,
          first.runId,
          "the first Run's approval",
          (card) => card?.approval !== undefined,
        );
        const second = yield* startWaiting(host, "waits on ci", OTHER_MR, "task-checkout");
        yield* named(
          "the second Run's wait on CI",
          until(
            () => host.status(second.runId),
            (view) => view?.awaiting != null,
            600,
          ),
        );
        const card = yield* cardWhen(
          cardOf,
          second.runId,
          "the second Run on the first Run's card",
          (shown) => shown?.runs.includes(first.runId) === true,
        );
        expect(card).toMatchObject({ approval: { mr: MR }, needs: true });
      }).pipe(Effect.orDie),
    ),
  ));

test("a review that parks on changes requested no longer carries the approval it waited on", () =>
  hosting(forgeWith({ canApprove: true }), (host, forge) =>
    host.session(
      forge,
      Effect.gen(function* () {
        const cardOf = yield* following((yield* host.door).board());
        const { runId } = yield* startWaiting(host, "waits", MR);
        yield* cardWhen(cardOf, runId, "the approval", (card) => card?.approval?.mine === true);
        const { mergeable: _unapproved, ...waiting } = waitingMr({
          canApprove: true,
          changesRequested: true,
          rules: [{ name: "/apps/checkout/", codeOwner: true, required: 1, approvers: ["carol"] }],
        });
        yield* forge.set({ ...forgeWith({}), mrs: [waiting] });
        yield* named(
          "the park",
          until(
            () => host.status(runId),
            (view) => view?.parked != null,
            600,
          ),
        );
        const parked = yield* cardWhen(
          cardOf,
          runId,
          "the parked card",
          (card) => card !== undefined,
        );
        expect(parked?.approval).toBeUndefined();
      }).pipe(Effect.orDie),
    ),
  ));
