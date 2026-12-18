import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import { Clock, Effect, FileSystem, Result, Schema, Stream, flow } from "effect";
import { BoardSnapshot, mrId, sectionOf } from "../src/board-model";
import { ConnectionRows } from "../src/connection-rows";
import { Registry, evidenceDir, runDir } from "../src/engine";
import type { HostServices } from "../src/engine";
import { MergeRequests } from "../src/merge-requests";
import { readProject, writeProject } from "../src/project";
import { Wired } from "../src/publication";
import { factsOfView } from "../src/runs";
import { autoReleaseOver } from "../src/side-jobs";
import { Store } from "../src/store";
import { nowIso } from "../src/time";
import { appendVerification } from "../src/verify";
import { checked } from "./board.test-utils";
import { installFakeSkills } from "./support/defs";
import { fastForward, runEffect } from "./support/effect";
import { FORGE_HOST, PROJECT } from "./support/forge";
import { Rig } from "./support/recorder";
import { SHARED, commit, git, repo } from "./support/target-branch.fixture";
import { ROOT, until, watching } from "./support/watching";

const OWED = { writes: [], output: null, owed: true };
const CLEAN = {
  verdict: "clean",
  summary: "The change matches the plan.",
  findings: [],
  dropped: [],
  fixed: [],
  scope_met: true,
};
const json = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Json)), Result.getOrThrow);

