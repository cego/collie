import type { Records } from "../src/records";
import { recordsAt } from "./support/records";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { Deferred, Effect, Fiber, FileSystem } from "effect";
import type { Scope } from "effect";
import type { PlatformServices } from "../src/platform";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  AllowUnstartedProposalResume,
  EXPIRES_AFTER_MS,
  admit,
  confirm,
  contentHash,
  decline,
  judgeConfirmation,
  read,
  pendingFor,
  pendingHerdWide,
  reconcileStep,
  record,
  stepSettled,
  stepResults,
  stepStarted,
} from "../src/proposals";
import type { Actor, AdmissionContext, ProposalLine } from "../src/proposals";
import { registerExecutor, resetExecutors } from "../src/executors";
import { carryOut } from "../src/run-actions";
import { readEnv } from "../src/env";
import type { Action } from "../src/actions";
import { carryOutProposal } from "../src/operations";
import type { PluginEnv } from "../src/env";
import { INTENT_FILE, readIntent, seedIntent, writeIntent } from "../src/intent";
import { RunRecords } from "../src/run-records";
import { machineHerd } from "../src/steering";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import { hosted, hostedRun, settledRun } from "./support/hosted";
import { save } from "./support/world";
import { connect, frontDoor, socketOf } from "../src/host";
import { savedReaches, writeConfigValue } from "../src/config";
import type { World } from "./support/world";
import { epochMs } from "../src/time";

let stateDir: string;
let file: string;

const human: Actor = { origin: "cli-tty", requestId: "req-1" };
const board: Actor = { origin: "board", requestId: "req-2" };
const driver: Actor = { origin: "driver", requestId: "d-1" };

const actions: Array<Action> = [
  { kind: "deliver", run: "r1", agent: "impl-1", text: "stay in src", mode: "boundary" },
  { kind: "hold", run: "r1" },
];
const targets = [{ run: "r1" }];
const versions = new Map([["r1", 2]]);

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      stateDir = yield* fs.makeTempDirectory({ prefix: "hw-proposals-" });
      file = "herd-1";
      resetExecutors();
    }),
  ),
);

afterEach(() =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(stateDir, { recursive: true, force: true });
    }),
  ),
);

const written = Effect.fn("test.written")(function* () {
  return yield* record(file, {
    interpretation: "the branch is wrong",
    targets,
    actions,
    allowedNow: [],
    intentVersions: { r1: 2 },
    by: "evaluator:call-1",
  });
});

test("a card-bound proposal carries the revision it was asked about", () =>
  runEffect(
    Effect.gen(function* () {
      // WARNING: without the binding, admit has no revision to compare, so revision_moved is unreachable.
      const bound = yield* record(file, {
        interpretation: "the branch is wrong",
        targets,
        actions,
        allowedNow: [],
        intentVersions: { r1: 2 },
        by: "evaluator:call-1",
        card: { id: "card-1", revision: "sha:fingerprint" },
      });
      expect(bound.card).toEqual({ id: "card-1", revision: "sha:fingerprint" });
      const back = Option.getOrUndefined(
        Arr.findFirst(yield* read(file), (line): line is typeof bound => line.kind === "proposal"),
      );
      expect(back?.card?.revision).toBe("sha:fingerprint");
      expect((yield* written()).card).toBeUndefined();
    }),
  ));

test("the hash is of the payload, so a changed action is a different proposal", () => {
  expect(contentHash(targets, actions)).toBe(contentHash(targets, actions));
  const reworded: Array<Action> = [
    { kind: "deliver", run: "r1", agent: "impl-1", text: "stay in SRC", mode: "boundary" },
    { kind: "hold", run: "r1" },
  ];
  expect(contentHash(targets, reworded)).not.toBe(contentHash(targets, actions));
  expect(contentHash(targets, [...actions].reverse())).not.toBe(contentHash(targets, actions));
});

test("a human confirming the exact payload gets the actions back, once", () =>
  runEffect(
    Effect.gen(function* () {
      const proposal = yield* written();
      const first = yield* confirm(file, proposal.id, proposal.content_hash, human, versions);
      expect(first).toMatchObject({ actions });

      const second = yield* confirm(file, proposal.id, proposal.content_hash, human, versions);
      expect(second).toMatchObject({ refused: "not_pending" });
    }),
  ));

