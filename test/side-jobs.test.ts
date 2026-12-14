import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Queue, Schedule, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { readAudit } from "../src/audit";
import { readDispositions } from "../src/disposition";
import { recordReply } from "../src/replies";
import { evidenceDir, runDir } from "../src/engine";
import { factsOfView } from "../src/runs";
import { readVerifications } from "../src/verify";
import { readEnv } from "../src/env";
import { Herdr } from "../src/herdr";
import { connect } from "../src/host";
import { shareBoard } from "../src/board-stream";
import { boardLookup, sideJobs } from "../src/side-jobs";
import { managerReply } from "../src/manager-wake";
import type { Requested } from "../src/review-requests";
import { newsPath, pending, read as readNews } from "../src/news";
import { herdOf } from "../src/steering";
import { writeTask } from "../src/task";
import { FakeBin } from "./support/bin";
import { hostRecords, recordsAt } from "./support/records";
import { recordsReadLayer } from "../src/records";
import { exec } from "./support/command";
import { fastForward } from "./support/effect";
import { forgeOnPath, runOnPath, serveForges } from "./support/forge";
import { stopHost } from "./support/host";
import { collie, proves } from "./support/world";

const MR = "mr:gitlab.example.com/mk/project!7";

const FAST_SIDE_JOBS = {
  COLLIE_HOST_LOOK_EVERY: "100 millis",
  COLLIE_HOST_MERGES_EVERY: "100 millis",
};

const mergedForge = Effect.fn("sideJobs.mergedForge")(function* (dir: string) {
  const bin = yield* FakeBin.make(dir);
  const gitlab = yield* forgeOnPath(bin, "gitlab", {
    installed: true,
    loggedIn: ["gitlab.example.com"],
    login: "me",
    mrs: [{ project: "gitlab.example.com/mk/project", iid: "7", state: "merged", title: "Cards" }],
  });
  const COLLIE_FORGE_API = yield* serveForges(gitlab);
  yield* bin.restore();
  return { ...FAST_SIDE_JOBS, PATH: `${bin.dir}:/usr/bin:/bin`, COLLIE_FORGE_API };
});

const runIdOf = (envelope: { readonly data?: unknown }) =>
  Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String }))(envelope.data).pipe(
    Effect.map(({ runId }) => runId),
    Effect.orDie,
  );

const NO_REQUESTS: Requested = {
  claimed: () => Effect.succeed(true),
  start: () => Effect.void,
};

const NO_WATCHES = {
  outstanding: Effect.succeed([]),
  still: () => Effect.succeed(true),
  observe: () => Effect.void,
  wake: () => Effect.succeed(true),
  unavailable: () => Effect.void,
};

const until = <A, R>(read: Effect.Effect<A, never, R>, done: (a: A) => boolean) =>
  read.pipe(Effect.repeat({ until: done, schedule: Schedule.spaced("25 millis"), times: 1200 }));

test("with no pane open the host asks GitLab about a waiting merge request and records the merge", () =>
  proves(
    "collie-side-merges-",
    (world) =>
      Effect.gen(function* () {
        yield* writeTask({
          id: "task-1",
          workspace: "w1",
          label: "project | Targeted",
          cwd: world.project,
          created_at: "2026-10-01T09:00:00Z",
        }).pipe(Effect.provide(recordsAt(world.state)), Effect.orDie);
        const forge = yield* mergedForge(`${world.home}/bin`);
        const started = yield* collie(
          world,
          ["run", "start", "targeted", "--task", "task-1", "--input", `target=${MR}`],
          forge,
        );
        expect(started.envelope.ok).toBe(true);
        const runId = yield* runIdOf(started.envelope);
        const recorded = yield* until(
          hostRecords(world.state, readDispositions(`${world.state}/runs/${runId}`)).pipe(
            Effect.orElseSucceed(() => []),
          ),
          (lines) => lines.length > 0,
        );
        yield* stopHost(world.state);
        expect(Arr.map(recorded, (line) => [line.by, line.kind, line.ref])).toEqual([
          ["gitlab", "merged", "gitlab.example.com/mk/project!7"],
        ]);
      }),
    ["targeted.workflow.ts"],
  ));

