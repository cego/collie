import * as Arr from "effect/Array";
import { epochMs } from "../src/time";
import { stringifyJson } from "../src/json";
import { Registry, STOP } from "../src/engine";
import { Rig } from "./support/recorder";
import { ROOT, watching, until } from "./support/watching";
import { repo, git, SHARED, PREVIOUS_MR } from "./support/target-branch.fixture";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schedule } from "effect";
import { land } from "../src/landing";
import { readForge, settleMerges } from "../src/merges";
import { writeProject } from "../src/project";
import { writeConfigValue } from "../src/config";
import { connectionSync } from "../src/side-jobs";
import { runEffect, fastForward } from "./support/effect";
import { fakeForge, PROJECT, FORGE_HOST } from "./support/forge";
import { madeRun } from "./support/records";
import { task, taskMr } from "./support/task";
import { GITLAB, MR, mr65, seeded } from "./merges.test-utils";

for (const hand of [true, false]) {
  test(`a ${hand ? "hand" : "Collie"} merge moves only its own stack once across host restart`, () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir } = yield* seeded();
        const at = "2026-09-20T12:00:00Z";
        yield* writeProject({
          id: "shop",
          name: "Shop",
          repository: GITLAB,
          created_at: at,
          shared_branches: [{ name: "Payment", branch: "shared", created_at: at, by: "mk" }],
        });
        const mrs = [
          mr65({
            sourceBranch: "base",
            targetBranch: "main",
            head: "abc",
            mergedSha: "def",
            mergedAt: at,
            state: hand ? "merged" : "open",
          }),
          mr65({ iid: "66", targetBranch: "base" }),
          mr65({ iid: "67", targetBranch: "elsewhere" }),
          mr65({ iid: "68", targetBranch: "base", project: "gitlab.cego.dk/mk/other" }),
          mr65({ iid: "69", sourceBranch: "shared", targetBranch: "main", state: "merged" }),
          mr65({ iid: "70", targetBranch: "shared" }),
          mr65({
            iid: "71",
            sourceBranch: "fork",
            fork: true,
            targetBranch: "main",
            state: "merged",
          }),
          mr65({ iid: "72", targetBranch: "fork" }),
          ...(hand
            ? []
            : [
                mr65({
                  iid: "73",
                  sourceBranch: "base",
                  fork: true,
                  targetBranch: "other",
                  state: "merged",
                }),
              ]),
        ];
        const fake = fakeForge("gitlab", {
          installed: true,
          loggedIn: ["gitlab.cego.dk"],
          login: "mk",
          mrs,
        });
        const runs = yield* Effect.forEach(mrs, (one) =>
          madeRun(stateDir, {
            id: `r${one.iid}`,
            task: `t${one.iid}`,
            state: "succeeded",
            mr: `https://${one.project}/-/merge_requests/${one.iid}`,
          }),
        );
        const views = Arr.flatMap(runs, (one) =>
          hand && one.id === "r66"
            ? []
            : [
                task({
                  id: one.task!,
                  mr: one.mr,
                  run: one.id,
                  runs: [one.id],
                  ...(hand &&
                    one.id === "r70" && {
                      target: { branch: "shared", shared: "Payment" },
                      mrs: [
                        taskMr("mk/collie", 70, { run: "r70" }),
                        taskMr("mk/collie", 66, { run: "r66" }),
                      ],
                    }),
                }),
              ],
        );
        if (!hand) {
          expect(
            (yield* land({
              runDir: runs[0]!.dir,
              mr: MR,
              head: "abc",
              cwd: stateDir,
              run: fake.run,
            }).pipe(Effect.provide(fake.layer)))._tag,
          ).toBe("Merged");
        }
        for (const now of [epochMs(at), epochMs(at) + 600_000]) {
          yield* settleMerges({
            stateDir,
            cwd: stateDir,
            run: fake.run,
            views,
            runs,
            record: () => Effect.die("already recorded"),
            stop: () => Effect.die("idle"),
            now,
            checked: new Map(),
            states: new Map(),
            panels: new Map(),
            making: new Set(),
          }).pipe(Effect.provide(fake.layer));
          expect(fake.model().retargets).toEqual([{ key: `${GITLAB}!66`, onto: "main" }]);
          expect((yield* readForge(stateDir)).get(`${GITLAB}!66`)?.target).toBe("main");
        }
        const log = yield* fs.readFileString(`${runs[1]!.dir}/log.txt`);
        expect(log).toContain("from base to main");
        expect(log).toContain("!65 merged");
      }),
    ));
}