test("every refusal is its own fact, and says which one it was", () =>
  runEffect(
    Effect.gen(function* () {
      const proposal = yield* written();
      const lines = yield* read(file);
      const now = epochMs(proposal.created_at);

      expect(
        judgeConfirmation(lines, "nope", proposal.content_hash, human, now, versions),
      ).toMatchObject({
        refused: "not_found",
      });
      expect(
        judgeConfirmation(lines, proposal.id, "some-other-hash", human, now, versions),
      ).toMatchObject({
        refused: "hash_mismatch",
      });
      expect(
        judgeConfirmation(
          lines,
          proposal.id,
          proposal.content_hash,
          human,
          now + EXPIRES_AFTER_MS + 1,
          versions,
        ),
      ).toMatchObject({ refused: "expired" });
      expect(
        judgeConfirmation(
          lines,
          proposal.id,
          proposal.content_hash,
          human,
          now,
          new Map([["r1", 3]]),
        ),
      ).toMatchObject({ refused: "intent_moved" });
    }),
  ));

test("automation can execute and decline proposals without a terminal", () =>
  runEffect(
    Effect.gen(function* () {
      const evaluator: Actor = { origin: "evaluator", requestId: "e-1" };
      const chat: Actor = { origin: "chat", requestId: "c-1" };
      for (const actor of [driver, evaluator, chat, board]) {
        const proposal = yield* written();
        expect(
          yield* confirm(file, proposal.id, proposal.content_hash, actor, versions),
        ).toMatchObject({ actions });
        const declined = yield* written();
        expect(yield* decline(file, declined.id, actor)).toMatchObject({ refused: null });
      }
    }),
  ));

test("a carry-out cut off partway is read back as unsettled and unrun, not as done", () =>
  runEffect(
    Effect.gen(function* () {
      const proposal = yield* written();
      yield* confirm(file, proposal.id, proposal.content_hash, human, versions);
      yield* stepStarted(file, proposal.id, 0);

      expect(stepResults(yield* read(file), proposal.id)).toMatchObject([
        { index: 0, kind: "deliver", state: "unknown" },
        { index: 1, kind: "hold", state: "skipped", note: "not_run" },
      ]);
    }),
  ));

test("an action that started and never settled stops the next confirmation", () =>
  runEffect(
    Effect.gen(function* () {
      const proposal = yield* written();
      yield* confirm(file, proposal.id, proposal.content_hash, human, versions);
      yield* stepStarted(file, proposal.id, 0);
      yield* stepSettled(file, proposal.id, 0, "applied");
      yield* stepStarted(file, proposal.id, 1);

      const later = yield* written();
      const lines = yield* read(file);
      const judged = judgeConfirmation(
        Arr.map(lines, (line) => (line.kind === "step" ? { ...line, proposal: later.id } : line)),
        later.id,
        later.content_hash,
        human,
        epochMs(later.created_at),
        versions,
      );
      expect(judged).toMatchObject({ refused: "reconcile_required" });

      expect(yield* reconcileStep(file, later.id, 1, "not-applied", human)).toMatchObject({
        refused: "not_pending",
      });
      expect(yield* reconcileStep(file, proposal.id, 0, "not-applied", human)).toMatchObject({
        refused: "not_pending",
      });
      expect(yield* reconcileStep(file, proposal.id, 1, "not-applied", driver)).toMatchObject({
        refused: null,
      });
      const settled = Arr.filter(
        yield* read(file),
        (line): line is Extract<ProposalLine, { kind: "step" }> => line.kind === "step",
      );
      expect(settled.at(-1)).toMatchObject({
        state: "skipped",
        note: expect.stringContaining("driver:d-1"),
      });
    }),
  ));

test("declining settles it, and it cannot then be confirmed", () =>
  runEffect(
    Effect.gen(function* () {
      const proposal = yield* written();
      expect(yield* decline(file, proposal.id, human)).toMatchObject({ refused: null });
      expect(
        yield* confirm(file, proposal.id, proposal.content_hash, human, versions),
      ).toMatchObject({ refused: "not_pending" });
      // WARNING: it cannot be declined twice: the journal would say it was answered twice.
      expect(yield* decline(file, proposal.id, human)).toMatchObject({ refused: "not_pending" });
    }),
  ));

test("a confirmed proposal cannot then be declined", () =>
  runEffect(
    Effect.gen(function* () {
      const proposal = yield* written();
      yield* confirm(file, proposal.id, proposal.content_hash, human, versions);
      expect(yield* decline(file, proposal.id, human)).toMatchObject({ refused: "not_pending" });
    }),
  ));

const ctx = (over: Partial<AdmissionContext> = {}) => ({
  run: { id: "r1", status: "running" },
  pendingChoice: null,
  incarnation: "term-1",
  proposedIncarnation: "term-1",
  intentVersion: 2,
  proposedIntentVersion: 2,
  revision: null,
  ...over,
});