const planAt = (at: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${at}/issues`, { recursive: true });
    yield* fs.writeFileString(`${at}/SPEC.md`, "# Build a widget\n");
    yield* fs.writeFileString(
      `${at}/issues/01-first.md`,
      "# Build the widget\n\n**Domain:** frontend\n\n**Checks:** unit\n",
    );
    return at;
  });

const prompt = (dir: string, run: string, step: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = `${dir}/agents/${run}/${step}.prompt.md`;
    return yield* until(
      () => fs.readFileString(file).pipe(Effect.orElseSucceed(() => "")),
      (text) => text !== "",
    );
  });

const report = (dir: string, run: string, step: string, output: Schema.Json) =>
  Effect.gen(function* () {
    yield* (yield* FileSystem.FileSystem).writeFileString(
      `${dir}/agents/${run}/${step}.json`,
      json(output),
    );
  });

const publishFrom = (text: string) => {
  const command =
    /^collie run publish (\S+)(?: --onto (\S+))? --title "<title>" --file <file> --request-id <request>$/m.exec(
      text,
    );
  expect(command).not.toBeNull();
  return { runId: command![1]!, onto: command![2] };
};

const wired = Schema.decodeUnknownEffect(Wired);
const snapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(BoardSnapshot));

const runImplement = (opts: {
  readonly release: "automatic" | "manual";
  readonly then?: "" | "finish" | "release";
  readonly shared?: boolean;
  readonly autoRelease?: boolean;
}) =>
  fastForward(
    Effect.scoped(
      Effect.gen(function* () {
        const rig = yield* Rig.scoped();
        const host = watching(rig, undefined, {}, false, "20 millis");
        yield* rig.startCore();
        yield* installFakeSkills(rig.root);
        yield* repo(rig, false, false);
        const forge = yield* host.gitlab({
          installed: true,
          loggedIn: [FORGE_HOST.gitlab, "gitlab.cego.dk"],
          login: "tester",
          defaultBranch: "master",
          mrs: [],
        });
        yield* rig.queueOutputs([OWED, CLEAN, OWED]);
        return yield* host.session(
          forge,
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const registry = yield* Registry;
            yield* registry.load(`${ROOT}workflows/implement.workflow.ts`);
            if (opts.autoRelease) {
              yield* fs.makeDirectory(`${rig.projectDir}/.collie/workflows`, { recursive: true });
              yield* fs.copyFile(
                `${ROOT}test/fixtures/workflows/release.workflow.ts`,
                `${rig.projectDir}/.collie/workflows/release.workflow.ts`,
              );
              yield* registry.load(`${rig.projectDir}/.collie/workflows/release.workflow.ts`);
            } else {
              yield* registry.load(`${ROOT}workflows/release.workflow.ts`);
            }
            yield* registry.load(`${ROOT}workflows/stage.workflow.ts`);
            const door = yield* host.door;
            yield* door.declare({ frontDoor: "desktop" });
            const dir = host.dir();
            const [createdProject] = yield* door.act({
              actions: [{ kind: "project_create", name: "Collie", repository: PROJECT.gitlab }],
              request: "proj-1",
            });
            const project = createdProject?.project ?? "";
            if (opts.shared) {
              const saved = yield* readProject(project);
              expect(saved).not.toBeNull();
              yield* writeProject({
                ...saved!,
                shared_branches: [
                  {
                    name: "Feature X",
                    branch: SHARED,
                    created_at: "2026-12-11T00:00:00.000Z",
                    by: "tester",
                  },
                ],
              });
            }
            if (opts.release === "automatic") {
              const [setAuto] = yield* door.act({
                actions: [{ kind: "manager_set", project, release: "automatic" }],
                request: "set-auto",
              });
              expect(setAuto?.state).toBe("applied");
            }
            const [createdTask] = yield* door.act({
              actions: [{ kind: "create_task", instruction: "Build widget", project }],
              request: "task-1",
            });
            const task = createdTask?.task ?? "";
            const plan = yield* planAt(`${rig.root}/widget`);
            const input = {
              plan,
              ...(opts.then !== undefined && { then: opts.then }),
              ...(opts.shared && { onto: SHARED }),
            };
            const { runId } = yield* door.start({
              project: rig.projectDir,
              id: "implement",
              request: "start-impl",
              task,
              input,
            });

            yield* prompt(dir, runId, "01-first.md");
            const view = (yield* registry.view(runId))!;
            yield* fs.writeFileString(`${view.cwd}/widget.txt`, "widget\n");
            yield* git(view.cwd, "add", "widget.txt");
            yield* commit(view.cwd, "Build widget");
            const head = yield* git(view.cwd, "rev-parse", "HEAD");
            yield* door.publish({
              runId,
              pushOnly: true,
              file: "",
              title: "",
              request: "push-build",
            });
            yield* report(dir, runId, "01-first.md", {
              changed: "Built widget",
              fixed_on_the_way: [],
              assumed: [],
              head,
            });
            const delivery = yield* prompt(dir, runId, "mr");
            const file = `${runDir(dir, runId)}/description.txt`;
            yield* fs.writeFileString(file, "Build widget.");
            const opened = yield* door.publish({
              ...publishFrom(delivery),
              file,
              title: "Build widget",
              request: "publish-delivery",
            });
            const model = yield* forge.model();
            const mr = Option.getOrUndefined(
              Arr.findFirst(model.mrs, (one) => one.sourceBranch === view.branch),
            );
            yield* forge.set({
              ...model,
              mrs: Arr.map(model.mrs, (one) =>
                one === mr
                  ? {
                      ...one,
                      head,
                      ...(opts.shared && { targetBranch: SHARED }),
                      mergeable: "yes",
                      checks: [{ name: "test", state: "passed" }],
                      checksUrl: `https://${PROJECT.gitlab}/-/pipelines/3100`,
                    }
                  : one,
              ),
            });
            yield* report(dir, runId, "mr", {
              verdict: "clean",
              findings: [],
              mr_url: opened.url,
              pushed: true,
            });
            if (opts.then === "release") {
              const settled = yield* until(
                () =>
                  Effect.all({
                    child: registry.view(`${runId}.release`),
                    view: registry.view(runId),
                  }),
                ({ child, view: current }) =>
                  child !== null || Arr.some(current?.waiting ?? [], (q) => q.name === "next"),
                120,
              );
              const afterModel = yield* forge.model();
              const mrAfter = Option.getOrUndefined(
                Arr.findFirst(afterModel.mrs, (one) => one.sourceBranch === view.branch),
              );
              return {
                url: opened.url,
                waiting: settled.view?.waiting ?? [],
                childStarted: settled.child !== null,
                childInput: settled.child?.input ?? null,
                mrState: mrAfter?.state ?? null,
                result: null,
                offers: {},
                section: null,
                autoReleased: null,
              };
            }
            const settled = yield* until(
              () =>
                Effect.all({
                  status: registry.status(runId),
                  view: registry.view(runId),
                }),
              ({ status, view: current }) =>
                status.status === "complete" ||
                Arr.some(current?.waiting ?? [], (q) => q.name === "next"),
              120,
            );
            const result =
              settled.status.status === "complete" ? yield* registry.result(runId) : null;
            let section: string | null = null;
            let offers: Record<string, boolean | string> = {};
            if (settled.status.status === "complete") {
              yield* appendVerification(evidenceDir(dir, runId), {
                ...checked("unit", head),
                run: runId,
              });
              const read = yield* nowIso;
              yield* (yield* MergeRequests).merge(
                new Map([
                  [
                    mrId(opened.url)!,
                    {
                      state: "open",
                      head,
                      read,
                      asked: read,
                      target: opts.shared ? SHARED : "master",
                      checks: { state: "passed" },
                      mergeable: { state: "mergeable", said: "approved" },
                    },
                  ],
                ]),
              );
              const at = yield* Clock.currentTimeMillis;
              const okGitlab = { state: "ok", account: "tester", detail: "signed in" } as const;
              const connections = yield* ConnectionRows;
              yield* connections.put({ id: "gitlab", cwd: rig.projectDir }, okGitlab, at);
              yield* connections.put({ id: "gitlab", cwd: view.cwd }, okGitlab, at);
              const readOffers = () =>
                Effect.map(door.offers({ runId }), (list) =>
                  Rec.fromEntries(
                    Arr.map(list, (one) => [
                      one.id,
                      one.unavailable === null ? true : one.unavailable,
                    ]),
                  ),
                );
              offers = yield* until(readOffers, (seen) => seen.merge === true, 120);
              const readBoard = () =>
                door.board().pipe(
                  Stream.runHead,
                  Effect.flatMap((first) => wired(Option.getOrThrow(first))),
                  Effect.flatMap((message) => snapshot(message.wire)),
                );
              const board = yield* until(
                readBoard,
                (one) =>
                  Arr.some(
                    one.tasks,
                    (card) =>
                      card.runs.includes(runId) &&
                      card.mr !== null &&
                      (card.mrs?.length ?? 0) > 0 &&
                      card.mrs![0]!.ready === true &&
                      sectionOf(card) === "ready-to-ship",
                  ),
                120,
              );
              const card = Option.getOrUndefined(
                Arr.findFirst(board.tasks, (one) => one.runs.includes(runId)),
              );
              section = card === undefined ? null : sectionOf(card);
            }
            let autoReleased: {
              readonly runId: string;
              readonly waiting: ReadonlyArray<{
                readonly name: string;
                readonly answer: string | null;
                readonly by?: string | null | undefined;
                readonly shipping?: { readonly action: string } | null | undefined;
              }>;
            } | null = null;
            if (settled.status.status === "complete" && opts.autoRelease) {
              const afterModel = yield* forge.model();
              yield* forge.set({
                ...afterModel,
                mrs: Arr.map(afterModel.mrs, (one) =>
                  one.sourceBranch === view.branch
                    ? {
                        ...one,
                        sourceBranch: "feat/deploy",
                        targetBranch: "master",
                        head,
                        approvers: ["alice"],
                        mergeable: "yes",
                        checks: [{ name: "test", state: "passed" }],
                      }
                    : one,
                ),
              });
              const store = yield* Store;
              const hosted = yield* Effect.context<HostServices>();
              const owner = factsOfView(dir, settled.view!);
              const sweep = autoReleaseOver(registry, store, host.env(), hosted);
              yield* sweep([
                {
                  id: mrId(opened.url)!,
                  url: opened.url,
                  projectId: project,
                  taskId: task,
                  owner,
                  cwd: view.cwd,
                  head,
                  sourceBranch: "feat/deploy",
                  targetBranch: "master",
                },
              ]);
              const releaseRow = yield* until(
                () =>
                  Effect.map(store.inTask(task), (all) =>
                    Option.getOrUndefined(
                      Arr.findFirst(
                        all,
                        (one) => one.workflow === "release" && one.parent === null,
                      ),
                    ),
                  ),
                (found) => found !== undefined,
                120,
              );
              const releaseView = yield* until(
                () => registry.view(releaseRow!.run),
                (current) => Arr.some(current?.waiting ?? [], (q) => q.name === "production"),
                120,
              );
              autoReleased = {
                runId: releaseRow!.run,
                waiting: releaseView?.waiting ?? [],
              };
            }
            return {
              url: opened.url,
              waiting: settled.view?.waiting ?? [],
              childStarted: (yield* registry.view(`${runId}.release`)) !== null,
              childInput: null,
              mrState: null,
              result,
              offers,
              section,
              autoReleased,
            };
          }),
        );
      }),
    ),
    100,
  );

