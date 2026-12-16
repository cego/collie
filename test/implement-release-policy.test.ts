import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { Effect, FileSystem, Result, Schema, flow } from "effect";
import { Registry, runDir } from "../src/engine";
import { installFakeSkills } from "./support/defs";
import { fastForward, runEffect } from "./support/effect";
import { FORGE_HOST, PROJECT } from "./support/forge";
import { Rig } from "./support/recorder";
import { commit, git, repo } from "./support/target-branch.fixture";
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

const report = (text: string, output: Schema.Json) =>
  Effect.gen(function* () {
    const path = /^OUTPUT_PATH: (.+)$/m.exec(text)?.[1];
    expect(path).toBeDefined();
    yield* (yield* FileSystem.FileSystem).writeFileString(path!, json(output));
  });

const publishFrom = (text: string) => {
  const command =
    /^collie run publish (\S+)(?: --onto (\S+))? --title "<title>" --file <file> --request-id <request>$/m.exec(
      text,
    );
  expect(command).not.toBeNull();
  return { runId: command![1]!, onto: command![2] };
};

const runImplement = (opts: {
  readonly release: "automatic" | "manual";
  readonly then?: "" | "finish" | "release";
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
          mrs: [],
        });
        yield* rig.queueOutputs([OWED, CLEAN, OWED]);
        return yield* host.session(
          forge,
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const registry = yield* Registry;
            yield* registry.load(`${ROOT}workflows/implement.workflow.ts`);
            yield* registry.load(`${ROOT}workflows/release.workflow.ts`);
            const door = yield* host.door;
            yield* door.declare({ frontDoor: "desktop" });
            const dir = host.dir();
            const [createdProject] = yield* door.act({
              actions: [{ kind: "project_create", name: "Collie" }],
              request: "proj-1",
            });
            const project = createdProject?.project ?? "";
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
            };
            const { runId } = yield* door.start({
              project: rig.projectDir,
              id: "implement",
              request: "start-impl",
              task,
              input,
            });

            const build = yield* prompt(dir, runId, "01-first.md");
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
            yield* report(build, {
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
                      mergeable: "yes",
                      checks: [{ name: "test", state: "passed" }],
                      checksUrl: `https://${PROJECT.gitlab}/-/pipelines/3100`,
                    }
                  : one,
              ),
            });
            yield* report(delivery, {
              verdict: "clean",
              findings: [],
              mr_url: opened.url,
              pushed: true,
            });
            if (opts.then === "release") {
              const child = yield* until(
                () => registry.view(`${runId}.release`),
                (one) => one !== null,
                120,
              );
              return {
                url: opened.url,
                waiting: (yield* registry.view(runId))?.waiting ?? [],
                childStarted: child !== null,
                result: null,
              };
            }
            if (opts.release === "manual" && (opts.then ?? "") === "") {
              const after = yield* until(
                () => registry.view(runId),
                (one) => Arr.some(one?.waiting ?? [], (q) => q.name === "next"),
                120,
              );
              return {
                url: opened.url,
                waiting: after?.waiting ?? [],
                childStarted: false,
                result: null,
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
                Arr.some(view?.waiting ?? [], (q) => q.name === "next"),
              120,
            );
            const result =
              settled.status.status === "complete" ? yield* registry.result(runId) : null;
            return {
              url: opened.url,
              waiting: settled.view?.waiting ?? [],
              childStarted: (yield* registry.view(`${runId}.release`)) !== null,
              result,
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

test("implement in an automatic Project with then=release still starts release", () =>
  runEffect(
    Effect.gen(function* () {
      const outcome = yield* runImplement({ release: "automatic", then: "release" });
      expect(outcome.childStarted).toBe(true);
    }),
  ));

test("implement in a manual Project with no then still asks What next", () =>
  runEffect(
    Effect.gen(function* () {
      const outcome = yield* runImplement({ release: "manual" });
      expect(Arr.some(outcome.waiting, (q) => q.name === "next")).toBe(true);
    }),
  ));