test("a proposed hold that names a time is refused, because nothing would lift it", () => {
  const timed: Action = { kind: "hold", run: "r1", until: "2026-09-23T14:00:00+02:00" };
  expect(admit(timed, ctx())).toContain("nothing lifts a hold at a time");
  expect(admit({ kind: "hold", run: "r1" }, ctx())).toBeNull();
});

test("admission asks again, immediately before the action runs", () => {
  const deliver: Action = {
    kind: "deliver",
    run: "r1",
    agent: "impl-1",
    text: "t",
    mode: "boundary",
  };
  expect(admit(deliver, ctx())).toBeNull();
  expect(admit(deliver, ctx({ run: null }))).toBe("the run is gone");
  expect(admit(deliver, ctx({ incarnation: "term-2" }))).toContain("not the one in that pane");
  expect(admit(deliver, ctx({ intentVersion: 3 }))).toContain("v2");

  const answer: Action = { kind: "answer", run: "r1", choiceId: "c1", answer: "Build it now" };
  expect(admit(answer, ctx({ pendingChoice: "c1" }))).toBeNull();
  expect(admit(answer, ctx({ pendingChoice: null }))).toContain("not asking a Choice");
  expect(admit(answer, ctx({ pendingChoice: "c2" }))).toContain('"c2"');

  const followup: Action = { kind: "followup", run: "r1", text: "the block is open" };
  expect(admit(followup, ctx())).toContain("still going");
  expect(admit(followup, ctx({ run: { id: "r1", status: "succeeded" } }))).toBeNull();

  const resume: Action = { kind: "resume", run: "r1" };
  expect(admit(resume, ctx({ run: { id: "r1", status: "failed" } }))).toBeNull();
  expect(admit(resume, ctx({ run: { id: "r1", status: "stopped" } }))).toBeNull();
  expect(admit(resume, ctx({ run: { id: "r1", status: "succeeded" } }))).toBeNull();

  expect(admit(deliver, ctx({ revision: { card: "abc", now: "def" } }))).toBe("revision_moved");

  expect(admit({ kind: "none", why: "nothing to do" }, ctx({ run: null }))).toBeNull();
  expect(admit({ kind: "ask_human", question: "which?" }, ctx({ run: null }))).toBeNull();
});

test("a change made on a stale Intent is refused in the host's words, whichever check sees it", () =>
  runEffect(
    Effect.gen(function* () {
      const hold: Action = { kind: "hold", run: "r1" };
      expect(admit(hold, ctx({ intentVersion: 3 }))).toBe("the Intent is v3, not v2");
      const proposal = yield* written();
      expect(
        judgeConfirmation(
          yield* read(file),
          proposal.id,
          proposal.content_hash,
          human,
          epochMs(proposal.created_at),
          new Map([["r1", 3]]),
        ),
      ).toMatchObject({ refused: "intent_moved", detail: "run r1's Intent is v3, not v2" });
    }),
  ));

const NO_STEP = "a finished Run has no step left to hold; stop closes its agents";
const COLLECTED =
  "its checks were collected when it finished; remember_verification keeps them for the next Run";

const ON_A_FINISHED_RUN: ReadonlyArray<readonly [Action, string | null]> = [
  [{ kind: "deliver", run: "r1", agent: "impl-1", text: "merge it", mode: "now" }, null],
  [{ kind: "answer", run: "r1", choiceId: "c1", answer: "yes" }, "the run is not asking a Choice"],
  [
    {
      kind: "update_intent",
      run: "r1",
      change: "add-constraint",
      patch: "tag it",
      base_version: 2,
    },
    null,
  ],
  [{ kind: "clear_override", run: "r1", agent: "impl-1" }, null],
  [{ kind: "stop", run: "r1" }, null],
  [{ kind: "hold", run: "r1" }, NO_STEP],
  [{ kind: "release", run: "r1" }, NO_STEP],
  [{ kind: "set_verification", run: "r1", name: "test" }, COLLECTED],
  [{ kind: "followup", run: "r1", text: "and tag it" }, null],
  [{ kind: "resume", run: "r1" }, null],
  [{ kind: "navigate", run: "r1" }, null],
  [{ kind: "remember_verification", run: "r1" }, null],
];

for (const status of ["succeeded", "failed", "stopped"]) {
  test(`a ${status} Run is admitted on facts, never on its status`, () => {
    for (const [action, refused] of ON_A_FINISHED_RUN) {
      const said = admit(action, ctx({ run: { id: "r1", status } }));
      if (refused === null) {
        expect([action.kind, said]).toEqual([action.kind, null]);
      } else {
        expect([action.kind, said]).toEqual([action.kind, expect.stringContaining(refused)]);
      }
    }
  });
}