test("a merge the host's watch reads stops what in its Task is still going, as the host and saying why", () =>
  proves(
    "collie-side-settle-",
    (world) =>
      Effect.gen(function* () {
        yield* writeTask({
          id: "task-1",
          workspace: "w1",
          label: "project | Targeted",
          cwd: world.project,
          created_at: "2026-10-01T09:00:00Z",
        }).pipe(Effect.provide(recordsAt(world.state)), Effect.orDie);
        const forge = yield* mergedForge(`${world.home}/bin`);
        const started = yield* collie(
          world,
          ["run", "start", "targeted-parks", "--task", "task-1", "--input", `target=${MR}`],
          forge,
        );
        expect(started.envelope.ok).toBe(true);
        const runId = yield* runIdOf(started.envelope);
        const stops = yield* until(
          readAudit(`${world.state}/runs/${runId}`).pipe(
            Effect.provide(recordsReadLayer(world.state)),
            Effect.map((lines) => Arr.filter(lines, (line) => line.operation === "stop")),
            Effect.orElseSucceed(() => []),
          ),
          (lines) => lines.length > 0,
        );
        yield* stopHost(world.state);
        expect(Arr.map(stops, (line) => [line.actor.origin, line.reason])).toEqual([
          ["host", "mk/project!7 merged"],
        ]);
      }),
    ["targeted-parks.workflow.ts"],
  ));

test("a merge stops a Run of its Task without the child it started in another Task", () =>
  proves(
    "collie-side-settle-child-",
    (world) =>
      Effect.gen(function* () {
        yield* writeTask({
          id: "task-1",
          workspace: "w1",
          label: "project | Targeted",
          cwd: world.project,
          created_at: "2026-10-01T09:00:00Z",
        }).pipe(Effect.provide(recordsAt(world.state)), Effect.orDie);
        const forge = yield* mergedForge(`${world.home}/bin`);
        const started = yield* collie(
          world,
          ["run", "start", "targeted-parent", "--task", "task-1", "--input", `target=${MR}`],
          forge,
        );
        expect(started.envelope.ok).toBe(true);
        const runId = yield* runIdOf(started.envelope);
        const client = yield* connect(world.state).pipe(Effect.orDie);
        yield* until(
          client.run({ runId: `${runId}.aside` }).pipe(Effect.orElseSucceed(() => null)),
          (view) => view?.parked !== null && view?.parked !== undefined,
        );
        yield* until(
          readAudit(`${world.state}/runs/${runId}`).pipe(
            Effect.provide(recordsReadLayer(world.state)),
            Effect.map((lines) => Arr.some(lines, (line) => line.operation === "stop")),
            Effect.orElseSucceed(() => false),
          ),
          (stopped) => stopped,
        );
        const aside = yield* client.run({ runId: `${runId}.aside` }).pipe(Effect.orDie);
        yield* stopHost(world.state);
        expect(aside?.controls).toEqual([]);
      }),
    ["targeted-parent.workflow.ts", "targeted-parks.workflow.ts"],
  ));

test("the host retires an answered question's News, and a finished Run's once its work is disposed", () =>
  proves(
    "collie-side-superseded-",
    (world) =>
      Effect.gen(function* () {
        const started = yield* collie(
          world,
          ["run", "start", "proof", "--input", "note=hi"],
          FAST_SIDE_JOBS,
        );
        expect(started.envelope.ok).toBe(true);
        const runId = yield* runIdOf(started.envelope);
        const file = yield* newsPath(world.state, yield* herdOf(Bun.env.HC_SOCKET ?? null));
        const keys = readNews(file).pipe(
          Effect.map((lines) => Arr.map(pending(lines, "flock@pc").items, (item) => item.key)),
        );
        const asked = `${runId}:asking:decision`;
        const ended = `${runId}:ended:succeeded`;
        yield* until(keys, (now) => now.includes(asked));
        expect((yield* collie(world, ["run", "answer", runId, "approve"])).envelope.ok).toBe(true);
        const answered = yield* until(keys, (now) => !now.includes(asked) && now.includes(ended));
        expect(answered).toEqual([ended]);
        const disposed = yield* collie(world, [
          "run",
          "disposition",
          runId,
          "--as",
          "merged",
          "--ref",
          "mk/project!7",
        ]);
        expect(disposed.envelope.ok).toBe(true);
        const after = yield* until(keys, (now) => now.length === 0);
        yield* Effect.sleep("350 millis");
        const lines = yield* readNews(file);
        yield* stopHost(world.state);
        expect(after).toEqual([]);
        expect(
          Arr.flatMap(lines, (line) => (line.kind === "superseded" ? [line.key] : [])).sort(),
        ).toEqual([asked, ended].sort());
        expect(
          Arr.map(
            Arr.filter(lines, (line) => line.kind === "item"),
            (line) => line.key,
          ),
        ).toEqual([asked, ended]);
      }),
    ["proof.workflow.ts", "helper.ts", "notes.md"],
  ));

