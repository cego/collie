import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Option, Schema } from "effect";
import { sectionOf } from "../src/board-model";
import { connect } from "../src/host";
import { runDir } from "../src/engine";
import { readEnv } from "../src/env";
import { resetExecutors } from "../src/executors";
import { toolNamed } from "../src/tools";
import { FakeBin } from "./support/bin";
import { exec } from "./support/command";
import { installFakeSkills } from "./support/defs";
import { runEffect } from "./support/effect";
import { forgeOnPath, serveForges } from "./support/forge";
import { openHost, root, stopHost, until } from "./support/host";
import { Rig } from "./support/recorder";
import { collie } from "./support/world";
import type { World } from "./support/world";

const PROJECT = "gitlab.cego.dk/mk/collie";
const TARGET = `https://${PROJECT}/-/merge_requests/9`;
const MR_REF = "refs/merge-requests/9/head";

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
    yield* git(["remote", "add", "origin", `https://${PROJECT}.git`], rig.projectDir);
    yield* git(
      ["config", `url.${rig.root}/origin.git.insteadOf`, `https://${PROJECT}.git`],
      rig.projectDir,
    );
    yield* git(["commit", "-q", "--allow-empty", "-m", "start"], rig.projectDir);
    yield* git(["push", "-q", "origin", "main"], rig.projectDir);
    yield* git(
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      rig.projectDir,
    );
    yield* git(["checkout", "-q", "-b", "feature"], rig.projectDir);
    yield* git(["commit", "-q", "--allow-empty", "-m", "work"], rig.projectDir);
    yield* git(["push", "-q", "origin", "feature", `HEAD:${MR_REF}`], rig.projectDir);
    yield* git(["config", "--unset-all", `url.${rig.root}/origin.git.insteadOf`], rig.projectDir);
    yield* git(["remote", "set-url", "origin", `https://${PROJECT}.git`], rig.projectDir);
    yield* git(["remote", "set-url", "--push", "origin", `${rig.root}/origin.git`], rig.projectDir);
    return Str.trim((yield* git(["rev-parse", "HEAD"], rig.projectDir)).stdout);
  });

const decodeRunId = Schema.decodeUnknownEffect(Schema.Struct({ run: Schema.String }));

const cardFor = (client: Effect.Success<ReturnType<typeof connect>>, run: string) =>
  Effect.map(client.boardFresh(), (first) =>
    first._tag === "Snapshot"
      ? Option.getOrUndefined(Arr.findFirst(first.tasks, (card) => card.run === run))
      : undefined,
  );

test(
  "Investigate further on an investigation finding and Plan this on a review finding bind only that finding and its report",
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
        const forge = yield* forgeOnPath(bin, "gitlab", {
          installed: true,
          loggedIn: ["gitlab.cego.dk"],
          login: "mk",
          mrs: [
            {
              project: PROJECT,
              iid: "9",
              state: "open",
              head: first,
              author: "mk",
              sourceBranch: "feature",
              targetBranch: "main",
              checks: [{ name: "test", state: "passed" }],
            },
          ],
        });
        const api = yield* serveForges(forge);
        const report = {
          installation: "inst-1",
          run: "r-inv",
          id: "deep-dive",
          revision: 3,
          step: "investigate",
        };
        yield* rig.queueOutputs([
          {
            summary: "Found two issues",
            report,
            findings: [
              { what: "Retry leak", evidence: "queue retains dead fibers" },
              { what: "Cache race", evidence: "stale key across flush" },
            ],
          },
          { writes: [], output: null, owed: true },
          {
            verdict: "findings",
            summary: "Two review findings",
            findings: [
              {
                id: "F1",
                severity: "major",
                file: "src/auth.ts",
                line: 42,
                title: "Missing guard",
                detail: "Token expiry is unchecked",
              },
              {
                id: "F2",
                severity: "minor",
                file: "src/net.ts",
                line: 18,
                title: "Unclosed socket",
                detail: "Timeout drops socket",
              },
            ],
            dropped: [],
            fixed: [],
          },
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
        const env = readEnv(baseEnv);
        const client = yield* connect(rig.stateDir);
        yield* client.declare({ frontDoor: "board" });

        const inv = (yield* client.start({
          project: rig.projectDir,
          id: "investigate",
          request: "inv-1",
          input: { goal: "Inspect retries" },
        })).runId;
        yield* until(
          () => client.run({ runId: inv }),
          (view) => view?.status.status === "complete",
        );

        const invF1 = `${inv}-F1`;
        const invF2 = `${inv}-F2`;
        const invOffers = yield* client.offers({ runId: inv });
        expect(
          Option.getOrUndefined(
            Arr.findFirst(invOffers, (one) => one.id === "investigate-further"),
          ),
        ).toMatchObject({ id: "investigate-further", selects: "one", unavailable: null });
        expect(
          Option.getOrUndefined(Arr.findFirst(invOffers, (one) => one.id === "plan-this")),
        ).toMatchObject({ id: "plan-this", selects: "one", unavailable: null });

        const cliInv = yield* collie(
          world,
          ["run", "action", inv, "investigate-further", "--input", `findings=["${invF1}"]`],
          baseEnv,
        );
        expect(cliInv.envelope.ok).toBe(true);
        const { run: invChild } = yield* decodeRunId(cliInv.envelope.data);
        const invChildGoal = String((yield* client.run({ runId: invChild }))?.input.goal ?? "");
        expect(invChildGoal).toContain(invF1);
        expect(invChildGoal).toContain("Retry leak");
        expect(invChildGoal).toContain("queue retains dead fibers");
        expect(invChildGoal).toContain("inst-1/r-inv/deep-dive@3");
        expect(invChildGoal).not.toContain(invF2);
        expect(invChildGoal).not.toContain("Cache race");

        expect(yield* client.runFindings({ runId: inv })).toMatchObject([
          {
            id: invF1,
            status: "taken",
            disposition: { offer: "investigate-further", run: invChild },
          },
          { id: invF2, status: "open" },
        ]);

        const rev = (yield* client.start({
          project: rig.projectDir,
          id: "review",
          request: "rev-1",
          input: { target: TARGET },
        })).runId;
        const menu = yield* until(
          () => client.run({ runId: rev }),
          (view) => (view?.waiting.length ?? 0) > 0,
        );
        yield* client.answer({
          runId: rev,
          decision: menu!.waiting[0]!.name,
          value: "Don't post",
          request: "rev-done",
        });
        yield* until(
          () => client.run({ runId: rev }),
          (view) => view?.status.status === "complete",
        );

        const chatPlan = yield* toolNamed("collie_do")!.call(env, {
          actions: [
            {
              kind: "take_offer",
              run: rev,
              offer: "plan-this",
              inputs: { findings: '["F1"]' },
            },
          ],
        });
        expect(chatPlan).toContain("take_offer: applied");
        const revFindings = yield* client.runFindings({ runId: rev });
        expect(revFindings).toMatchObject([
          { id: "F1", status: "taken", disposition: { offer: "plan-this" } },
          { id: "F2", status: "open" },
        ]);
        const planChild = revFindings[0]!.disposition!.run!;
        const planGoal = String((yield* client.run({ runId: planChild }))?.input.goal ?? "");
        expect(planGoal).toContain("F1");
        expect(planGoal).toContain("Missing guard");
        expect(planGoal).toContain("src/auth.ts:42");
        expect(planGoal).toContain("Token expiry is unchecked");
        expect(planGoal).toContain(`${runDir(rig.stateDir, rev)}/review.md`);
        expect(planGoal).not.toContain("Unclosed socket");
        expect(planGoal).not.toContain("Timeout drops socket");
      }).pipe(Effect.scoped, Effect.orDie),
    ),
  60_000,
);