const inHerd = <A, E>(
  body: (herd: {
    world: World;
    env: PluginEnv;
    herdFile: string;
  }) => Effect.Effect<A, E, PlatformServices | Records | Scope.Scope>,
) =>
  hosted("hw-proposals-", ({ world, env }) =>
    Effect.gen(function* () {
      const herdFile = yield* machineHerd(env);
      return yield* body({ world, env, herdFile }).pipe(Effect.provide(recordsAt(world.state)));
    }),
  );

test("a refused action fails the request and does not execute later actions", () =>
  inHerd(({ world, env, herdFile }) =>
    Effect.gen(function* () {
      const { id, dir } = yield* settledRun(world, "hello");
      yield* writeIntent(dir, seedIntent(id, { goal: "a picker" }));

      const proposal = yield* record(herdFile, {
        interpretation: "hold it",
        targets: [{ run: id }],
        actions: [
          { kind: "hold", run: id },
          {
            kind: "update_intent",
            run: id,
            change: "set-goal",
            patch: "must not happen",
            base_version: 1,
          },
        ],
        allowedNow: [],
        intentVersions: { [id]: 1 },
        by: "evaluator:call-1",
      });

      const out = yield* carryOutProposal(env, proposal.id, undefined, board);
      expect(out.ok).toBe(false);
      if (out.ok) {
        return;
      }
      expect(out.error.code).toBe("operation_failed");
      expect(out.error.message).toContain("no step left to hold");
      expect(out.error.details).toMatchObject({ results: [{ kind: "hold", state: "skipped" }] });
      expect((yield* readIntent(dir))?.goal).toBe("a picker");
    }),
  ));

test("an Intent nobody can decode refuses the confirmation instead of reading as no version", () =>
  inHerd(({ world, env, herdFile }) =>
    Effect.gen(function* () {
      const run = yield* hostedRun(world, "a picker");
      const proposal = yield* record(herdFile, {
        interpretation: "hold it",
        targets: [{ run: run.id }],
        actions: [{ kind: "hold", run: run.id }],
        allowedNow: [],
        intentVersions: { [run.id]: 1 },
        by: "evaluator:call-1",
      });

      // WARNING: a corrupt Intent after the proposal is the window that matters: its version is unreadable, not absent.
      yield* RunRecords.use((records) => records.put(run.id, INTENT_FILE, "{ not json"));

      const out = yield* carryOutProposal(env, proposal.id, proposal.content_hash, board);
      expect(out).toMatchObject({
        ok: false,
        error: {
          details: {
            results: [
              { kind: "hold", state: "skipped", note: `${run.id}'s Intent cannot be read` },
            ],
          },
        },
      });
    }),
  ));

test("chat's start names projects-root and every Input, or is told each one it left out", () =>
  inHerd(({ world, env, herdFile }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = `${world.home}/projects`;
      yield* fs.makeDirectory(`${root}/app/.git`, { recursive: true });
      yield* writeConfigValue(world.config, "projects.root", root);
      yield* save(world.user, ["branches.workflow.ts"]);
      const carry = (action: Action) =>
        Effect.gen(function* () {
          const proposal = yield* record(herdFile, {
            interpretation: "start it",
            targets: [],
            actions: [action],
            allowedNow: [],
            intentVersions: {},
            by: "evaluator:call-1",
          });
          return yield* carryOutProposal(env, proposal.id, proposal.content_hash, board);
        });

      const started = yield* carry({
        kind: "start",
        workflow: "proof",
        workspace: "projects-root",
        inputs: { note: "x" },
      });
      expect(started.ok).toBe(true);
      const client = yield* connect(world.state).pipe(Effect.orDie);
      const runs = yield* client.runs({ _tag: "live" }).pipe(Effect.orDie);
      expect(Arr.map(runs, (one) => one.cwd)).toEqual([root]);

      const short = yield* carry({
        kind: "start",
        workflow: "branches",
        workspace: "projects-root",
        inputs: { size: "small" },
      });
      expect(short.ok).toBe(false);
      if (short.ok) {
        return;
      }
      expect(short.error.message).toContain('"goal"');
      expect(short.error.message).toContain('as ""');

      const nowhere = yield* carry({ kind: "start", workflow: "proof", inputs: { note: "x" } });
      expect(nowhere.ok).toBe(false);
      if (nowhere.ok) {
        return;
      }
      expect(nowhere.error.message).toContain('"workspace"');
      expect(nowhere.error.message).toContain("the action's workspace");
      expect(nowhere.error.message).not.toContain("--input");
    }),
  ));