test("implement in an automatic Project with no then ends at its merge request without asking What next", () =>
  runEffect(
    Effect.gen(function* () {
      const outcome = yield* runImplement({ release: "automatic" });
      expect(outcome.result).toBe(outcome.url);
      expect(outcome.waiting).toEqual([]);
      expect(outcome.childStarted).toBe(false);
    }),
  ));

test("implement in an automatic Project with no then chains through host auto-release into Release while keeping deploy Go human-gated", () =>
  runEffect(
    Effect.gen(function* () {
      const outcome = yield* runImplement({ release: "automatic", autoRelease: true });
      expect(outcome.result).toBe(outcome.url);
      expect(outcome.waiting).toEqual([]);
      expect(outcome.childStarted).toBe(false);
      expect(outcome.autoReleased).not.toBeNull();
      expect(outcome.autoReleased?.waiting).toEqual([
        expect.objectContaining({
          name: "go-1",
          answer: "Release",
          by: "host",
          shipping: expect.objectContaining({ action: "merge" }),
        }),
        expect.objectContaining({
          name: "production",
          answer: null,
          by: null,
          shipping: expect.objectContaining({ action: "deploy" }),
        }),
      ]);
    }),
  ));

test("implement in an automatic Project with then=release still starts release without auto-merging past Go", () =>
  runEffect(
    Effect.gen(function* () {
      const outcome = yield* runImplement({ release: "automatic", then: "release" });
      expect(outcome.childStarted).toBe(true);
      expect(outcome.waiting).toEqual([]);
      expect(outcome.mrState).toBe("open");
    }),
  ));

