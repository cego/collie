import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import { Clock, Effect, FileSystem } from "effect";
import { mrId } from "../src/board-model";
import { ConnectionRows } from "../src/connection-rows";
import { Registry } from "../src/engine";
import { MergeRequests } from "../src/merge-requests";
import { readProject, writeProject } from "../src/project";
import { nowIso } from "../src/time";
import { fastForward, runEffect } from "./support/effect";
import { FORGE_HOST, PROJECT } from "./support/forge";
import { Rig } from "./support/recorder";
import { SHARED, commit, git, repo } from "./support/target-branch.fixture";
import { ROOT, until, watching } from "./support/watching";

const MERGED_IID = "713";
const MERGED_URL = `https://${PROJECT.gitlab}/-/merge_requests/${MERGED_IID}`;
const UNIT_CHECKS = '[{"name":"unit","executable":"true","argv":[],"cwd":"worktree"}]';

const runRevertMerge = (opts: {
  readonly then?: "" | "finish" | "release";
  readonly shared?: boolean;
}) =>
  fastForward(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rig = yield* Rig.scoped();
        const host = watching(rig, undefined, {}, false, "20 millis");
        yield* rig.startCore();
        yield* repo(rig, false, false);
        yield* git(rig.projectDir, "config", "user.name", "Tester");
        yield* git(rig.projectDir, "config", "user.email", "t@example.com");
        const target = opts.shared ? SHARED : "master";
        yield* git(rig.projectDir, "switch", "-q", target);
        yield* fs.makeDirectory(`${rig.projectDir}/.collie`, { recursive: true });
        yield* fs.writeFileString(`${rig.projectDir}/.collie/verify.json`, UNIT_CHECKS);
        yield* git(rig.projectDir, "add", ".collie/verify.json");
        yield* commit(rig.projectDir, "Add unit check");
        yield* git(rig.projectDir, "switch", "-qc", "feature/to-revert", target);
        yield* fs.writeFileString(`${rig.projectDir}/reverted.txt`, "reverted\n");
        yield* git(rig.projectDir, "add", "reverted.txt");
        yield* commit(rig.projectDir, "Add reverted file");
        const sourceHead = yield* git(rig.projectDir, "rev-parse", "HEAD");
        yield* git(rig.projectDir, "switch", "-q", target);
        yield* git(
          rig.projectDir,
          "-c",
          "user.name=Tester",
          "-c",
          "user.email=t@example.com",
          "merge",
          "--no-ff",
          "--no-edit",
          "feature/to-revert",
        );
        const mergeSha = yield* git(rig.projectDir, "rev-parse", "HEAD");
        yield* git(rig.projectDir, "push", "-q", "origin", target);
        yield* git(rig.projectDir, "switch", "-q", "master");

        const forge = yield* host.gitlab({
          installed: true,
          loggedIn: [FORGE_HOST.gitlab, "gitlab.cego.dk"],
          login: "tester",
          mrs: [
            {
              project: PROJECT.gitlab,
              iid: MERGED_IID,
              state: "merged",
              title: "Add reverted file",
              sourceBranch: "feature/to-revert",
              targetBranch: target,
              head: sourceHead,
              mergedSha: mergeSha,
              mergedAt: "2026-12-14T00:00:00Z",
            },
          ],
        });
        return yield* host.session(
          forge,
          Effect.gen(function* () {
            const registry = yield* Registry;
            yield* registry.load(`${ROOT}workflows/revert-merge.workflow.ts`);
            yield* registry.load(`${ROOT}workflows/release.workflow.ts`);
            yield* registry.load(`${ROOT}workflows/stage.workflow.ts`);
            const door = yield* host.door;
            yield* door.declare({ frontDoor: "desktop" });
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
            const [createdTask] = yield* door.act({
              actions: [{ kind: "create_task", instruction: "Revert widget", project }],
              request: "task-1",
            });
            const task = createdTask?.task ?? "";
            const input = {
              mr: MERGED_URL,
              ...(opts.then !== undefined && { then: opts.then }),
            };
            const { runId } = yield* door.start({
              project: rig.projectDir,
              id: "revert-merge",
              request: "start-revert",
              task,
              input,
            });
            if (opts.then === "release") {
              const settled = yield* until(
                () =>
                  Effect.all({
                    child: registry.view(`${runId}.release`),
                    view: registry.view(runId),
                    status: registry.status(runId),
                  }),
                ({ child, view, status }) =>
                  child !== null ||
                  status.status === "failed" ||
                  Arr.some(view?.waiting ?? [], (q) => q.name === "next"),
                120,
              );
              const opened = Option.getOrUndefined(
                Arr.findFirst((yield* forge.model()).mrs, (one) => one.iid !== MERGED_IID),
              );
              return {
                openedUrl:
                  opened === undefined
                    ? null
                    : `https://${opened.project}/-/merge_requests/${opened.iid}`,
                mrState: opened?.state ?? null,
                waiting: settled.view?.waiting ?? [],
                childStarted: settled.child !== null,
                childInput: settled.child?.input ?? null,
                result: null,
                offers: {},
              };
            }
            const settled = yield* until(
              () =>
                Effect.all({
                  status: registry.status(runId),
                  view: registry.view(runId),
                }),
              ({ status, view }) =>
                status.status === "complete" ||
                status.status === "failed" ||
                Arr.some(view?.waiting ?? [], (q) => q.name === "next"),
              120,
            );
            const opened = Option.getOrUndefined(
              Arr.findFirst((yield* forge.model()).mrs, (one) => one.iid !== MERGED_IID),
            );
            const openedUrl =
              opened === undefined
                ? null
                : `https://${opened.project}/-/merge_requests/${opened.iid}`;
            const result =
              settled.status.status === "complete" ? yield* registry.result(runId) : null;
            let offers: Record<string, boolean | string> = {};
            if (settled.status.status === "complete" && openedUrl !== null) {
              const read = yield* nowIso;
              yield* (yield* MergeRequests).merge(
                new Map([
                  [
                    mrId(openedUrl)!,
                    {
                      state: "open",
                      head: opened?.head ?? "HEAD",
                      read,
                      asked: read,
                      target,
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
              if (settled.view?.cwd !== undefined) {
                yield* connections.put({ id: "gitlab", cwd: settled.view.cwd }, okGitlab, at);
              }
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
            }
            return {
              openedUrl,
              mrState: opened?.state ?? null,
              waiting: settled.view?.waiting ?? [],
              childStarted: (yield* registry.view(`${runId}.release`)) !== null,
              childInput: null,
              result,
              offers,
            };
          }),
        );
      }),
    ),
    100,
  );

test("revert-merge with no then under manual policy finishes directly without What next and exposes finished-Run Offers", () =>
  runEffect(
    Effect.gen(function* () {
      const outcome = yield* runRevertMerge({});
      expect(outcome.openedUrl).not.toBeNull();
      expect(outcome.result).toBe(outcome.openedUrl);
      expect(outcome.waiting).toEqual([]);
      expect(outcome.childStarted).toBe(false);
      expect(outcome.offers).toEqual({
        release: true,
        merge: true,
        stage: true,
        "follow-up": true,
      });
    }),
  ));

test("revert-merge on a shared branch with no then finishes directly without What next and exposes Merge and Keep going Offers", () =>
  runEffect(
    Effect.gen(function* () {
      const outcome = yield* runRevertMerge({ shared: true });
      expect(outcome.openedUrl).not.toBeNull();
      expect(outcome.result).toBe(outcome.openedUrl);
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

test("revert-merge with then=release chains directly into release without asking What next or bypassing Go", () =>
  runEffect(
    Effect.gen(function* () {
      const outcome = yield* runRevertMerge({ then: "release" });
      expect(outcome.childStarted).toBe(true);
      expect(outcome.waiting).toEqual([]);
      expect(outcome.mrState).toBe("open");
    }),
  ));

test("revert-merge on a shared branch with then=release chains directly into release with ship=merge without asking What next", () =>
  runEffect(
    Effect.gen(function* () {
      const outcome = yield* runRevertMerge({ then: "release", shared: true });
      expect(outcome.childStarted).toBe(true);
      expect(outcome.waiting).toEqual([]);
      expect(outcome.childInput).toMatchObject({ ship: "merge" });
      expect(outcome.mrState).toBe("open");
    }),
  ));