test("chat's start at projects-root remembers how far it goes for projects-root, not for chat's own directory", () =>
  inHerd(({ world, env, herdFile }) =>
    Effect.gen(function* () {
      const root = `${world.home}/projects`;
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(root, { recursive: true })),
      );
      yield* writeConfigValue(world.config, "projects.root", root);
      yield* save(world.user, ["reached.workflow.ts"]);
      const proposal = yield* record(herdFile, {
        interpretation: "start it",
        targets: [],
        actions: [
          {
            kind: "start",
            workflow: "reached",
            workspace: "projects-root",
            // oxlint-disable-next-line unicorn/no-thenable -- the Input is named `then`
            inputs: { goal: "x", then: "ship" },
          },
        ],
        allowedNow: [],
        intentVersions: {},
        by: "evaluator:call-1",
      });
      const started = yield* carryOutProposal(env, proposal.id, proposal.content_hash, {
        origin: "chat",
        requestId: "req-3",
      });
      expect(started.ok).toBe(true);
      expect(yield* savedReaches(env.userDir)).toEqual([
        { workflow: "reached", project: "projects-root", value: "ship" },
      ]);
    }),
  ));

test("a confirmed start goes through the same Input settling a typed one does", () =>
  inHerd(({ world, env, herdFile }) =>
    Effect.gen(function* () {
      const run = yield* hostedRun(world, "a picker");

      const proposal = yield* record(herdFile, {
        interpretation: "start one and hold the other",
        targets: [{ run: run.id }],
        actions: [
          { kind: "start", workflow: "proof", inputs: {} },
          { kind: "hold", run: run.id },
        ],
        allowedNow: [],
        intentVersions: { [run.id]: 1 },
        by: "evaluator:call-1",
      });

      // WARNING: start takes the same two steps as run start, so an unnamed Input is refused, not guessed; no human is there to ask.
      const out = yield* carryOutProposal(env, proposal.id, proposal.content_hash, board);
      expect(out.ok).toBe(false);
      if (out.ok) {
        return;
      }
      expect(out.error.details).toMatchObject({
        results: [{ kind: "start", state: "failed" }, { kind: "hold" }],
      });
      expect(out.error.message).toContain("note");
    }),
  ));

test("a confirmed set_verification grants a running Run a check, and a later one withdraws it", () =>
  inHerd(({ world, env, herdFile }) =>
    Effect.gen(function* () {
      const run = yield* hostedRun(world, "a picker");
      const confirm = (action: Action) =>
        Effect.gen(function* () {
          const version = (yield* readIntent(run.dir))?.version ?? 1;
          const proposal = yield* record(herdFile, {
            interpretation: "change what proves it",
            targets: [{ run: run.id }],
            actions: [action],
            allowedNow: [],
            intentVersions: { [run.id]: version },
            by: "evaluator:call-1",
          });
          return yield* carryOutProposal(env, proposal.id, proposal.content_hash, board);
        });

      const granted = yield* confirm({
        kind: "set_verification",
        run: run.id,
        name: "unit",
        command: { executable: "true", argv: [], cwd: "worktree" },
      });
      expect(granted.ok).toBe(true);
      expect((yield* readIntent(run.dir))?.authority.run_verification).toEqual([
        { name: "unit", executable: "true", argv: [], cwd: "worktree" },
      ]);

      const away = yield* confirm({
        kind: "set_verification",
        run: run.id,
        name: "away",
        command: { executable: "true", argv: [], cwd: "/" },
      });
      expect(away.ok).toBe(false);
      if (!away.ok) {
        expect(away.error.message).toContain(`is not inside run ${run.id}`);
      }
      expect((yield* readIntent(run.dir))?.authority.run_verification).toEqual([
        { name: "unit", executable: "true", argv: [], cwd: "worktree" },
      ]);

      const withdrawn = yield* confirm({ kind: "set_verification", run: run.id, name: "unit" });
      expect(withdrawn.ok).toBe(true);
      expect((yield* readIntent(run.dir))?.authority.run_verification).toEqual([]);
    }),
  ));

