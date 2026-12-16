import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Option from "effect/Option";
import { afterEach, beforeEach, expect } from "bun:test";
import { Clock, Deferred, Effect, FileSystem, Order, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Rig } from "./support/recorder";
import { runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import type { FakeMr, ForgeModel } from "./support/forge";
import { fixtures } from "./support/host";
import { decodeWoke, until, watching } from "./support/watching";
import { HOLD, Registry, runDir, STOP } from "../src/engine";
import type { HostServices } from "../src/engine";
import { mrId, sectionOf } from "../src/board-model";
import type { MrPanel } from "../src/board-model";
import { settleWatches } from "../src/mr-watch";
import { readDispositions, recordDisposition } from "../src/disposition";
import { recordAudit } from "../src/audit";
import { Store } from "../src/store";
import { readWatchJournal, recordWatchEvent } from "../src/watch-journal";
import type { WatchEvent } from "../src/watch-journal";
import { epochMs } from "../src/time";
import { forgeOf } from "../src/forge/forge";
import { MERGE_SYNC_MS, readForge, watchedMr } from "../src/merges";
import type { MrPanels } from "../src/merges";
import { shell } from "../src/mr";
import type { Runner } from "../src/mr";
import type { ChildProcessSpawner } from "effect/process";
import { QUIET_MS } from "../src/mr-watch-model";
import { shardedTest } from "./support/sharded";

export const SHARES = 4;

export const register = (share: number) => {
  const test = shardedTest(share, SHARES);

  const PROJECT = "gitlab.cego.dk/mk/collie";
  const mrUrl = (iid: string) => `https://${PROJECT}/-/merge_requests/${iid}`;
  const WATCHED = mrUrl("7");
  const UNWATCHED = mrUrl("8");
  const H1 = "1111111111111111111111111111111111111111";
  const H2 = "2222222222222222222222222222222222222222";
  const H3 = "3333333333333333333333333333333333333333";

  let rig: Rig;
  let host: ReturnType<typeof watching>;

  beforeEach(() =>
    runLive(
      Effect.gen(function* () {
        rig = yield* Rig.make();
        host = watching(rig);
        yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
        );
        yield* installFakeSkills(rig.root);
      }),
    ),
  );

  afterEach(() => runLive(rig.close()));

  const mr: (iid: string, over?: Partial<FakeMr>) => FakeMr = (iid, over = {}) => ({
    project: PROJECT,
    iid,
    state: "open",
    head: H1,
    author: "ann",
    checks: [{ name: "test", state: "passed" }],
    ...over,
  });

  const OPEN: ForgeModel = {
    installed: true,
    loggedIn: ["gitlab.cego.dk"],
    login: "mk",
    mrs: [mr("7"), mr("8")],
    ancestry: { [H2]: [H1], [H3]: [H2] },
  };
  const PUSHED: ForgeModel = { ...OPEN, mrs: [mr("7", { head: H2 }), mr("8")] };
  const PUSHED_AGAIN: ForgeModel = { ...OPEN, mrs: [mr("7", { head: H3 }), mr("8")] };

  const gitlab = Effect.suspend(() => host.gitlab(OPEN));
  type Forge = Effect.Success<typeof gitlab>;
  const session: ReturnType<typeof watching>["session"] = (forge, work) =>
    host.session(forge, work);
  const watchingMerges = Effect.suspend(() => host.mergeWatched);
  const started = (name: string, request: string, input: Parameters<typeof host.started>[2]) =>
    Effect.map(
      Effect.suspend(() => host.started(`${fixtures}/${name}.workflow.ts`, request, input)),
      (one) => one.runId,
    );
  const status = (runId: string) => Effect.suspend(() => host.status(runId));
  const watchOf = (runId: string, target: string = WATCHED) =>
    Effect.suspend(() => host.watchOf(runId, target));
  const agentStarts = Effect.suspend(() => host.agentStarts);
  const runEffect: ReturnType<typeof watching>["runEffect"] = (effect, paced) =>
    host.runEffect(effect, paced);

  const reads = (forge: Forge, iid: string) =>
    Arr.filter(forge.requests(), (one) =>
      new RegExp(`/merge_requests/${iid}(?:[/?]|$)`).test(decodeURIComponent(one.url)),
    ).length;

  const tagged = <T extends WatchEvent["_tag"]>(events: ReadonlyArray<WatchEvent>, tag: T) =>
    Arr.filter(events, (event): event is Extract<WatchEvent, { _tag: T }> => event._tag === tag);

  const pollsIn = (events: ReadonlyArray<WatchEvent>) =>
    Arr.filter(
      events,
      (event): event is Extract<WatchEvent, { _tag: "poll" }> =>
        event._tag === "poll" && event.mr === mrId(WATCHED),
    );

  const readLogLines = (runId: string) =>
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      Effect.map(
        fs
          .readFileString(`${host.dir()}/runs/${runId}/log.txt`)
          .pipe(Effect.orElseSucceed(() => "")),
        (text) => Str.split(text, "\n"),
      ),
    );

  const roundsOf = (runId: string) =>
    Effect.map(readLogLines(runId), (lines) =>
      Arr.filter(lines, (line) => /round-\d+: \S+ -> \S+/.test(line)),
    );

  test("a Run waits on its merge request with no agent, and resumes once on a new head after the quiet period, reading nothing more", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        yield* session(
          forge,
          Effect.gen(function* () {
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* started("targeted", "u1", { target: UNWATCHED });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            yield* watchingMerges;
            yield* Effect.sleep("6 minutes");
            expect((yield* status(runId))?.status.status).toBe("suspended");

            yield* forge.set(PUSHED);
            const seen = yield* until(
              () => watchOf(runId),
              (row) => row?.observed?.head === H2,
            );
            const done = yield* until(
              () => status(runId),
              (view) => view?.status.status === "complete",
            );
            const resumedAt = yield* Clock.currentTimeMillis;

            expect(resumedAt - seen!.observed!.since).toBeGreaterThanOrEqual(QUIET_MS);
            const value = done?.status.status === "complete" ? done.status.value : null;
            expect(yield* decodeWoke(value)).toEqual({
              _tag: "Changed",
              change: {
                head: H2,
                previous: H1,
                newHead: true,
                comments: [],
                pipeline: "passed",
                forcePush: false,
              },
            });
            // WARNING: a round reads and judges !7 first, so the Run can complete before that round reads !8.
            const [seven] = yield* until(
              () => Effect.sync(() => [reads(forge, "7"), reads(forge, "8")] as const),
              ([seven, eight]) => seven === eight,
            );
            expect(seven).toBeGreaterThan(0);
            expect(yield* agentStarts).toEqual([]);
            expect(
              yield* until(
                () => watchOf(runId),
                (row) => row === null,
              ),
            ).toBeNull();
          }),
        );
      }),
    ));

  test("a watched merge request is read first and judged as it is read, before a slow read of another one in the same round", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const services = yield* Effect.context<never>();
        forge.before((url) =>
          /\/merge_requests\/8(?:[/?]|$)/.test(decodeURIComponent(url))
            ? Effect.runPromiseWith(services)(TestClock.adjust("4 minutes"))
            : Promise.resolve(),
        );
        yield* session(
          forge,
          Effect.gen(function* () {
            yield* started("targeted", "u1", { target: UNWATCHED });
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            yield* forge.set(PUSHED);
            yield* watchingMerges;
            yield* until(
              () => readWatchJournal(host.dir()),
              (events) =>
                Arr.some(tagged(events, "observed"), (one) => one.run === runId && one.head === H2),
            );
            yield* TestClock.adjust(QUIET_MS);
            yield* until(
              () => status(runId),
              (view) => view?.status.status === "complete",
            );
            const journal = yield* until(
              () => readWatchJournal(host.dir()),
              (events) =>
                Option.match(
                  Arr.findFirstIndex(events, (one) => one._tag === "woke" && one.run === runId),
                  {
                    onNone: () => false,
                    onSome: (at) =>
                      Arr.some(
                        events.slice(at),
                        (one) => one._tag === "poll" && one.mr === mrId(UNWATCHED),
                      ),
                  },
                ),
            );
            const woken = Arr.filter(tagged(journal, "woke"), (one) => one.run === runId);
            expect(Arr.map(woken, (one) => one.head)).toEqual([H2]);
            const wokeAt = journal.indexOf(woken[0]!);
            const round = Option.getOrThrow(
              Arr.findLast(pollsIn(journal.slice(0, wokeAt)), (one) => one.head === H2),
            ).at;
            const other = Arr.findFirstIndex(
              journal,
              (one) => one._tag === "poll" && one.mr === mrId(UNWATCHED) && one.at === round,
            );
            expect(Option.getOrThrow(other)).toBeGreaterThan(wokeAt);
          }),
        );
      }),
    ));

  test("a new head's quiet period counts from the forge's answer, so a round longer than the quiet period still wakes the Run at its next read", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const services = yield* Effect.context<never>();
        const answered: Array<number> = [];
        const slow = (iid: string, minutes: number) => (url: string) =>
          new RegExp(`/merge_requests/${iid}(?:[/?]|$)`).test(decodeURIComponent(url))
            ? Effect.runPromiseWith(services)(
                TestClock.adjust(`${minutes} minutes`).pipe(
                  Effect.andThen(Clock.currentTimeMillis),
                  Effect.map((at) => void (iid === "7" && answered.push(at))),
                ),
              )
            : null;
        forge.before((url) => slow("7", 2)(url) ?? slow("8", 7)(url) ?? Promise.resolve());
        yield* session(
          forge,
          Effect.gen(function* () {
            yield* started("targeted", "u1", { target: UNWATCHED });
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            yield* forge.set(PUSHED);
            yield* watchingMerges;
            yield* until(
              () => readWatchJournal(host.dir()),
              (events) =>
                Arr.some(tagged(events, "observed"), (one) => one.run === runId && one.head === H2),
            );
            yield* TestClock.adjust(QUIET_MS);
            yield* until(
              () => status(runId),
              (view) => view?.status.status === "complete",
            );
            const journal = yield* readWatchJournal(host.dir());
            const asked = Option.getOrThrow(
              Arr.findFirst(pollsIn(journal), (one) => one.head === H2),
            );
            const observed = Option.getOrThrow(
              Arr.findFirst(
                tagged(journal, "observed"),
                (one) => one.run === runId && one.head === H2,
              ),
            );
            expect(observed.since - epochMs(asked.at)).toBeGreaterThanOrEqual(2 * 60_000);
            const woken = Arr.filter(tagged(journal, "woke"), (one) => one.run === runId);
            expect(Arr.map(woken, (one) => one.head)).toEqual([H2]);
            expect(epochMs(woken[0]!.at) - observed.since).toBeGreaterThanOrEqual(QUIET_MS);
            const eligible = Option.getOrThrow(
              Arr.findFirst(answered, (at) => at - observed.since >= QUIET_MS),
            );
            expect(epochMs(woken[0]!.at)).toBeGreaterThanOrEqual(eligible);
            const sinceSeen = journal.slice(journal.indexOf(observed), journal.indexOf(woken[0]!));
            expect(Arr.some(pollsIn(sinceSeen), (one) => one.head === H2)).toBe(true);
            const slowReads = Arr.filter(
              journal.slice(0, journal.indexOf(woken[0]!)),
              (one) => one._tag === "poll" && one.mr === mrId(UNWATCHED),
            );
            expect(slowReads).toHaveLength(1);
          }),
        );
      }),
    ));

  test("a refreshed merge request is kept as read when the forge answered, and its attempt when it was asked", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const services = yield* Effect.context<never>();
        forge.before((url) =>
          /\/merge_requests\/7(?:[/?]|$)/.test(decodeURIComponent(url))
            ? Effect.runPromiseWith(services)(TestClock.adjust("2 minutes"))
            : Promise.resolve(),
        );
        const slowRemote: Runner<ChildProcessSpawner.ChildProcessSpawner> = (cmd, args, cwd) =>
          cmd === "git" && args[0] === "remote"
            ? Effect.as(TestClock.adjust("2 minutes"), {
                code: 0,
                stdout: `git@gitlab.cego.dk:mk/collie.git\n`,
                stderr: "",
              })
            : shell(cmd, args, cwd);
        yield* session(
          forge,
          Effect.gen(function* () {
            const panels: MrPanels = new Map();
            const called = yield* Clock.currentTimeMillis;
            yield* watchedMr({
              stateDir: host.dir(),
              panels,
              target: "mr:7",
              cwd: rig.projectDir,
              run: slowRemote,
              now: called,
              fresh: true,
            });
            const id = mrId(WATCHED)!;
            const kept = (yield* readForge(host.dir())).get(id);
            const asked = epochMs(kept!.asked!);
            expect(asked - called).toBeGreaterThanOrEqual(2 * 60_000);
            expect(panels.get(id)!.at - asked).toBeGreaterThanOrEqual(2 * 60_000);
            expect(epochMs(kept!.read!)).toBe(panels.get(id)!.at);
          }),
        );
      }),
    ));

  test("a host killed while a Run waits leaves it waiting, and the next host wakes it once, on time from what the first one saw", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const { runId, since } = yield* session(
          forge,
          Effect.gen(function* () {
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            yield* forge.set(PUSHED);
            yield* watchingMerges;
            const seen = yield* until(
              () => watchOf(runId),
              (row) => row?.observed?.head === H2,
            );
            return { runId, since: seen!.observed!.since };
          }),
        );
        yield* Effect.sleep("3 minutes");
        yield* session(
          forge,
          Effect.gen(function* () {
            expect((yield* status(runId))?.status.status).toBe("suspended");
            expect((yield* watchOf(runId))?.observed?.head).toBe(H2);
            yield* watchingMerges;
            const done = yield* until(
              () => status(runId),
              (view) => view?.status.status === "complete",
            );
            const resumedAt = yield* Clock.currentTimeMillis;
            // WARNING: measured from the first host's sighting, not this host's own first read.
            expect(resumedAt - since).toBeLessThan(QUIET_MS + 2 * MERGE_SYNC_MS);
            const value = done?.status.status === "complete" ? done.status.value : null;
            expect((yield* decodeWoke(value))._tag).toBe("Changed");
            expect(yield* agentStarts).toEqual([]);
          }),
        );
      }),
    ));

  test("a Run waiting on its author for two days reads so on its card, is never overdue or Needs you, and its stop ends its demand", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const runId = yield* session(
          forge,
          Effect.gen(function* () {
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            return runId;
          }),
        );
        yield* TestClock.adjust("48 hours");
        yield* Effect.sleep("1 minute");
        yield* session(
          forge,
          Effect.gen(function* () {
            const { board } = yield* watchingMerges;
            yield* Effect.sleep("6 minutes");
            const { views } = yield* board;
            const card = Arr.findFirst(views, (view) =>
              Arr.some(view.runs, (one) => one === runId),
            );
            expect(Option.getOrThrow(card).sentence).toBe(
              "Waiting for the author to change mk/collie!7.",
            );
            expect(sectionOf(Option.getOrThrow(card))).not.toBe("needs-you");
            expect((yield* status(runId))?.status.status).toBe("suspended");
            expect(Arr.filter(host.toasts, (title) => /needs you|opened/.test(title))).toEqual([]);
            const registry = yield* Registry;
            yield* registry.control({ runId, control: STOP, set: true });
            const stopped = yield* watchOf(runId);
            expect(stopped).not.toBeNull();
            yield* forge.set(PUSHED);
            yield* Effect.sleep("10 minutes");
            const after = yield* watchOf(runId);
            expect(after?.observed ?? null).toEqual(stopped?.observed ?? null);
            expect(after?.woke ?? null).toBeNull();
          }),
        );
      }),
    ));

  test("a Review stopped, abandoned and resumed keeps its Watch, waking once on each of two pushes by the background poll alone", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const runId = yield* session(
          forge,
          Effect.gen(function* () {
            const registry = yield* Registry;
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
              rounds: 2,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            yield* registry.control({ runId, control: STOP, set: true });
            yield* recordDisposition(runDir(host.dir(), runId), {
              at: "2026-11-26T10:22:28Z",
              by: "cli:recovery",
              kind: "abandoned",
              ref: "",
              note: null,
            });
            yield* registry.resume(runId);
            yield* recordAudit(runDir(host.dir(), runId), {
              operation: "resume",
              request: "resume-1",
              origin: "cli",
              result: Schema.Struct({}),
              value: {},
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            return runId;
          }),
        );
        yield* session(
          forge,
          Effect.gen(function* () {
            const { board } = yield* watchingMerges;
            yield* forge.set(PUSHED);
            const seen = yield* until(
              () => watchOf(runId),
              (row) => row?.observed?.head === H2,
            );
            yield* until(
              () => watchOf(runId),
              (row) => row?.name === "round-2",
            );
            const wokeAt = yield* Clock.currentTimeMillis;
            expect(wokeAt - seen!.observed!.since).toBeGreaterThanOrEqual(QUIET_MS);
            expect(wokeAt - seen!.observed!.since).toBeLessThan(QUIET_MS + 2 * 60_000);
            yield* Effect.sleep("20 minutes");
            const waiting = yield* until(
              () => watchOf(runId),
              (row) => row?.name === "round-2",
            );
            expect(waiting!.observed?.head).toBe(H2);
            expect(waiting!.woke ?? null).toBeNull();
            expect((yield* status(runId))?.status.status).toBe("suspended");

            const { views } = yield* board;
            const card = Option.getOrThrow(
              Arr.findFirst(views, (view) => Arr.some(view.runs, (one) => one === runId)),
            );
            expect(card.sentence).toBe("Waiting for the author to change mk/collie!7.");
            const entry = Arr.findFirst(card.mrs ?? [], (one) => one.id === mrId(WATCHED));
            expect(Option.getOrThrow(entry).settled).toBeNull();
            expect(
              Arr.map(
                yield* readDispositions(runDir(host.dir(), runId)).pipe(
                  Effect.orElseSucceed(() => []),
                ),
                (line) => line.kind,
              ),
            ).toContain("abandoned");

            yield* forge.set(PUSHED_AGAIN);
            yield* until(
              () => status(runId),
              (view) => view?.status.status === "complete",
            );
            const rounds = yield* roundsOf(runId);
            expect([
              ...new Set(Arr.map(rounds, (line) => Str.replace(/^.*?round-\d+: /, "")(line))),
            ]).toEqual([`${H1} -> ${H2}`, `${H2} -> ${H3}`]);
            expect(yield* agentStarts).toEqual([]);
            expect(reads(forge, "7")).toBeGreaterThan(0);
          }),
        );
      }),
    ));

  test("a host restarting inside the quiet window wakes the resumed Run at the deadline the first host set, with no detail reader", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const { runId, since } = yield* session(
          forge,
          Effect.gen(function* () {
            const registry = yield* Registry;
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
              rounds: 2,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            yield* registry.control({ runId, control: STOP, set: true });
            yield* recordDisposition(runDir(host.dir(), runId), {
              at: "2026-11-26T10:22:28Z",
              by: "cli:recovery",
              kind: "abandoned",
              ref: "",
              note: null,
            });
            yield* registry.resume(runId);
            yield* recordAudit(runDir(host.dir(), runId), {
              operation: "resume",
              request: "resume-1",
              origin: "cli",
              result: Schema.Struct({}),
              value: {},
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            yield* forge.set(PUSHED);
            yield* watchingMerges;
            const seen = yield* until(
              () => watchOf(runId),
              (row) => row?.observed?.head === H2,
            );
            return { runId, since: seen!.observed!.since };
          }),
        );
        yield* Effect.sleep("3 minutes");
        yield* session(
          forge,
          Effect.gen(function* () {
            yield* watchingMerges;
            expect((yield* status(runId))?.status.status).toBe("suspended");
            expect((yield* watchOf(runId))?.observed?.head).toBe(H2);
            yield* until(
              () => watchOf(runId),
              (row) => row?.name === "round-2",
            );
            const wokeAt = yield* Clock.currentTimeMillis;
            expect(wokeAt - since).toBeGreaterThanOrEqual(QUIET_MS);
            expect(wokeAt - since).toBeLessThan(QUIET_MS + 2 * MERGE_SYNC_MS);
            expect(yield* agentStarts).toEqual([]);
          }),
        );
      }),
    ));

  test("a wake a dead host persisted is delivered once by the next host, with no panel and no second round", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const runId = yield* session(
          forge,
          Effect.gen(function* () {
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            const store = yield* Store;
            yield* store.wake(runId, "round-1", {
              _tag: "Changed",
              change: {
                head: H2,
                previous: H1,
                newHead: true,
                comments: [],
                pipeline: "passed",
                forcePush: false,
              },
            });
            return runId;
          }),
        );
        yield* forge.set(PUSHED_AGAIN);
        yield* session(
          forge,
          Effect.gen(function* () {
            yield* watchingMerges;
            const done = yield* until(
              () => status(runId),
              (view) => view?.status.status === "complete",
            );
            expect(
              yield* decodeWoke(done?.status.status === "complete" ? done.status.value : null),
            ).toEqual({
              _tag: "Changed",
              change: {
                head: H2,
                previous: H1,
                newHead: true,
                comments: [],
                pipeline: "passed",
                forcePush: false,
              },
            });
            expect(yield* watchOf(runId)).toBeNull();
            expect(yield* agentStarts).toEqual([]);
            const woken = tagged(yield* readWatchJournal(host.dir()), "woke");
            expect(Arr.map(woken, (event) => [event.run, event.head])).toEqual([[runId, H2]]);
          }),
        );
      }),
    ));

  test("a Watch of a merge request recorded in production is still read by the restarted host, and ends once", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${host.dir()}/board`, { recursive: true });
        yield* fs.writeFileString(
          `${host.dir()}/board/mr-states.json`,
          `{"${mrId(WATCHED)!}":{"state":"in-prod","read":"2026-01-01T00:00:00Z","asked":"2026-01-01T00:00:00Z"}}`,
        );
        const forge = yield* host.gitlab({
          ...OPEN,
          mrs: [mr("7", { state: "merged" }), mr("8")],
        });
        const runId = yield* session(
          forge,
          Effect.gen(function* () {
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            return runId;
          }),
        );
        yield* session(
          forge,
          Effect.gen(function* () {
            yield* watchingMerges;
            const done = yield* until(
              () => status(runId),
              (view) => view?.status.status === "complete" || view?.status.status === "failed",
            );
            expect(
              yield* decodeWoke(done?.status.status === "complete" ? done.status.value : null),
            ).toEqual({ _tag: "Ended", state: "merged" });
            expect(yield* watchOf(runId)).toBeNull();
          }),
        );
      }),
    ));

  for (const [control, said] of [
    [STOP, "stopped"],
    [HOLD, "held"],
  ] as const) {
    test(`a Watch's answer read while the Run is ${said} banks no head and wakes nothing`, () =>
      runEffect(
        Effect.gen(function* () {
          const forge = yield* gitlab;
          const runId = yield* session(
            forge,
            Effect.gen(function* () {
              const runId = yield* started("watches-mr", "w1", {
                target: WATCHED,
                head: H1,
                cwd: rig.projectDir,
              });
              yield* until(
                () => watchOf(runId),
                (row) => row !== null,
              );
              return runId;
            }),
          );
          yield* session(
            forge,
            Effect.gen(function* () {
              const registry = yield* Registry;
              yield* watchingMerges;
              yield* Effect.sleep("6 minutes");
              expect((yield* watchOf(runId))?.observed?.head).toBe(H1);
              const context = yield* Effect.context();
              const signal = Effect.runSyncWith(context);
              const awaited = Effect.runPromiseWith(context);
              const gate = yield* Deferred.make<void>();
              const reached = yield* Deferred.make<void>();
              let blocked = false;
              forge.before((url) => {
                if (blocked || !Str.endsWith("merge_requests/7")(decodeURIComponent(url))) {
                  return Promise.resolve();
                }
                blocked = true;
                signal(Deferred.succeed(reached, undefined));
                return awaited(Deferred.await(gate));
              });
              yield* forge.set(PUSHED);
              yield* Deferred.await(reached);
              yield* registry.control({ runId, control, set: true });
              yield* Deferred.succeed(gate, undefined);
              yield* Effect.sleep("2 minutes");
              const row = yield* watchOf(runId);
              expect(row?.observed?.head).toBe(H1);
              expect(row?.woke ?? null).toBeNull();
              expect((yield* status(runId))?.parked ?? null).toBeNull();
              expect((yield* status(runId))?.status.status).toBe("suspended");
            }),
          );
        }),
      ));
  }

  test("a Stop landing while one Run's answer is written keeps the next Run's answer out", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const runs = yield* session(
          forge,
          Effect.gen(function* () {
            const first = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            const second = yield* started("watches-mr", "w2", {
              target: UNWATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(first),
              (row) => row !== null,
            );
            yield* until(
              () => watchOf(second, UNWATCHED),
              (row) => row !== null,
            );
            return { first, second };
          }),
        );
        yield* session(
          forge,
          Effect.gen(function* () {
            const store = yield* Store;
            const registry = yield* Registry;
            const hosted = yield* Effect.context<HostServices>();
            const now = yield* Clock.currentTimeMillis;
            const rows = yield* store.outstanding;
            const parked: Array<string> = [];
            const panel: MrPanel = {
              _tag: "Details",
              iid: "7",
              project: PROJECT,
              title: "A review",
              state: "open",
              author: "ann",
              assignees: [],
              sourceBranch: "follow",
              targetBranch: "master",
              pipeline: "passed",
              checks: { state: "passed" },
              approvals: "",
              unresolved: false,
              notes: 0,
              headSha: H1,
              head: H1,
              mergedSha: "",
              updatedAt: now,
              url: WATCHED,
            };
            yield* settleWatches({
              panels: new Map([
                [mrId(WATCHED)!, { at: now, panel }],
                [
                  mrId(UNWATCHED)!,
                  {
                    at: now,
                    panel: {
                      _tag: "Unavailable",
                      reason: "the forge did not answer",
                      transient: true,
                    },
                  },
                ],
              ]),
              now,
              rows: Arr.sortWith(rows, (row) => (row.run === runs.first ? 0 : 1), Order.Number),
              watches: {
                outstanding: store.outstanding,
                observe: (run, name, observed) =>
                  store.observe(run, name, observed).pipe(
                    Effect.andThen(
                      registry.control({ runId: runs.second, control: STOP, set: true }).pipe(
                        Effect.provideContext(hosted),
                        Effect.orElseSucceed(() => undefined),
                        Effect.asVoid,
                      ),
                    ),
                  ),
                unavailable: (run) => Effect.sync(() => parked.push(run)),
                still: (run) =>
                  Effect.map(registry.view(run), (view) => !(view?.controls ?? []).includes(STOP)),
                wake: (run, name, woke) =>
                  registry.wake(run, name, woke).pipe(Effect.provideContext(hosted)),
              },
              event: recordWatchEvent(host.dir()),
            });
            const observed = tagged(yield* readWatchJournal(host.dir()), "observed");
            expect(parked).toEqual([]);
            expect(Arr.map(observed, (one) => one.run)).toEqual([runs.first]);
            expect((yield* status(runs.second))?.controls ?? []).toContain(STOP);
            expect(
              Arr.map(yield* store.watches([mrId(UNWATCHED)!]), (row) => row.observed),
            ).toEqual([null]);
          }),
        );
      }),
    ));

  test("a poll's attempts count only the reads it made, not a concurrent one", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const runId = yield* session(
          forge,
          Effect.gen(function* () {
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            return runId;
          }),
        );
        yield* session(
          forge,
          Effect.gen(function* () {
            yield* watchingMerges;
            yield* Effect.sleep("6 minutes");
            const context = yield* Effect.context();
            const signal = Effect.runSyncWith(context);
            const awaited = Effect.runPromiseWith(context);
            const gate = yield* Deferred.make<void>();
            const reached = yield* Deferred.make<void>();
            const read = yield* Deferred.make<void>();
            let blocked = false;
            forge.before((url) => {
              if (blocked || !Str.endsWith("merge_requests/7")(decodeURIComponent(url))) {
                return Promise.resolve();
              }
              blocked = true;
              signal(Deferred.succeed(reached, undefined));
              return awaited(Deferred.await(gate));
            });
            yield* Effect.forkScoped(
              Effect.gen(function* () {
                yield* Deferred.await(reached);
                const other = { project: PROJECT, iid: "8" };
                yield* forgeOf(other).details(other, rig.projectDir, shell);
                yield* Deferred.succeed(read, undefined);
              }),
            );
            yield* forge.set(PUSHED);
            yield* Deferred.await(reached);
            yield* Deferred.await(read);
            yield* Deferred.succeed(gate, undefined);
            yield* Effect.sleep("2 minutes");
            const polls = pollsIn(yield* readWatchJournal(host.dir()));
            expect(polls.length).toBeGreaterThan(0);
            expect(Arr.reduce(polls, 0, (total, one) => total + one.attempts)).toBe(
              reads(forge, "7"),
            );
            for (const poll of polls) {
              expect(poll.forge).toBe("gitlab.cego.dk");
              expect(poll.rateLimit).toBe(0);
            }
            expect(runId).toStartWith("run-");
          }),
        );
      }),
    ));

  test("a poll's attempts count the request the forge retried, and the rate limit it answered", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const runId = yield* session(
          forge,
          Effect.gen(function* () {
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            return runId;
          }),
        );
        yield* session(
          forge,
          Effect.gen(function* () {
            yield* watchingMerges;
            yield* Effect.sleep("6 minutes");
            const before = reads(forge, "7");
            let limited = false;
            forge.after((url, _init, response) => {
              const asked = decodeURIComponent(url);
              if (limited || !Str.endsWith("merge_requests/7")(asked)) {
                return Promise.resolve(response);
              }
              limited = true;
              return Promise.resolve(
                new Response('{"message":"Too many requests"}', {
                  status: 429,
                  headers: { "content-type": "application/json", "retry-after": "0" },
                }),
              );
            });
            yield* until(
              () => watchOf(runId),
              () => reads(forge, "7") > before,
            );
            yield* Effect.sleep("1 minute");
            const poll = Option.getOrUndefined(
              Arr.findLast(
                tagged(yield* readWatchJournal(host.dir()), "poll"),
                (event) => event.result === "read",
              ),
            );
            expect(poll?.attempts).toBe(reads(forge, "7") - before);
            expect(poll?.attempts).toBe(4);
            expect(poll?.rateLimit).toBe(1);
            expect(runId).toStartWith("run-");
          }),
        );
      }),
    ));

  test("a held Run's Watch asks for nothing until the hold is released, then takes the head it missed", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const runId = yield* session(
          forge,
          Effect.gen(function* () {
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            return runId;
          }),
        );
        yield* session(
          forge,
          Effect.gen(function* () {
            const registry = yield* Registry;
            yield* watchingMerges;
            yield* Effect.sleep("6 minutes");
            const before = yield* watchOf(runId);
            expect(before?.observed?.head).toBe(H1);
            yield* registry.control({ runId, control: HOLD, set: true });
            yield* forge.set(PUSHED);
            yield* Effect.sleep("20 minutes");
            const held = yield* watchOf(runId);
            expect(held?.observed?.head).toBe(H1);
            expect(held?.woke ?? null).toBeNull();
            expect((yield* status(runId))?.status.status).toBe("suspended");

            yield* registry.control({ runId, control: HOLD, set: false });
            yield* until(
              () => watchOf(runId),
              (row) => row?.observed?.head === H2,
            );
            yield* Effect.sleep("6 minutes");
            yield* until(
              () => status(runId),
              (view) => view?.status.status === "complete",
            );
            expect(yield* agentStarts).toEqual([]);
          }),
        );
      }),
    ));

  test("a wake the Run's control refuses is not recorded as a review start", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        yield* session(
          forge,
          Effect.gen(function* () {
            const registry = yield* Registry;
            const store = yield* Store;
            const hosted = yield* Effect.context<HostServices>();
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            yield* registry.control({ runId, control: STOP, set: true });
            const now = yield* Clock.currentTimeMillis;
            yield* store.observe(runId, "round-1", {
              head: H2,
              since: now - QUIET_MS - 1000,
              running: null,
            });
            const panel: MrPanel = {
              _tag: "Details",
              iid: "7",
              project: PROJECT,
              title: "A review",
              state: "open",
              author: "ann",
              assignees: [],
              sourceBranch: "follow",
              targetBranch: "master",
              pipeline: "passed",
              checks: { state: "passed" },
              approvals: "",
              unresolved: false,
              notes: 0,
              headSha: H2,
              head: H2,
              mergedSha: "",
              updatedAt: now,
              url: WATCHED,
            };
            yield* settleWatches({
              panels: new Map([[mrId(WATCHED)!, { at: now, panel }]]),
              now,
              rows: yield* store.outstanding,
              watches: {
                outstanding: store.outstanding,
                still: () => Effect.succeed(true),
                observe: store.observe,
                unavailable: () => Effect.void,
                wake: (run, name, woke) =>
                  registry.wake(run, name, woke).pipe(Effect.provideContext(hosted)),
              },
              event: recordWatchEvent(host.dir()),
            });
            const journal = yield* readWatchJournal(host.dir());
            expect(Arr.filter(tagged(journal, "woke"), (one) => one.run === runId)).toEqual([]);
            expect(yield* watchOf(runId)).not.toBeNull();
          }),
        );
      }),
    ));

  test("a wake waiting on a running Run keeps no answer waiting, and reaches that Run once it stops", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const fs = yield* FileSystem.FileSystem;
        const gate = `${rig.root}/held-gate`;
        yield* fs.writeFileString(gate, "shut").pipe(Effect.orDie);
        yield* session(
          forge,
          Effect.gen(function* () {
            const registry = yield* Registry;
            const store = yield* Store;
            const busy = yield* started("held-wake", "h1", { gate });
            const asking = yield* started("held-wake", "h2", { gate: `${rig.root}/no-gate` });
            yield* until(
              () => readLogLines(busy),
              (lines) => Arr.some(lines, Str.endsWith("held")),
            );
            yield* until(
              () => status(asking),
              (view) => Arr.some(view?.waiting ?? [], (one) => one.name === "decision"),
            );
            yield* store.watch({
              run: busy,
              mr: mrId(WATCHED)!,
              name: "round-1",
              cursor: { head: H1, seen: [], pipeline: "passed" },
            });
            expect(
              yield* registry.wake(busy, "round-1", {
                _tag: "Changed",
                change: {
                  head: H2,
                  previous: H1,
                  newHead: true,
                  comments: [],
                  pipeline: "passed",
                  forcePush: false,
                },
              }),
            ).toBe(true);
            const refused = yield* Effect.flip(
              registry.answer({
                runId: asking,
                decision: "no-such-question",
                value: "x",
                request: "probe",
              }),
            );
            expect(refused.reason).toContain("no-such-question");
            yield* registry.answer({
              runId: asking,
              decision: "decision",
              value: "yes",
              request: "a1",
            });
            yield* until(
              () => status(asking),
              (view) => view?.status.status === "complete",
            );
            expect(yield* fs.exists(gate).pipe(Effect.orDie)).toBe(true);
            expect((yield* watchOf(busy))?.woke ?? null).not.toBeNull();
            yield* fs.remove(gate).pipe(Effect.orDie);
            yield* until(
              () => watchOf(busy),
              (row) => row === null,
            );
          }),
        );
      }),
    ));

  test("a Watch's answer arriving after the Run is stopped wakes nothing", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const runId = yield* session(
          forge,
          Effect.gen(function* () {
            const registry = yield* Registry;
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            yield* registry.control({ runId, control: STOP, set: true });
            yield* registry.wake(runId, "round-1", {
              _tag: "Changed",
              change: {
                head: H2,
                previous: H1,
                newHead: true,
                comments: [],
                pipeline: "passed",
                forcePush: false,
              },
            });
            yield* Effect.sleep("1 minute");
            expect((yield* watchOf(runId))?.woke ?? null).toBeNull();
            expect((yield* status(runId))?.status.status).toBe("suspended");
            expect(yield* roundsOf(runId)).toEqual([]);
            return runId;
          }),
        );
        expect(runId).toStartWith("run-");
      }),
    ));

  test("a Watch a Run no longer holds parks nothing, however late the forge's refusal arrives", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const reached = `${rig.root}/rev-parse-reached`;
        const gate = `${rig.root}/rev-parse-gate`;
        const real = Bun.which("git");
        const fs = yield* FileSystem.FileSystem;
        const runId = yield* session(
          forge,
          Effect.gen(function* () {
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            return runId;
          }),
        );
        yield* session(
          forge,
          Effect.gen(function* () {
            const store = yield* Store;
            yield* fs
              .writeFileString(
                `${rig.root}/bin/git`,
                `#!/bin/sh\nif [ "$1" = "rev-parse" ]; then\n  echo x >> "${reached}"\n  while [ ! -f "${gate}" ]; do sleep 0.01; done\nfi\nexec "${real}" "$@"\n`,
              )
              .pipe(Effect.orDie);
            yield* fs.chmod(`${rig.root}/bin/git`, 0o755).pipe(Effect.orDie);
            let refused = false;
            forge.after((url, _init, response) =>
              Promise.resolve(
                !refused && Str.endsWith("merge_requests/7")(decodeURIComponent(url))
                  ? ((refused = true),
                    new Response('{"message":"temporarily unavailable"}', { status: 503 }))
                  : response,
              ),
            );
            yield* watchingMerges;
            yield* until(
              () => fs.exists(reached).pipe(Effect.orElseSucceed(() => false)),
              (there) => there,
            );
            yield* store.unwatch(runId, "round-1");
            yield* fs.writeFileString(gate, "go").pipe(Effect.orDie);
            yield* Effect.sleep("2 minutes");
            expect((yield* status(runId))?.park ?? null).toBeNull();
          }),
        );
      }),
    ));

  for (const state of ["closed", "merged"] as const) {
    test(`a Watch whose merge request is ${state} ends once, and settles its Task no further`, () =>
      runEffect(
        Effect.gen(function* () {
          const forge = yield* gitlab;
          const runId = yield* session(
            forge,
            Effect.gen(function* () {
              const runId = yield* started("watches-mr", "w1", {
                target: WATCHED,
                head: H1,
                cwd: rig.projectDir,
              });
              yield* until(
                () => watchOf(runId),
                (row) => row !== null,
              );
              return runId;
            }),
          );
          yield* session(
            forge,
            Effect.gen(function* () {
              yield* watchingMerges;
              yield* Effect.sleep("6 minutes");
              yield* forge.set({ ...OPEN, mrs: [mr("7", { state }), mr("8")] });
              const done = yield* until(
                () => status(runId),
                (view) => view?.status.status === "complete" || view?.status.status === "failed",
              );
              expect(
                yield* decodeWoke(done?.status.status === "complete" ? done.status.value : null),
              ).toEqual({ _tag: "Ended", state });
              expect(yield* watchOf(runId)).toBeNull();
              expect(
                Arr.map(
                  yield* readDispositions(runDir(host.dir(), runId)).pipe(
                    Effect.orElseSucceed(() => []),
                  ),
                  (line) => line.kind,
                ),
              ).toEqual(state === "merged" ? ["merged"] : []);
              expect((yield* status(runId))?.controls ?? []).toEqual([]);
            }),
          );
        }),
      ));
  }

  test("a merged merge request ends its Watch before the slow lookup of where it was deployed", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const services = yield* Effect.context<never>();
        forge.before((url) =>
          /\/environments(?:[/?]|$)/.test(decodeURIComponent(url))
            ? Effect.runPromiseWith(services)(TestClock.adjust("4 minutes"))
            : Promise.resolve(),
        );
        yield* session(
          forge,
          Effect.gen(function* () {
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            yield* forge.set({ ...OPEN, mrs: [mr("7", { state: "merged" }), mr("8")] });
            yield* watchingMerges;
            yield* until(
              () => status(runId),
              (view) => view?.status.status === "complete" || view?.status.status === "failed",
            );
            yield* until(
              () => Effect.sync(() => forge.requests()),
              (all) => Arr.some(all, (one) => /\/environments/.test(decodeURIComponent(one.url))),
            );
            const journal = yield* readWatchJournal(host.dir());
            const ended = Option.getOrThrow(
              Arr.findFirst(tagged(journal, "ended"), (one) => one.run === runId),
            );
            const round = Option.getOrThrow(Arr.head(pollsIn(journal)));
            expect(epochMs(ended.at) - epochMs(round.at)).toBeLessThan(4 * 60_000);
          }),
        );
      }),
    ));

  test("a round the Run never began is neither started nor completed, however the Watch woke it", () =>
    runEffect(
      Effect.gen(function* () {
        const H4 = "4444444444444444444444444444444444444444";
        const forge = yield* host.gitlab({
          ...OPEN,
          ancestry: { ...OPEN.ancestry, [H4]: [H3] },
        });
        const runId = yield* session(
          forge,
          Effect.gen(function* () {
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
              rounds: 3,
              skipped: [2],
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            return runId;
          }),
        );
        yield* session(
          forge,
          Effect.gen(function* () {
            yield* watchingMerges;
            yield* forge.set(PUSHED);
            yield* until(
              () => watchOf(runId),
              (row) => row?.name === "round-2",
            );
            yield* forge.set(PUSHED_AGAIN);
            yield* until(
              () => watchOf(runId),
              (row) => row?.name === "round-3",
            );
            yield* forge.set({ ...OPEN, mrs: [mr("7", { head: H4 }), mr("8")] });
            yield* until(
              () => status(runId),
              (view) => view?.status.status === "complete",
            );
          }),
        );
        const journal = yield* readWatchJournal(host.dir());
        expect(Arr.map(tagged(journal, "woke"), (event) => event.name)).toEqual([
          "round-1",
          "round-2",
          "round-3",
        ]);
        expect(Arr.map(tagged(journal, "started"), (event) => [event.name, event.head])).toEqual([
          ["round-1", H2],
          ["round-3", H4],
        ]);
        expect(Arr.map(tagged(journal, "completed"), (event) => event.name)).toEqual([
          "round-1",
          "round-3",
        ]);
      }),
    ));

  test("the !604 replay reads detection, eligibility, each start and a failed read back out of what the host recorded", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        const H4 = "4444444444444444444444444444444444444444";
        const H5 = "5555555555555555555555555555555555555555";
        const H6 = "6666666666666666666666666666666666666666";
        yield* session(
          forge,
          Effect.gen(function* () {
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
              rounds: 5,
              notes: [1, 3],
              review: 2,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            yield* watchingMerges;

            const readOut = pollsIn(
              yield* until(
                () => readWatchJournal(host.dir()),
                (events) => pollsIn(events).length > 0,
              ),
            );
            expect(Arr.reduce(readOut, 0, (total, event) => total + event.attempts)).toBe(
              Arr.filter(forge.requests(), (one) =>
                /\/merge_requests\/7(?:[/?]|$)/.test(decodeURIComponent(one.url)),
              ).length,
            );

            yield* forge.set(PUSHED);
            yield* until(
              () => watchOf(runId),
              (row) => row?.name === "round-2",
            );
            yield* forge.set(PUSHED_AGAIN);
            yield* until(
              () => watchOf(runId),
              (row) => row?.name === "round-3",
            );
            yield* forge.set({ ...OPEN, mrs: [mr("7", { head: H4 }), mr("8")] });
            yield* until(
              () => readLogLines(runId),
              (lines) => Arr.some(lines, (line) => Str.includes("round-3: reviewing")(line)),
            );
            yield* forge.set({ ...OPEN, mrs: [mr("7", { head: H5 }), mr("8")] });
            yield* until(
              () => watchOf(runId),
              (row) => row?.name === "round-5" && row.observed?.head === H5,
            );
            forge.after((url, _init, response) =>
              Str.endsWith("merge_requests/7")(decodeURIComponent(url))
                ? Promise.resolve(Response.json({ message: "gone" }, { status: 404 }))
                : Promise.resolve(response),
            );
            yield* forge.set({ ...OPEN, mrs: [mr("7", { head: H6 }), mr("8")] });
            yield* until(
              () => readWatchJournal(host.dir()),
              (events) => Arr.some(pollsIn(events), (event) => event.result === "failed"),
            );
            expect((yield* status(runId))?.status.status).toBe("suspended");
            expect((yield* watchOf(runId))?.observed?.head).toBe(H5);
            return runId;
          }),
        );

        const journal = yield* readWatchJournal(host.dir());
        const polls = pollsIn(journal);
        const seen = tagged(journal, "observed");
        const woken = tagged(journal, "woke");
        const began = tagged(journal, "started");

        const firstSeen = (head: string) =>
          Math.min(
            ...Arr.map(
              Arr.filter(seen, (event) => event.head === head),
              (event) => epochMs(event.at),
            ),
          );
        expect(firstSeen(H2)).toBeGreaterThan(0);
        for (const wake of woken) {
          const detected = Arr.findLast(
            seen,
            (event) => event.head === wake.head && epochMs(event.at) <= epochMs(wake.at),
          );
          expect(Option.isSome(detected)).toBe(true);
          expect(epochMs(wake.at) - Option.getOrThrow(detected).since).toBeGreaterThanOrEqual(
            QUIET_MS,
          );
        }
        expect(Arr.map(woken, (event) => event.name)).toEqual([
          "round-1",
          "round-2",
          "round-3",
          "round-4",
        ]);
        expect(Arr.map(woken, (event) => event.head)).toEqual([H2, H3, H4, H5]);
        expect(Arr.map(began, (event) => [event.name, event.head])).toEqual([
          ["round-1", H2],
          ["round-2", H3],
          ["round-3", H4],
          ["round-4", H5],
        ]);
        for (const start of began) {
          const why = Arr.findLast(
            woken,
            (event) => event.name === start.name && epochMs(event.at) <= epochMs(start.at),
          );
          expect(Option.isSome(why)).toBe(true);
        }

        const published = tagged(journal, "published");
        expect(Arr.map(published, (event) => event.head)).toEqual([H2]);
        const discarded = tagged(journal, "discarded");
        expect(Arr.map(discarded, (event) => [event.head, event.moved])).toEqual([[H4, H5]]);
        const completed = tagged(journal, "completed");
        expect(Arr.map(completed, (event) => event.name)).toEqual([
          "round-1",
          "round-2",
          "round-3",
          "round-4",
        ]);
        const noFeedback = Arr.findFirst(completed, (event) => event.name === "round-2");
        const wokeSecond = Arr.findFirst(began, (event) => event.name === "round-2");
        expect(
          Arr.some(
            [...published, ...discarded],
            (event) =>
              epochMs(event.at) > epochMs(Option.getOrThrow(wokeSecond).at) &&
              epochMs(event.at) < epochMs(Option.getOrThrow(noFeedback).at),
          ),
        ).toBe(false);

        const failed = Arr.filter(polls, (event) => event.result === "failed");
        expect(failed.length).toBeGreaterThan(0);
        for (const poll of failed) {
          expect(poll.attempts).toBeGreaterThan(0);
          expect(poll.head).toBeNull();
        }
        expect(Arr.filter(seen, (event) => event.head === H6)).toEqual([]);
        for (const poll of polls) {
          expect(poll.attempts).toBeGreaterThan(0);
        }
      }),
      // WARNING: it bounds no latency, so its forty-odd minutes need not wait a real millisecond a step.
      false,
    ));

  test("a publish's nudge has the merge watch read its merge request at once, whatever its forge clock", () =>
    runEffect(
      Effect.gen(function* () {
        const forge = yield* gitlab;
        yield* session(
          forge,
          Effect.gen(function* () {
            const runId = yield* started("watches-mr", "w1", {
              target: WATCHED,
              head: H1,
              cwd: rig.projectDir,
            });
            yield* until(
              () => watchOf(runId),
              (row) => row !== null,
            );
            const { nudge } = yield* host.mergeWatchedWith({ every: "100 hours" });
            yield* until(
              () => watchOf(runId),
              (row) => row?.observed?.head === H1,
              600,
            );
            yield* forge.set(PUSHED);
            yield* nudge(WATCHED);
            const seen = yield* until(
              () => watchOf(runId),
              (row) => row?.observed?.head === H2,
              600,
            );
            expect(seen?.observed?.head).toBe(H2);
          }),
        );
      }),
    ));
};
