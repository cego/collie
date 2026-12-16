import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Option, Schema, Stream } from "effect";
import { sectionOf } from "../src/board-model";
import { connect } from "../src/host";
import { Registry, runDir } from "../src/engine";
import { readEnv } from "../src/env";
import { resetExecutors } from "../src/executors";
import { findingsIn } from "../src/output";
import { toolNamed } from "../src/tools";
import { FakeBin } from "./support/bin";
import { exec } from "./support/command";
import { installFakeSkills } from "./support/defs";
import { runEffect } from "./support/effect";
import { forgeOnPath, serveForges } from "./support/forge";
import type { FakeMr, ForgeModel } from "./support/forge";
import { openHost, root, stopHost, until } from "./support/host";
import { Rig } from "./support/recorder";
import { collie } from "./support/world";
import type { World } from "./support/world";
import { watching } from "./support/watching";

const PROJECT = "gitlab.cego.dk/mk/collie";
const TARGET = `https://${PROJECT}/-/merge_requests/7`;
const MR_REF = "refs/merge-requests/7/head";

const F1 = { id: "F1", severity: "major", file: "src/a.ts", title: "Guard input" };
const F2 = { id: "F2", severity: "major", file: "src/b.ts", title: "Close handle" };
const F3 = { id: "F3", severity: "major", file: "src/c.ts", title: "Validate token" };

const reviewOf = (findings: ReadonlyArray<Schema.Json>) => ({
  verdict: findings.length === 0 ? "clean" : "findings",
  summary: "Review complete.",
  findings,
  dropped: [],
  fixed: [],
});

const mrOf = (head: string, over: Partial<FakeMr> = {}): FakeMr => ({
  project: PROJECT,
  iid: "7",
  state: "open",
  head,
  author: "mk",
  sourceBranch: "feature",
  checks: [{ name: "test", state: "passed" }],
  ...over,
});

const modelOf = (head: string, over: Partial<ForgeModel> = {}): ForgeModel => ({
  installed: true,
  loggedIn: ["gitlab.cego.dk"],
  login: "mk",
  mrs: [mrOf(head)],
  ...over,
});

const git = (args: ReadonlyArray<string>, cwd: string) =>
  exec(["git", "-c", "user.name=mk", "-c", "user.email=mk@example.com", ...args], { cwd }).pipe(
    Effect.filterOrElse(
      (ran) => ran.exitCode === 0,
      (ran) => Effect.die(new Error(`git ${Arr.join(args, " ")}: ${ran.stderr}`)),
    ),
  );

const setupRepo = (rig: Rig) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(rig.projectDir, { recursive: true });
    yield* git(["init", "-q", "--bare", `${rig.root}/origin.git`], rig.root);
    yield* git(["init", "-q", "-b", "main"], rig.projectDir);
    yield* git(["remote", "add", "origin", `${rig.root}/origin.git`], rig.projectDir);
    yield* git(
      ["config", `url.${rig.root}/origin.git.insteadOf`, `https://${PROJECT}.git`],
      rig.projectDir,
    );
    yield* git(["commit", "-q", "--allow-empty", "-m", "start"], rig.projectDir);
    yield* git(["push", "-q", "origin", "main"], rig.projectDir);
    yield* git(["checkout", "-q", "-b", "feature"], rig.projectDir);
    yield* git(["commit", "-q", "--allow-empty", "-m", "work"], rig.projectDir);
    yield* git(["push", "-q", "origin", "feature", `HEAD:${MR_REF}`], rig.projectDir);
    yield* git(["config", "--unset-all", `url.${rig.root}/origin.git.insteadOf`], rig.projectDir);
    yield* git(["remote", "set-url", "origin", `https://${PROJECT}.git`], rig.projectDir);
    yield* git(["remote", "set-url", "--push", "origin", `${rig.root}/origin.git`], rig.projectDir);
    return Str.trim((yield* git(["rev-parse", "HEAD"], rig.projectDir)).stdout);
  });