test("remember_verification keeps a finished Run's checks for its repository, and overwrites only when told", () =>
  inHerd(({ world, env, herdFile }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const unit = { name: "unit", executable: "true", argv: [], cwd: "worktree" };
      const worktree = `${world.home}/worktree`;
      yield* fs.makeDirectory(worktree, { recursive: true });
      yield* exec(["git", "init", "-q"], { cwd: worktree });
      for (const cwd of [world.project, worktree]) {
        yield* exec(["git", "remote", "add", "origin", "git@example.test:team/app.git"], { cwd });
      }
      const run = yield* settledRun(world, "hello", { workspace: worktree });
      const client = yield* connect(world.state).pipe(Effect.orDie);
      expect((yield* client.run({ runId: run.id }).pipe(Effect.orDie))?.cwd).toBe(worktree);
      yield* writeIntent(run.dir, seedIntent(run.id, { runVerification: [unit] }));
      const carry = (replace?: boolean) =>
        Effect.gen(function* () {
          const proposal = yield* record(herdFile, {
            interpretation: "keep these checks for the repository",
            targets: [{ run: run.id }],
            actions: [
              replace === undefined
                ? { kind: "remember_verification", run: run.id }
                : { kind: "remember_verification", run: run.id, replace },
            ],
            allowedNow: [],
            intentVersions: {},
            by: "chat",
          });
          return yield* carryOutProposal(env, proposal.id, proposal.content_hash, board);
        });

      expect((yield* carry()).ok).toBe(true);
      const file = `${world.config}/verify/example.test/team/app.json`;
      expect(yield* fs.readFileString(file)).toContain('"executable": "true"');
      yield* fs.remove(worktree, { recursive: true });
      expect((yield* carry()).ok).toBe(false);
      expect((yield* carry(true)).ok).toBe(true);
    }),
  ));

test("a proposal is pending until it is answered or it expires", () => {
  const now = epochMs("2026-09-09T10:00:00Z");
  const proposal: ProposalLine = {
    kind: "proposal",
    id: "p1",
    created_at: "2026-09-09T09:00:00Z",
    expires_at: "2026-09-09T11:00:00Z",
    interpretation: "hold it",
    targets: [{ run: "r1" }],
    actions: [{ kind: "hold", run: "r1" }],
    allowed_now: [],
    intent_versions: { r1: 1 },
    content_hash: "abc",
    by: "evaluator:call-1",
    state: "pending",
  };
  expect(Arr.map(pendingFor([proposal], "r1", now), (line) => line.id)).toEqual(["p1"]);
  expect(pendingFor([proposal], "r2", now)).toEqual([]);
  const settled = { id: "p1", at: "t", by: "human:1" } as const;
  expect(pendingFor([proposal, { ...settled, kind: "confirmed" }], "r1", now)).toEqual([]);
  expect(pendingFor([proposal, { ...settled, kind: "declined" }], "r1", now)).toEqual([]);
  expect(pendingFor([proposal], "r1", epochMs("2026-09-09T12:00:00Z"))).toEqual([]);
});

test("a proposal about the installation is waiting on the Herd, not on any Run", () =>
  runEffect(
    Effect.gen(function* () {
      // WARNING: upgrade and similar actions name no Run, so they record no targets; a board asking per Run would never draw them.
      const herdWide = yield* record(file, {
        interpretation: "bring this installation up to date",
        targets: [],
        actions: [{ kind: "upgrade" }],
        allowedNow: [],
        intentVersions: {},
        by: "chat:c-1",
      });
      const lines = yield* read(file);
      const now = epochMs(herdWide.expires_at) - 1;
      expect(Arr.map(pendingHerdWide(lines, now), (p) => p.id)).toEqual([herdWide.id]);
      yield* written();
      const both = yield* read(file);
      expect(Arr.map(pendingHerdWide(both, now), (p) => p.id)).toEqual([herdWide.id]);
      expect(Arr.map(pendingFor(both, "r1", now), (p) => p.id)).not.toContain(herdWide.id);
    }),
  ));

test("a confirmed proposal that crashed mid-step requires reconciliation and resumes remaining steps once reconciled", () =>
  runEffect(
    Effect.gen(function* () {
      const proposal = yield* record(file, {
        interpretation: "two-step crash recovery",
        targets: [],
        actions: [
          { kind: "none", why: "step 0" },
          { kind: "none", why: "step 1" },
          { kind: "none", why: "step 2" },
        ],
        allowedNow: [],
        intentVersions: {},
        by: "evaluator:crash-1",
      });
      yield* confirm(file, proposal.id, proposal.content_hash, human, new Map());
      yield* stepStarted(file, proposal.id, 0);
      yield* stepSettled(file, proposal.id, 0, "applied", "step 0");
      yield* stepStarted(file, proposal.id, 1);

      expect(
        yield* confirm(file, proposal.id, proposal.content_hash, board, new Map()),
      ).toMatchObject({ refused: "reconcile_required" });

      expect(yield* reconcileStep(file, proposal.id, 1, "applied", human)).toMatchObject({
        refused: null,
      });
      const resumed = yield* confirm(file, proposal.id, proposal.content_hash, board, new Map());
      expect(resumed).toMatchObject({ resumed: true });
      if ("refused" in resumed) {
        throw new Error("expected resumed confirmation");
      }
      expect(resumed.settledSteps?.get(0)).toEqual({ state: "applied", note: "step 0" });
      expect(resumed.settledSteps?.get(1)?.state).toBe("applied");
      expect(resumed.settledSteps?.has(2)).toBe(false);

      yield* stepStarted(file, proposal.id, 2);
      yield* stepSettled(file, proposal.id, 2, "applied", "step 2");
      expect(
        yield* confirm(file, proposal.id, proposal.content_hash, board, new Map()),
      ).toMatchObject({ refused: "not_pending" });
    }),
  ));