test("a Manager's reply outlives a side-jobs round that holds no Run", () =>
  runOnPath(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-side-reply-" });
      const env = readEnv({
        COLLIE_STATE_DIR: stateDir,
        HC_SOCKET: `${stateDir}/none.sock`,
        COLLIE_CWD: stateDir,
      });
      yield* managerReply(env, { to: "the refunds question", words: "Friday.", key: "r-1" });
      let rounds = 0;
      const { boards } = yield* shareBoard({
        build: Effect.sync(() => {
          rounds++;
          return { runs: [], views: [], ...boardLookup([]) };
        }),
        changed: Stream.never,
      });
      const board = Stream.runHead(boards).pipe(
        Effect.flatMap((latest) =>
          latest._tag === "Some" ? Effect.succeed(latest.value) : Effect.never,
        ),
      );
      yield* sideJobs({
        env,
        herdr: new Herdr(env),
        board,
        boards,
        rows: board,
        panels: new Map(),
        record: () => Effect.void,
        stop: () => Effect.void,
        watches: NO_WATCHES,
        requested: NO_REQUESTS,
        intake: {
          me: { installation: "here", host: "here" },
          peers: Effect.succeed([]),
          ask: () => Effect.die("no peers"),
        },
        asking: Effect.succeed(new Set<string>()),
        sweepers: Effect.succeed([]),
      }).pipe(Effect.timeout("12 seconds"), Effect.ignore, fastForward);
      const lines = yield* readNews(
        yield* newsPath(stateDir, yield* herdOf(env.raw.HC_SOCKET ?? null)),
      );
      expect(rounds).toBe(1);
      expect(Arr.map(pending(lines, "flock@pc").items, (item) => item.text)).toEqual([
        "A Manager, to the refunds question: Friday.",
      ]);
    }),
  ));

test("News and the merge watch read the host's latest board, and list no Runs of their own", () =>
  runOnPath(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-side-shared-" });
      const env = readEnv({
        COLLIE_STATE_DIR: stateDir,
        HC_SOCKET: `${stateDir}/none.sock`,
        COLLIE_CWD: stateDir,
      });
      let listings = 0;
      let reads = 0;
      const { boards } = yield* shareBoard({
        build: Effect.sync(() => {
          listings++;
          return { runs: [], views: [], ...boardLookup([]) };
        }),
        changed: Stream.never,
      });
      const board = Stream.runHead(boards).pipe(
        Effect.tap(() => Effect.sync(() => reads++)),
        Effect.flatMap((latest) =>
          latest._tag === "Some" ? Effect.succeed(latest.value) : Effect.never,
        ),
      );
      yield* sideJobs({
        env,
        herdr: new Herdr(env),
        board,
        boards,
        rows: board,
        panels: new Map(),
        record: () => Effect.void,
        stop: () => Effect.void,
        watches: NO_WATCHES,
        requested: NO_REQUESTS,
        intake: {
          me: { installation: "here", host: "here" },
          peers: Effect.succeed([]),
          ask: () => Effect.die("no peers"),
        },
        asking: Effect.succeed(new Set<string>()),
        sweepers: Effect.succeed([]),
      }).pipe(Effect.timeout("12 seconds"), Effect.ignore, fastForward);
      expect(reads).toBeGreaterThanOrEqual(1);
      expect(listings).toBe(1);
    }),
  ));