test(
  "single-finding offers refuse 0 or 2 IDs, goal overrides and settled IDs, replay cleanly, and release the hold on the last finding",
  () =>
    runEffect(
      Effect.gen(function* () {
        resetExecutors();
        const rig = yield* Rig.scoped();
        yield* rig.startCore();
        yield* installFakeSkills(rig.root);
        yield* setupRepo(rig);
        yield* rig.queueOutputs([
          {
            summary: "Legacy investigation with no report ref",
            findings: [
              { what: "Alpha bug", evidence: "alpha trace" },
              { what: "Beta bug", evidence: "beta trace" },
            ],
          },
          { writes: [], output: null, owed: true },
          { writes: [], output: null, owed: true },
        ]);
        const hostCommand = yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Array(Schema.String)),
        )([process.execPath, `${root}src/main.ts`]);
        const baseEnv = {
          ...rig.env(),
          COLLIE_ROOT: root,
          COLLIE_STATE_DIR: rig.stateDir,
          COLLIE_USER_DIR: rig.userDir,
          COLLIE_CWD: rig.projectDir,
          COLLIE_HOST: hostCommand,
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

        const inv = (yield* client.start({
          project: rig.projectDir,
          id: "investigate",
          request: "inv-legacy",
          input: { goal: "Check traces" },
        })).runId;
        yield* until(
          () => client.run({ runId: inv }),
          (view) => view?.status.status === "complete",
        );

        const f1 = `${inv}-F1`;
        const f2 = `${inv}-F2`;
        const waiting = yield* until(
          () => cardFor(client, inv),
          (card) => card?.state === "done",
        );
        expect(sectionOf(waiting!)).toBe("waiting");

        for (const [at, bad] of [
          {},
          { findings: [] },
          { findings: [f1, f2] },
          { findings: [f1], goal: "override" },
          { findings: ["unknown"] },
        ].entries()) {
          expect(
            yield* client
              .invoke({
                runId: inv,
                offer: "investigate-further",
                input: bad,
                request: `bad-${at}`,
              })
              .pipe(Effect.flip),
          ).toMatchObject({ _tag: "HostRefused" });
        }
        expect(yield* client.runFindings({ runId: inv })).toMatchObject([
          { id: f1, status: "open" },
          { id: f2, status: "open" },
        ]);

        const firstReq = {
          runId: inv,
          offer: "investigate-further",
          input: { findings: [f1] },
          request: "take-one-1",
        };
        const child1 = yield* client.invoke(firstReq);
        expect(yield* client.invoke(firstReq)).toMatchObject({ runId: child1.runId, fresh: false });
        const goal1 = String((yield* client.run({ runId: child1.runId }))?.input.goal ?? "");
        expect(goal1).toContain(inv);
        expect(goal1).toContain(f1);
        expect(goal1).toContain("Alpha bug");
        expect(goal1).not.toContain("Beta bug");

        expect(
          yield* client
            .invoke({
              runId: inv,
              offer: "plan-this",
              input: { findings: [f1] },
              request: "stale-f1",
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostRefused" });

        const child2 = yield* client.invoke({
          runId: inv,
          offer: "plan-this",
          input: { findings: [f2] },
          request: "take-one-2",
        });
        expect(child2.fresh).toBe(true);

        yield* until(
          () => cardFor(client, inv),
          (card) => card?.landed === true,
        );
      }).pipe(Effect.scoped, Effect.orDie),
    ),
  60_000,
);