test("a repair yields to a live Release until its fixer is confirmed stopped", () =>
  runEffect(
    fastForward(
      Effect.gen(function* () {
        const rig = yield* Rig.scoped();
        const host = watching(rig, undefined, {}, false, "20 millis");
        const core = yield* rig.startCore();
        yield* repo(rig);
        yield* git(rig.projectDir, "worktree", "add", "-q", `${rig.root}/reviewed`, SHARED);
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${rig.root}/workflows`);
        const release = `${rig.root}/workflows/ship.workflow.ts`;
        yield* fs.writeFileString(
          release,
          `import shipped from "${ROOT}workflows/release.workflow.ts";
export default { ...shipped, connections: {} };
`,
        );
        yield* writeConfigValue(rig.userDir, "gitlab_host", FORGE_HOST.gitlab);
        const head = yield* git(rig.projectDir, "rev-parse", SHARED);
        const forge = yield* host.gitlab({
          installed: true,
          loggedIn: [FORGE_HOST.gitlab],
          login: "tester",
          mrs: [
            {
              project: PROJECT.gitlab,
              iid: "10",
              state: "open",
              head,
              sourceBranch: SHARED,
              targetBranch: "master",
              mergeable: "conflict",
              checks: [{ name: "build", state: "passed" }],
              approvers: ["alice"],
              required: 1,
            },
          ],
        });
        const fixing = `${rig.root}/fixing`;
        yield* rig.queueOutputs([
          { verdict: "clean", is_package: true, kind_evidence: "publish on tag" },
          { writes: [{ path: fixing, text: head }], output: null, status: "working" },
        ]);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const registry = yield* Registry;
            const owner = yield* host.started(
              release,
              "ship",
              { mr: PREVIOUS_MR, ship: "merge" },
              "task-1",
            );
            const working = yield* until(
              () => registry.view(owner.runId),
              (one) => !!one?.mr || one?.status.status === "failed",
              120,
            );
            expect(working?.mr, stringifyJson(working)).toBe(PREVIOUS_MR);
            const repair = (request: string) =>
              host.started(
                `${ROOT}workflows/repair.workflow.ts`,
                request,
                { mr: `mr:${PROJECT.gitlab}!10` },
                "task-1",
              );
            const refused = Effect.fnUntraced(function* (request: string) {
              const other = yield* repair(request);
              const result = yield* until(
                () => registry.view(other.runId),
                (one) => !!one?.mr || one?.status.status === "failed",
                120,
              );
              expect(result?.status, request).toMatchObject({
                status: "failed",
                reason: expect.stringContaining(owner.runId),
              });
            });
            yield* refused("independent");
            yield* until(() => fs.exists(fixing), Boolean, 240);
            const stop = registry.control({ runId: owner.runId, control: STOP, set: true });
            core.refuse("terminal.kill", "unavailable", "fixer still running");
            expect((yield* stop).left).toContainEqual(expect.stringContaining("would not close"));
            yield* refused("after-failed-stop");
            core.restore("terminal.kill");
            expect((yield* stop).left).toEqual([]);
            const replacement = yield* repair("after-quiet-stop");
            const claimed = yield* until(
              () => registry.view(replacement.runId),
              (one) => !!one?.mr || one?.status.status === "failed",
              120,
            );
            expect(claimed?.mr, stringifyJson(claimed)).toBe(PREVIOUS_MR);
          }),
        );
      }),
      250,
    ),
  ));

test("the host repairs an idle manual Task once, proves its new head and hands it back for Release", () =>
  runEffect(
    fastForward(
      Effect.gen(function* () {
        const rig = yield* Rig.scoped();
        const host = watching(rig, undefined, {}, false, "20 millis");
        yield* rig.startCore();
        yield* repo(rig);
        yield* writeConfigValue(rig.userDir, "gitlab_host", FORGE_HOST.gitlab);
        const cwd = rig.projectDir;
        const reviewed = `${rig.root}/reviewed`;
        yield* git(cwd, "worktree", "add", "-q", reviewed, SHARED);
        yield* git(cwd, "config", "user.name", "Tester");
        yield* git(cwd, "config", "user.email", "t@example.com");
        const head = yield* git(reviewed, "rev-parse", "HEAD");
        const pull = {
          project: PROJECT.gitlab,
          iid: "10",
          state: "open",
          head,
          sourceBranch: SHARED,
          targetBranch: "master",
          mergeable: "conflict",
          checks: [{ name: "build", state: "passed" }],
        } as const;
        const forge = yield* host.gitlab({
          installed: true,
          loggedIn: [FORGE_HOST.gitlab],
          login: "tester",
          mrs: [pull],
        });
        const repaired = forge.holding({
          ...(yield* forge.model()),
          mrs: [{ ...pull, head: "REPAIRED_HEAD", mergeable: "yes" }],
        });
        yield* rig.queueOutputs([
          {
            writes: [repaired],
            sh: `cd '${reviewed}' && git merge --no-edit origin/master && git push -q origin HEAD && sed -i "s/REPAIRED_HEAD/$(git rev-parse HEAD)/" '${repaired.path}'`,
            output: { verdict: "clean", fixed: [{ title: "merged master" }] },
          },
        ]);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const registry = yield* Registry;
            yield* registry.load(`${ROOT}workflows/repair.workflow.ts`);
            yield* registry.load(`${ROOT}workflows/release.workflow.ts`);
            const { runId } = yield* host.started(
              `${ROOT}test/fixtures/workflows/owns-mr.workflow.ts`,
              "own",
              { mr: PREVIOUS_MR },
              "task-1",
            );
            const completed = yield* until(
              () => registry.status(runId),
              (one) => one.status !== "pending",
              120,
            );
            expect(completed).toMatchObject({ status: "complete" });
            const { board, nudge } = yield* host.mergeWatchedWith({ every: "1 hour" });
            yield* nudge(PREVIOUS_MR);
            const schedule = Schedule.spaced("1 second");
            const taskRuns = registry.scoped({ _tag: "task", task: "task-1" });
            const started = yield* taskRuns.pipe(
              Effect.repeat({ until: (all) => all.length > 1, schedule, times: 80 }),
            );
            expect(started, stringifyJson((yield* board).views)).toHaveLength(2);
            const repair = started[0]!.runId === runId ? started[1]! : started[0]!;
            expect(repair.task).toBe("task-1");
            yield* nudge(PREVIOUS_MR);
            const finished = yield* registry.view(repair.runId).pipe(
              Effect.repeat({
                until: (one) => one?.status.status !== "pending",
                schedule,
                times: 240,
              }),
            );
            expect(finished?.status, stringifyJson(finished)).toMatchObject({ status: "complete" });
            yield* nudge(PREVIOUS_MR);
            yield* Effect.forkScoped(connectionSync(host.env()));
            const fresh = yield* board.pipe(
              Effect.repeat({ until: (one) => one.views[0]?.ready === true, schedule, times: 40 }),
            );
            expect(yield* taskRuns).toHaveLength(2);
            expect(fresh.views[0]?.ready, stringifyJson(fresh.views)).toBe(true);
            expect((yield* forge.model()).mrs[0]?.head).not.toBe(head);
            const offers = yield* registry.offers(repair.runId).pipe(
              Effect.repeat({
                until: (all) =>
                  Arr.some(all, (one) => one.ships === "release" && one.unavailable === null),
                schedule,
                times: 30,
              }),
            );
            expect(offers).toContainEqual(
              expect.objectContaining({ ships: "release", unavailable: null }),
            );
            expect((yield* forge.model()).merges ?? []).toEqual([]);
            expect((yield* forge.model()).tags ?? []).toEqual([]);
          }),
        );
      }),
      250,
    ),
  ));