test("implement in a manual Project with no then finishes directly without What next, keeps finished-Run Offers, and surfaces in Ready to ship", () =>
  runEffect(
    Effect.gen(function* () {
      const outcome = yield* runImplement({ release: "manual" });
      expect(outcome.result).toBe(outcome.url);
      expect(outcome.waiting).toEqual([]);
      expect(outcome.childStarted).toBe(false);
      expect(outcome.offers).toEqual({
        release: true,
        merge: true,
        stage: true,
        "follow-up": true,
      });
      expect(outcome.section).toBe("ready-to-ship");
    }),
  ));

test("implement in a manual Project targeting a shared branch with no then finishes directly without What next and exposes Merge and Keep going Offers", () =>
  runEffect(
    Effect.gen(function* () {
      const outcome = yield* runImplement({ release: "manual", shared: true });
      expect(outcome.result).toBe(outcome.url);
      expect(outcome.waiting).toEqual([]);
      expect(outcome.childStarted).toBe(false);
      expect(outcome.offers).toEqual({
        release: expect.any(String),
        merge: true,
        stage: expect.any(String),
        "follow-up": true,
      });
    }),
  ));

test("implement targeting a shared branch with then=release chains directly into release with ship=merge without asking What next", () =>
  runEffect(
    Effect.gen(function* () {
      const outcome = yield* runImplement({ release: "manual", then: "release", shared: true });
      expect(outcome.childStarted).toBe(true);
      expect(outcome.waiting).toEqual([]);
      expect(outcome.childInput).toMatchObject({
        ship: "merge",
        mr: expect.stringContaining("!1"),
      });
      expect(outcome.mrState).toBe("open");
    }),
  ));