const cardFor = (client: Effect.Success<ReturnType<typeof connect>>, run: string) =>
  Effect.map(client.boardFresh(), (first) =>
    first._tag === "Snapshot"
      ? Option.getOrUndefined(
          Arr.findFirst(
            first.tasks,
            (card) => card.run === run || card.children.some((one) => one.run === run),
          ),
        )
      : undefined,
  );

const decodeRunId = Schema.decodeUnknownEffect(Schema.Struct({ run: Schema.String }));

test(
  "selected Improve via CLI fixes only the chosen findings, preserves the third in the ledger, and holds the card until dismissed",
  () =>
    runEffect(
      Effect.gen(function* () {
        resetExecutors();
        const rig = yield* Rig.scoped();
        yield* rig.startCore();
        yield* installFakeSkills(rig.root);
        const first = yield* setupRepo(rig);
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(
          `${rig.userDir}/config.json`,
          '{"review":{"follow_through":false}}\n',
        );
        const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/forge-bin`), (one) =>
          one.restore(),
        );
        const forge = yield* forgeOnPath(bin, "gitlab", modelOf(first));
        const api = yield* serveForges(forge);
        yield* rig.queueOutputs([
          reviewOf([F1, F2, F3]),
          { writes: [], output: null, owed: true },
          reviewOf([
            { ...F1, status: "fixed" },
            { ...F2, status: "fixed" },
            { severity: "major", file: "src/c.ts", title: "Validate token" },
          ]),
        ]);
        const hostCommand = yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Array(Schema.String)),
        )([process.execPath, `${root}src/main.ts`]);
        const baseEnv = {
          ...rig.env(),
          PATH: `${bin.dir}:${rig.env().PATH}`,
          COLLIE_ROOT: root,
          COLLIE_STATE_DIR: rig.stateDir,
          COLLIE_USER_DIR: rig.userDir,
          COLLIE_CWD: rig.projectDir,
          COLLIE_HOST: hostCommand,
          COLLIE_FORGE_API: api,
          COLLIE_HOST_MERGES_EVERY: "100 millis",
        };
        const hostHandle = yield* openHost(rig.stateDir, { env: baseEnv });
        yield* Effect.addFinalizer(() =>
          hostHandle.child
            .kill({ killSignal: "SIGKILL" })
            .pipe(
              Effect.ignore,
              Effect.andThen(hostHandle.child.exitCode.pipe(Effect.ignore)),
              Effect.andThen(stopHost(rig.stateDir).pipe(Effect.ignore)),
            ),
        );
        const world: World = {
          install: root,
          user: rig.userDir,
          state: rig.stateDir,
          config: rig.userDir,
          home: rig.root,
          project: rig.projectDir,
        };
        const client = yield* connect(rig.stateDir);
        yield* client.declare({ frontDoor: "board" });
        const started = yield* client.start({
          project: rig.projectDir,
          id: "review",
          request: "review-1",
          input: { target: TARGET },
        });
        const parent = started.runId;
        const menu = yield* until(
          () => client.run({ runId: parent }),
          (view) => (view?.waiting.length ?? 0) > 0,
        );
        yield* client.answer({
          runId: parent,
          decision: menu!.waiting[0]!.name,
          value: "Post",
          request: "post-1",
        });
        yield* until(
          () => client.run({ runId: parent }),
          (view) => view?.status.status === "complete",
        );
        const originalFindings = yield* client.runFindings({ runId: parent });
        const originalF3 = Arr.findFirst(originalFindings, (one) => one.id === "F3").pipe(
          Option.getOrThrow,
        );
        expect(originalF3.note).toBeTruthy();

        const acted = yield* collie(
          world,
          ["run", "action", parent, "improve", "--input", 'findings=["F1","F2"]'],
          baseEnv,
        );
        expect(acted.envelope.ok).toBe(true);
        const { run: child } = yield* decodeRunId(acted.envelope.data);

        const parentAfter = yield* client.runFindings({ runId: parent });
        expect(parentAfter).toMatchObject([
          { id: "F1", status: "taken", disposition: { offer: "improve", run: child } },
          { id: "F2", status: "taken", disposition: { offer: "improve", run: child } },
          { id: "F3", status: "open" },
        ]);

        const promptFile = `${rig.stateDir}/agents/${child}/fix.prompt.md`;
        yield* until(
          () => fs.exists(promptFile),
          (exists) => exists,
        );
        const prompt = yield* fs.readFileString(promptFile);
        expect(prompt).toContain("Guard input");
        expect(prompt).toContain("Close handle");
        expect(prompt).not.toContain("Validate token");

        const childView = yield* client.run({ runId: child });
        const checkout = childView!.cwd;
        yield* git(["commit", "-q", "--allow-empty", "-m", "fix F1 and F2"], checkout);
        yield* git(["push", "-q", "origin", "HEAD:refs/heads/feature", `HEAD:${MR_REF}`], checkout);
        const second = Str.trim((yield* git(["rev-parse", "HEAD"], checkout)).stdout);
        yield* forge.set(modelOf(second, { ancestry: { [second]: [first] } }));
        yield* fs.writeFileString(
          `${rig.stateDir}/agents/${child}/fix.json`,
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
            verdict: "clean",
            fixed: [F1, F2],
            disputed: [],
            checks: [],
          }),
        );

        const settled = yield* until(
          () => client.run({ runId: child }),
          (view) => view?.status.status === "complete" || view?.status.status === "failed",
        );
        expect(settled?.status.status).toBe("complete");

        const ledger = yield* client.runFindings({ runId: child });
        expect(ledger).toHaveLength(3);
        expect(ledger).toMatchObject([
          { id: "F1", judgement: "fixed", status: "fixed", head: second },
          { id: "F2", judgement: "fixed", status: "fixed", head: second },
          { id: "F3", judgement: "open", status: "open", head: first, note: originalF3.note },
        ]);

        const refreshed = yield* until(
          () => cardFor(client, child),
          (card) =>
            card?.state === "done" &&
            (card.offers ?? []).some(
              (one) => one.id === "improve" && one.run === child && one.unavailable === undefined,
            ),
        );
        expect(sectionOf(refreshed!)).toBe("waiting");

        yield* client.dispose({
          runId: child,
          kind: "abandoned",
          ref: TARGET,
          note: "Test MR standing separately",
          request: "dispose-mr-1",
        });
        const held = yield* until(
          () => cardFor(client, child),
          (card) =>
            card?.state === "done" &&
            (card.offers ?? []).some(
              (one) => one.id === "improve" && one.run === child && one.unavailable === undefined,
            ),
        );
        expect(sectionOf(held!)).toBe("waiting");
        expect(held?.landed).toBe(false);

        const dismissed = yield* collie(
          world,
          ["run", "finding", child, "F3", "--dismiss", "Handle in a separate PR"],
          baseEnv,
        );
        expect(dismissed.envelope.ok).toBe(true);
        yield* until(
          () => cardFor(client, child),
          (card) => card?.landed === true,
        );
      }).pipe(Effect.scoped, Effect.orDie),
    ),
  60_000,
);

test(
  "an open MR keeps a Task in its normal standing even after all findings are dismissed",
  () =>
    runEffect(
      Effect.gen(function* () {
        resetExecutors();
        const rig = yield* Rig.scoped();
        yield* rig.startCore();
        yield* installFakeSkills(rig.root);
        const first = yield* setupRepo(rig);
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(
          `${rig.userDir}/config.json`,
          '{"review":{"follow_through":false}}\n',
        );
        const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/forge-bin`), (one) =>
          one.restore(),
        );
        const forge = yield* forgeOnPath(bin, "gitlab", modelOf(first));
        const api = yield* serveForges(forge);
        yield* rig.queueOutputs([reviewOf([F1])]);
        const baseEnv = {
          ...rig.env(),
          PATH: `${bin.dir}:${rig.env().PATH}`,
          COLLIE_ROOT: root,
          COLLIE_STATE_DIR: rig.stateDir,
          COLLIE_USER_DIR: rig.userDir,
          COLLIE_CWD: rig.projectDir,
          COLLIE_FORGE_API: api,
          COLLIE_HOST_MERGES_EVERY: "100 millis",
        };
        const hostHandle = yield* openHost(rig.stateDir, { env: baseEnv });
        yield* Effect.addFinalizer(() =>
          hostHandle.child
            .kill({ killSignal: "SIGKILL" })
            .pipe(
              Effect.ignore,
              Effect.andThen(hostHandle.child.exitCode.pipe(Effect.ignore)),
              Effect.andThen(stopHost(rig.stateDir).pipe(Effect.ignore)),
            ),
        );
        const client = yield* connect(rig.stateDir);
        yield* client.declare({ frontDoor: "board" });
        const owned = (yield* client.start({
          project: rig.projectDir,
          id: "review",
          request: "review-with-mr",
          input: { target: TARGET },
          task: "task-mr-owned",
        })).runId;
        const ownedMenu = yield* until(
          () => client.run({ runId: owned }),
          (view) => (view?.waiting.length ?? 0) > 0,
        );
        yield* client.answer({
          runId: owned,
          decision: ownedMenu!.waiting[0]!.name,
          value: "Don't post",
          request: "dont-post-owned",
        });
        yield* until(
          () => client.run({ runId: owned }),
          (view) => view?.status.status === "complete",
        );
        yield* fs.writeFileString(`${runDir(rig.stateDir, owned)}/merge-request`, `${TARGET}\n`);
        yield* client.setFinding({
          runId: owned,
          id: "F1",
          status: "dismissed",
          reason: "Cleared findings only",
          request: "dismiss-owned-f1",
        });
        const mrCard = yield* until(
          () => cardFor(client, owned),
          (card) => card?.state === "done" && card.mr !== null,
        );
        expect(mrCard?.landed).toBe(false);
      }).pipe(Effect.scoped, Effect.orDie),
    ),
  60_000,
);