test("a confirmed non-escalation proposal that crashed mid-step still resumes after expires_at", () =>
  runEffect(
    Effect.gen(function* () {
      const proposal = yield* record(file, {
        interpretation: "expired crash recovery",
        targets: [],
        actions: [
          { kind: "none", why: "step 0" },
          { kind: "none", why: "step 1" },
        ],
        allowedNow: [],
        intentVersions: {},
        by: "evaluator:crash-expired",
      });
      yield* confirm(file, proposal.id, proposal.content_hash, human, new Map());
      yield* stepStarted(file, proposal.id, 0);
      expect(yield* reconcileStep(file, proposal.id, 0, "applied", human)).toMatchObject({
        refused: null,
      });

      const afterExpiry = epochMs(proposal.expires_at) + 60_000;
      const lines = yield* read(file);
      const judged = judgeConfirmation(
        lines,
        proposal.id,
        proposal.content_hash,
        board,
        afterExpiry,
        new Map(),
      );
      expect(judged).toMatchObject({ resumed: true });
      if ("refused" in judged) {
        throw new Error("expected expired confirmed proposal to resume after crash");
      }
      expect(judged.settledSteps?.get(0)?.state).toBe("applied");
      expect(judged.settledSteps?.has(1)).toBe(false);
    }),
  ));

test("a proposal that crashed after confirmed and before step 0 resumes through the host without breaking duplicate confirm refusal", () =>
  inHerd(({ world, herdFile }) =>
    Effect.gen(function* () {
      const proposal = yield* record(herdFile, {
        interpretation: "crash before step 0",
        targets: [],
        actions: [
          { kind: "none", why: "step 0" },
          { kind: "none", why: "step 1" },
        ],
        allowedNow: [],
        intentVersions: {},
        by: "evaluator:crash-step-0",
      });
      yield* confirm(herdFile, proposal.id, proposal.content_hash, human, new Map());

      expect(
        yield* confirm(herdFile, proposal.id, proposal.content_hash, human, new Map()),
      ).toMatchObject({ refused: "not_pending" });

      const afterExpiry = epochMs(proposal.expires_at) + 60_000;
      const judged = judgeConfirmation(
        yield* read(herdFile),
        proposal.id,
        proposal.content_hash,
        human,
        afterExpiry,
        new Map(),
        undefined,
        {},
        true,
      );
      expect(judged).toMatchObject({ resumed: true });

      const directAllowed = yield* confirm(
        herdFile,
        proposal.id,
        proposal.content_hash,
        human,
        new Map(),
      ).pipe(Effect.provideService(AllowUnstartedProposalResume, true));
      expect(directAllowed).toMatchObject({ resumed: true });

      yield* connect(world.state).pipe(Effect.orDie);
      const door = yield* frontDoor(socketOf(world.state));
      yield* door.declare({ frontDoor: "cli-tty" });
      const replayed = yield* door
        .confirm({
          proposal: proposal.id,
          hash: proposal.content_hash,
          request: human.requestId,
        })
        .pipe(Effect.orDie);
      expect(Arr.map(replayed.results, (step) => step.state)).toEqual(["applied", "applied"]);
      expect(
        Arr.map(stepResults(yield* read(herdFile), proposal.id), (step) => step.state),
      ).toEqual(["applied", "applied"]);
      expect(
        yield* confirm(herdFile, proposal.id, proposal.content_hash, human, new Map()).pipe(
          Effect.provideService(AllowUnstartedProposalResume, true),
        ),
      ).toMatchObject({ refused: "not_pending" });

      const secondProposal = yield* record(herdFile, {
        interpretation: "crash before step 0 new request",
        targets: [],
        actions: [{ kind: "none", why: "only step" }],
        allowedNow: [],
        intentVersions: {},
        by: "evaluator:crash-step-0-new-req",
      });
      yield* confirm(herdFile, secondProposal.id, secondProposal.content_hash, human, new Map());
      const retried = yield* door
        .confirm({
          proposal: secondProposal.id,
          hash: secondProposal.content_hash,
          request: "req-fresh-after-restart",
        })
        .pipe(Effect.orDie);
      expect(Arr.map(retried.results, (step) => step.state)).toEqual(["applied"]);
    }),
  ));