test("a card written while a publish's nudge waits wakes the merge watch, and only then", () =>
  runOnPath(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-side-moved-" });
      const env = readEnv({
        COLLIE_STATE_DIR: stateDir,
        HC_SOCKET: `${stateDir}/none.sock`,
        COLLIE_CWD: stateDir,
      });
      const written = yield* Queue.unbounded<void>();
      const { boards } = yield* shareBoard({
        build: Effect.succeed({ runs: [], views: [], ...boardLookup([]) }),
        changed: Stream.fromQueue(written),
      });
      let rounds = 0;
      const nudged = new Map<string, number>();
      yield* Effect.forkScoped(
        sideJobs({
          env,
          herdr: new Herdr(env),
          board: Effect.succeed({ runs: [], views: [] }),
          boards,
          rows: Effect.suspend(() => {
            rounds++;
            return Effect.die("counted, and ended before it reads anything");
          }),
          nudged,
          panels: new Map(),
          record: () => Effect.void,
          stop: () => Effect.void,
          watches: NO_WATCHES,
          requested: NO_REQUESTS,
          intake: {
            me: { installation: "here", host: "here" },
            peers: Effect.succeed([]),
            ask: () => Effect.die("no peers"),
          },
          asking: Effect.succeed(new Set<string>()),
          sweepers: Effect.succeed([]),
        }),
      );
      const settled = (enough: number) =>
        Effect.sync(() => rounds).pipe(
          Effect.repeat({
            until: (seen) => seen >= enough,
            schedule: Schedule.spaced("50 millis"),
          }),
          Effect.timeout("5 seconds"),
          TestClock.withLive,
        );
      const write = Effect.andThen(
        Effect.forkScoped(
          Effect.andThen(Effect.sleep("1 millis"), Queue.offer(written, undefined)),
        ),
        TestClock.adjust("1 millis"),
      );
      yield* settled(1);
      const first = rounds;
      yield* write;
      expect(rounds).toBe(first);
      nudged.set(
        "https://gitlab.example.com/mk/project/-/merge_requests/7",
        yield* Clock.currentTimeMillis,
      );
      yield* write;
      yield* settled(first + 1);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("a merge while a Run waits on its check left to CI stops the Run, records the merge, and proves nothing", () =>
  proves(
    "collie-side-ci-merged-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${world.project}/thing.txt`, "one\n").pipe(Effect.orDie);
        yield* exec(["git", "add", "-A"], { cwd: world.project });
        yield* exec(
          ["git", "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "one"],
          { cwd: world.project },
        );
        const head = Str.trim(
          (yield* exec(["git", "rev-parse", "HEAD"], {
            cwd: world.project,
          })).stdout,
        );
        yield* writeTask({
          id: "task-1",
          workspace: "w1",
          label: "project | Waits on CI",
          cwd: world.project,
          created_at: "2026-10-01T09:00:00Z",
        }).pipe(Effect.provide(recordsAt(world.state)), Effect.orDie);
        const bin = yield* FakeBin.make(`${world.home}/bin`);
        const gitlab = yield* forgeOnPath(bin, "gitlab", {
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "me",
          mrs: [
            {
              project: "gitlab.example.com/mk/project",
              iid: "7",
              state: "merged",
              head,
              mergedAt: "2099-01-01T00:00:00Z",
              jobs: [{ name: "nuxi-job", state: "running" }],
            },
          ],
        });
        const PATH = `${bin.dir}:/usr/bin:/bin`;
        const waiting = Promise.withResolvers<void>();
        // WARNING: the host's read of the merge request is answered only once the Run waits, or the merge stops it first.
        const COLLIE_FORGE_API = yield* serveForges({
          forge: "gitlab",
          face: (input, init) =>
            Str.endsWith("/merge_requests/7/approvals")(input)
              ? waiting.promise.then(() => gitlab.face(input, init))
              : gitlab.face(input, init),
        });
        yield* bin.restore();
        const started = yield* collie(
          world,
          [
            "run",
            "start",
            "waits-on-ci",
            "--task",
            "task-1",
            "--input",
            "mr=https://gitlab.example.com/mk/project/-/merge_requests/7",
            "--input",
            `workspace=${world.project}`,
            "--verify",
            `{"name":"nuxi","executable":"true","argv":[],"cwd":".","ci":"nuxi-job"}`,
          ],
          { ...FAST_SIDE_JOBS, PATH, COLLIE_FORGE_API },
        );
        expect(started.envelope.ok).toBe(true);
        const runId = yield* runIdOf(started.envelope);
        const readLog = fs
          .readFileString(`${world.state}/runs/${runId}/log.txt`)
          .pipe(Effect.orElseSucceed(() => ""));
        yield* until(readLog, Str.includes(`ci: waiting on job nuxi-job for nuxi on ${head}`));
        waiting.resolve();
        const client = yield* connect(world.state).pipe(Effect.orDie);
        const ended = yield* until(
          client.run({ runId }).pipe(Effect.orElseSucceed(() => null)),
          (view) => view?.status.status === "suspended",
        );
        const log = yield* readLog;
        const recorded = yield* hostRecords(
          world.state,
          readVerifications(evidenceDir(world.state, runId)),
        ).pipe(Effect.orElseSucceed(() => []));
        const merged = yield* hostRecords(
          world.state,
          readDispositions(`${world.state}/runs/${runId}`),
        );
        yield* stopHost(world.state);
        expect(factsOfView(world.state, ended!).state).toBe("stopped");
        expect(ended?.status.status).toBe("suspended");
        expect(log).toContain(`ci: waiting on job nuxi-job for nuxi on ${head}`);
        expect(Arr.filter(recorded, (one) => one.pass === "ci")).toEqual([]);
        expect(Arr.map(merged, (line) => [line.kind, line.ref])).toEqual([
          ["merged", "gitlab.example.com/mk/project!7"],
        ]);
      }),
    ["waits-on-ci.workflow.ts"],
  ));

test("a finished Run's News is retired once it is seen, for a conversation that never read it", () =>
  proves(
    "collie-side-seen-",
    (world) =>
      Effect.gen(function* () {
        const started = yield* collie(
          world,
          ["run", "start", "plain", "--input", "note=hi"],
          FAST_SIDE_JOBS,
        );
        const runId = yield* runIdOf(started.envelope);
        const file = yield* newsPath(world.state, yield* herdOf(Bun.env.HC_SOCKET ?? null));
        const keys = readNews(file).pipe(
          Effect.map((lines) => Arr.map(pending(lines, "flock@pc").items, (item) => item.key)),
        );
        const ended = `${runId}:ended:succeeded`;
        expect(yield* until(keys, (now) => now.includes(ended))).toEqual([ended]);
        expect((yield* collie(world, ["run", "seen", runId])).envelope.ok).toBe(true);
        const after = yield* until(keys, (now) => now.length === 0);
        const lines = yield* readNews(file);
        yield* stopHost(world.state);
        expect(after).toEqual([]);
        expect(
          Arr.flatMap(lines, (line) => (line.kind === "superseded" ? [line.key] : [])),
        ).toEqual([ended]);
      }),
    ["plain.workflow.ts"],
  ));

test("a reply that disputed a reviewer is News, keyed by the comment, and a fixed one is not", () =>
  proves(
    "collie-side-replied-",
    (world) =>
      Effect.gen(function* () {
        const started = yield* collie(
          world,
          ["run", "start", "plain", "--input", "note=hi"],
          FAST_SIDE_JOBS,
        );
        const runId = yield* runIdOf(started.envelope);
        const file = yield* newsPath(world.state, yield* herdOf(Bun.env.HC_SOCKET ?? null));
        const items = readNews(file).pipe(Effect.map((lines) => pending(lines, "flock@pc").items));
        const ended = `${runId}:ended:succeeded`;
        yield* until(items, (now) => Arr.some(now, (item) => item.key === ended));
        const mr = "https://github.com/acme/app/pull/7";
        for (const [id, kind, body] of [
          [41, "fixed", "Fixed in `c0ffee12`: renamed it"],
          [42, "disputed", "Not changed: a map costs more here"],
        ] as const) {
          yield* recordReply(runDir(world.state, runId), {
            at: "2026-10-27T10:00:00Z",
            mr,
            comment: `${mr}#issuecomment-${id}`,
            kind,
            body,
          }).pipe(Effect.provide(recordsAt(world.state)));
        }
        const told = yield* until(items, (now) => now.length === 2);
        yield* stopHost(world.state);
        expect(Arr.map(told, (item) => item.key)).toEqual([
          ended,
          `${runId}:disputed:${mr}#issuecomment-42`,
        ]);
        expect(told[1]!.text).toContain("Not changed: a map costs more here");
      }),
    ["plain.workflow.ts"],
  ));