test(
  "Improve validates ownership, head, sibling and dispositions across chat, board and direct starts",
  () =>
    runEffect(
      Effect.gen(function* () {
        resetExecutors();
        const rig = yield* Rig.scoped();
        yield* rig.startCore();
        yield* installFakeSkills(rig.root);
        const first = yield* setupRepo(rig);
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(
          `${rig.userDir}/config.json`,
          '{"review":{"follow_through":false}}\n',
        );
        const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/forge-bin`), (one) =>
          one.restore(),
        );
        const forge = yield* forgeOnPath(
          bin,
          "gitlab",
          modelOf(first, { mrs: [mrOf(first, { author: "ann" })] }),
        );
        const api = yield* serveForges(forge);
        yield* rig.queueOutputs([
          reviewOf([F1, F2, F3]),
          { writes: [], output: null, owed: true },
          reviewOf([{ ...F2, status: "fixed" }]),
          { writes: [], output: null, owed: true },
        ]);
        const hostCommand = yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Array(Schema.String)),
        )([process.execPath, `${root}src/main.ts`]);
        const baseEnv = {
          ...rig.env(),
          PATH: `${bin.dir}:${rig.env().PATH}`,
          COLLIE_ROOT: root,
          COLLIE_STATE_DIR: rig.stateDir,
          COLLIE_USER_DIR: rig.userDir,
          COLLIE_CWD: rig.projectDir,
          COLLIE_HOST: hostCommand,
          COLLIE_FORGE_API: api,
          COLLIE_HOST_MERGES_EVERY: "100 millis",
        };
        const hostHandle = yield* openHost(rig.stateDir, { env: baseEnv });
        yield* Effect.addFinalizer(() =>
          hostHandle.child
            .kill({ killSignal: "SIGKILL" })
            .pipe(
              Effect.ignore,
              Effect.andThen(hostHandle.child.exitCode.pipe(Effect.ignore)),
              Effect.andThen(stopHost(rig.stateDir).pipe(Effect.ignore)),
            ),
        );
        const env = readEnv(baseEnv);
        const client = yield* connect(rig.stateDir);
        yield* client.declare({ frontDoor: "board" });
        const parent = (yield* client.start({
          project: rig.projectDir,
          id: "review",
          request: "review-val",
          input: { target: TARGET },
        })).runId;
        const menu = yield* until(
          () => client.run({ runId: parent }),
          (view) => (view?.waiting.length ?? 0) > 0,
        );
        yield* client.answer({
          runId: parent,
          decision: menu!.waiting[0]!.name,
          value: "Don't post",
          request: "dont-post",
        });
        yield* until(
          () => client.run({ runId: parent }),
          (view) => view?.status.status === "complete",
        );

        expect(
          yield* toolNamed("collie_do")!.call(env, {
            actions: [
              {
                kind: "take_offer",
                run: parent,
                offer: "improve",
                inputs: { findings: '["F1"]' },
              },
            ],
          }),
        ).toContain("someone else's branch");
        expect(
          yield* client
            .start({
              project: rig.projectDir,
              id: "review-improve",
              request: "direct-foreign",
              input: { target: TARGET },
              options: { previous: parent },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostRefused" });

        yield* forge.set(
          modelOf("stale-head-different", {
            mrs: [mrOf("stale-head-different", { author: "mk" })],
          }),
        );
        expect(
          yield* client
            .act({
              actions: [
                {
                  kind: "take_offer",
                  run: parent,
                  offer: "improve",
                  inputs: { findings: '["F1"]' },
                },
              ],
              request: "board-stale-head",
            })
            .pipe(Effect.map((reply) => reply[0]?.state)),
        ).toBe("failed");
        expect(
          yield* client
            .start({
              project: rig.projectDir,
              id: "review-improve",
              request: "direct-stale-head",
              input: { target: TARGET },
              options: { previous: parent },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostRefused" });

        yield* forge.set(modelOf(first, { mrs: [mrOf(first, { author: "mk" })] }));
        yield* client.setFinding({
          runId: parent,
          id: "F1",
          status: "dismissed",
          reason: "Not needed",
          request: "dismiss-f1",
        });
        expect(
          yield* toolNamed("collie_do")!.call(env, {
            actions: [
              {
                kind: "take_offer",
                run: parent,
                offer: "improve",
                inputs: { findings: '["F1"]' },
              },
            ],
          }),
        ).toContain("actionable");

        const live = yield* client.invoke({
          runId: parent,
          offer: "improve",
          input: { findings: ["F2"] },
          request: "live-improve",
        });
        yield* until(
          () => fs.exists(`${rig.stateDir}/agents/${live.runId}/fix.prompt.md`),
          (exists) => exists,
        );
        expect(
          yield* client
            .start({
              project: rig.projectDir,
              id: "review-improve",
              request: "direct-while-live",
              input: { target: TARGET },
              options: { previous: parent },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostRefused" });

        yield* client.setFinding({
          runId: parent,
          id: "F1",
          status: "open",
          reason: null,
          request: "reopen-f1",
        });
        yield* client.setFinding({
          runId: parent,
          id: "F1",
          status: "dismissed",
          reason: "Still out",
          request: "redismiss-f1",
        });
        yield* fs.writeFileString(
          `${rig.stateDir}/agents/${live.runId}/fix.json`,
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
            verdict: "clean",
            fixed: [],
            disputed: [F2],
            checks: [],
          }),
        );
        yield* until(
          () => client.run({ runId: live.runId }),
          (view) => view?.status.status === "complete" || view?.status.status === "failed",
        );

        const direct = yield* client.start({
          project: rig.projectDir,
          id: "review-improve",
          request: "direct-remaining",
          input: { target: TARGET },
          options: { previous: parent },
        });
        expect((yield* client.run({ runId: direct.runId }))?.input).toMatchObject({
          findings: ["F3"],
        });
      }).pipe(Effect.scoped, Effect.orDie),
    ),
  60_000,
);

test("follow-through reconciliation requires one-to-one matching and rejects a known ID carrying another entry's title", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      yield* rig.startCore();
      yield* installFakeSkills(rig.root);
      const first = yield* setupRepo(rig);
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        `${rig.userDir}/config.json`,
        '{"review":{"follow_through":false}}\n',
      );
      const host = watching(rig);
      const forge = yield* host.gitlab(modelOf(first));
      yield* rig.queueOutputs([
        reviewOf([F1, F2, F3]),
        reviewOf([
          { id: "F1", severity: "major", file: "src/b.ts", title: "Close handle", status: "fixed" },
        ]),
        reviewOf([
          { ...F1, status: "fixed" },
          { ...F2, status: "disputed", reason: "Kept intentionally" },
          { ...F3, status: "open" },
        ]),
        reviewOf([F1, { ...F1, id: "F2" }]),
        reviewOf([
          { ...F1, status: "fixed" },
          { severity: "major", file: "src/a.ts", title: "Guard input", status: "open" },
        ]),
      ]);
      yield* host.session(
        forge,
        Effect.gen(function* () {
          const registry = yield* Registry;
          const revGen = yield* registry.load(`${root}workflows/review.workflow.ts`);
          const parent = yield* registry.start({
            generation: revGen,
            request: "r-one",
            project: rig.projectDir,
            input: { target: TARGET },
          });
          yield* until(
            () => host.status(parent.runId),
            (view) => (view?.waiting.length ?? 0) > 0,
          );
          const bad = yield* registry.start({
            generation: revGen,
            request: "r-bad",
            project: rig.projectDir,
            input: { target: TARGET },
            options: { previous: parent.runId },
          });
          const failed = yield* until(
            () => host.status(bad.runId),
            (view) => view?.status.status === "failed" || view?.status.status === "complete",
          );
          expect(failed?.status.status).toBe("failed");
          expect(failed?.status.status === "failed" ? failed.status.reason : "").toContain(
            "review omitted earlier finding F2",
          );

          const good = yield* registry.start({
            generation: revGen,
            request: "r-good",
            project: rig.projectDir,
            input: { target: TARGET },
            options: { previous: parent.runId },
          });
          yield* until(
            () => host.status(good.runId),
            (view) => (view?.waiting.length ?? 0) > 0,
          );
          expect(yield* findingsIn(runDir(rig.stateDir, good.runId))).toMatchObject([
            { id: "F1", status: "fixed" },
            { id: "F2", status: "disputed", reason: "Kept intentionally" },
            { id: "F3", status: "open" },
          ]);

          const twin = yield* registry.start({
            generation: revGen,
            request: "r-twin",
            project: rig.projectDir,
            input: { target: TARGET },
          });
          yield* until(
            () => host.status(twin.runId),
            (view) => (view?.waiting.length ?? 0) > 0,
          );
          const fallback = yield* registry.start({
            generation: revGen,
            request: "r-fallback",
            project: rig.projectDir,
            input: { target: TARGET },
            options: { previous: twin.runId },
          });
          yield* until(
            () => host.status(fallback.runId),
            (view) => (view?.waiting.length ?? 0) > 0,
          );
          expect(yield* findingsIn(runDir(rig.stateDir, fallback.runId))).toMatchObject([
            { id: "F1", status: "fixed" },
            { id: "F2", status: "open" },
          ]);
        }),
      );
    }).pipe(Effect.scoped, Effect.orDie),
  ));