test("admit accepts any open question in pendingChoices and sole-question empty choiceId", () => {
  const q1: Action = { kind: "answer", run: "r1", choiceId: "q1", answer: "yes" };
  const q2: Action = { kind: "answer", run: "r1", choiceId: "q2", answer: "no" };
  const sole: Action = { kind: "answer", run: "r1", choiceId: "", answer: "yes" };
  const missing: Action = { kind: "answer", run: "r1", choiceId: "q3", answer: "nope" };

  expect(admit(q1, ctx({ pendingChoices: ["q1", "q2"] }))).toBeNull();
  expect(admit(q2, ctx({ pendingChoices: ["q1", "q2"] }))).toBeNull();
  expect(admit(missing, ctx({ pendingChoices: ["q1", "q2"] }))).toContain('"q1", "q2"');
  expect(admit(sole, ctx({ pendingChoices: ["q1"] }))).toBeNull();
  expect(admit(sole, ctx({ pendingChoices: ["q1", "q2"] }))).toContain('"q1", "q2"');
  expect(admit(sole, ctx({ pendingChoices: [] }))).toContain("not asking a Choice");
});

test("concurrent confirm calls on a multi-step proposal execute each step once while crash recovery resumes on a fresh instance", () =>
  runEffect(
    Effect.gen(function* () {
      const env = readEnv({
        HOME: stateDir,
        COLLIE_STATE_DIR: stateDir,
        COLLIE_CWD: stateDir,
      });
      const executed: Array<string> = [];
      const firstStarted = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      registerExecutor("task_archive", (action) =>
        Effect.gen(function* () {
          executed.push(action.task);
          if (action.task === "t-1") {
            yield* Deferred.succeed(firstStarted, undefined);
            yield* Deferred.await(releaseFirst);
          }
          return { state: "applied" as const, note: `archived ${action.task}` };
        }),
      );

      yield* Effect.gen(function* () {
        const proposal = yield* record(file, {
          interpretation: "archive two tasks",
          targets: [],
          actions: [
            { kind: "none", why: "step 0" },
            { kind: "task_archive", task: "t-1" },
            { kind: "task_archive", task: "t-2" },
          ],
          allowedNow: [],
          intentVersions: {},
          by: "evaluator:concurrent-1",
        });

        const firstFiber = yield* carryOut(env, proposal.id, proposal.content_hash, human).pipe(
          Effect.provideService(AllowUnstartedProposalResume, true),
          Effect.forkChild,
        );
        yield* Deferred.await(firstStarted);

        const second = yield* carryOut(env, proposal.id, proposal.content_hash, board).pipe(
          Effect.provideService(AllowUnstartedProposalResume, true),
          Effect.result,
        );
        const direct = yield* confirm(
          file,
          proposal.id,
          proposal.content_hash,
          board,
          new Map(),
        ).pipe(Effect.provideService(AllowUnstartedProposalResume, true));

        yield* Deferred.succeed(releaseFirst, undefined);
        const first = yield* Fiber.join(firstFiber);

        expect(second._tag).toBe("Failure");
        if (second._tag === "Failure") {
          expect(second.failure).toMatchObject({ refused: "not_pending" });
        }
        expect(direct).toMatchObject({ refused: "not_pending" });
        expect(Arr.map(first.results, (step) => step.state)).toEqual([
          "applied",
          "applied",
          "applied",
        ]);
        expect(executed).toEqual(["t-1", "t-2"]);
      }).pipe(Effect.provide(recordsAt(stateDir)));

      executed.length = 0;
      const crashedId = yield* Effect.gen(function* () {
        const proposal = yield* record(file, {
          interpretation: "crash recovery on fresh instance",
          targets: [],
          actions: [
            { kind: "task_archive", task: "t-crash-0" },
            { kind: "task_archive", task: "t-crash-1" },
          ],
          allowedNow: [],
          intentVersions: {},
          by: "evaluator:crash-fresh",
        });
        yield* confirm(file, proposal.id, proposal.content_hash, human, new Map());
        yield* stepStarted(file, proposal.id, 0);
        yield* stepSettled(file, proposal.id, 0, "applied", "archived t-crash-0");
        return { id: proposal.id, hash: proposal.content_hash };
      }).pipe(Effect.provide(recordsAt(stateDir)));

      const resumed = yield* carryOut(env, crashedId.id, crashedId.hash, board).pipe(
        Effect.provide(recordsAt(stateDir)),
      );
      expect(Arr.map(resumed.results, (step) => step.state)).toEqual(["applied", "applied"]);
      expect(executed).toEqual(["t-crash-1"]);
    }),
  ));
