import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Str from "effect/String";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Config, Effect, Fiber, FileSystem, Schema, Stream } from "effect";
import { http, passthrough } from "msw";
import { setupServer } from "msw/node";
import { BoardMessage } from "../src/board-model";
import type { BoardSnapshot, ProjectSuggestion } from "../src/board-model";
import { readAudit } from "../src/audit";
import { writeConfigValue } from "../src/config";
import { readEnv } from "../src/env";
import { frontDoor, socketOf } from "../src/host";
import { registerAgent } from "../src/registry";
import { Store } from "../src/store";
import { deriveSuggestions } from "../src/suggestions";
import { newQueuedTask, writeTask } from "../src/task";
import { toolNamed } from "../src/tools";
import { exec } from "./support/command";
import { runEffect as runLive, memoryRecords } from "./support/effect";
import type { ForgeModel } from "./support/forge";
import { until } from "./support/host";
import { answerLinear, standIn } from "./support/linear-standin";
import { Rig } from "./support/recorder";
import { watching } from "./support/watching";
import { isVersionProbe, issued } from "./support/records";
import { collie, collieAtTerminal, proves } from "./support/world";
import type { World } from "./support/world";

const LINEAR = "https://linear.standin/graphql";
let linear = standIn();
let held: ((operation: string) => Promise<void>) | undefined;
const answer = (request: Request) =>
  answerLinear(linear)(request).then((response) => {
    const operation = linear.seen.at(-1)?.operation ?? "";
    return held === undefined ? response : held(operation).then(() => response);
  });
const network = setupServer(
  http.post(LINEAR, ({ request }) => answer(request)),
  http.all(/^http:\/\/(127\.0\.0\.1|localhost)[:/]/, () => passthrough()),
);
network.listen({ onUnhandledRequest: "error" });
afterAll(() => network.close());

const NO_FORGE: ForgeModel = { installed: true, loggedIn: [], login: "mk", mrs: [] };
let rig: Rig;
beforeEach(() =>
  runLive(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      linear = standIn();
      held = undefined;
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
      );
    }),
  ),
);
afterEach(() => runLive(rig.close()));

type Host = ReturnType<typeof watching>;
type Door = Effect.Success<Host["door"]>;
type Hosted =
  Parameters<Host["session"]>[1] extends Effect.Effect<unknown, unknown, infer R> ? R : never;
const hosting = <A, E>(work: (host: Host, root: string) => Effect.Effect<A, E, Hosted>) => {
  const host = watching(rig);
  const root = `${rig.root}/work`;
  return host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      yield* writeConfigValue(rig.userDir, "projects.root", root);
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.writeFileString(`${host.dir()}/installation`, "test-install")),
      );
      return yield* host.session(forge, work(host, root));
    }),
  );
};
const boardMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(BoardMessage));
// WARNING: the in-process door hands on each publication as encoded once, whatever its type says.
const unwired = (sent: BoardMessage | { readonly wire: string }) =>
  "wire" in sent ? boardMessage(sent.wire).pipe(Effect.orDie) : Effect.succeed(sent);
const snapshotOf = (door: Door) =>
  door.boardFresh().pipe(
    Effect.orDie,
    Effect.flatMap(unwired),
    Effect.filterOrElse(
      (first): first is BoardSnapshot => first._tag === "Snapshot",
      () => Effect.die(new Error("the host sent no board")),
    ),
  );
const suggestionsOf = (door: Door) =>
  Effect.map(snapshotOf(door), (board) => board.suggestions ?? []);
const viewOf = (door: Door, id: string) =>
  until(
    () =>
      Effect.map(snapshotOf(door), (board) =>
        Option.getOrNull(Arr.findFirst(board.projects ?? [], (one) => one.id === id)),
      ),
    (view) => view?.origin !== undefined,
  );
const suggestedNow = (door: Door, keys: ReadonlyArray<string>) =>
  until(
    () => suggestionsOf(door),
    (suggestions) =>
      Arr.join(
        Arr.map(suggestions, (one) => one.key),
        " ",
      ) === Arr.join(keys, " "),
  );
const projectOfTask = (door: Door, id: string, wanted: string | null) =>
  until(
    () =>
      Effect.map(snapshotOf(door), (board) =>
        Option.getOrNull(
          Arr.findFirst(
            Arr.flatMap(board.tasks, (one) => (one.id === id ? [one.projectId?.id ?? null] : [])),
            () => true,
          ),
        ),
      ),
    (project) => project === wanted,
  );
const acted = (door: Door, action: Schema.Json, request: string) =>
  door.act({ actions: [action], request }).pipe(
    Effect.map(([one]) => one),
    Effect.orDie,
  );
const declared = (host: Host, declaration: Parameters<Door["declare"]>[0]) =>
  Effect.tap(host.door, (door) => door.declare(declaration).pipe(Effect.orDie));
const checkout = Effect.fn("test.checkout")(function* (
  dir: string,
  origin: string | null,
  meta?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);
  yield* fs.makeDirectory(meta ?? dir, { recursive: true }).pipe(Effect.orDie);
  yield* exec(["git", "init", "-q", ...(meta === undefined ? [] : ["--separate-git-dir", meta])], {
    cwd: dir,
  });
  if (origin !== null) {
    yield* exec(["git", "remote", "add", "origin", origin], { cwd: dir });
  }
  return dir;
});
const unsorted = Effect.fn("test.unsorted")(function* (cwd: string) {
  const task = yield* newQueuedTask({ instruction: `work in ${cwd}`, cwd });
  return (yield* writeTask(task)).id;
});
const placed = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
let runs = 0;
const ranAt = Effect.fn("test.ranAt")(function* (task: string, cwd: string) {
  const store = yield* Store;
  runs += 1;
  const run = `run-${runs}`;
  yield* store
    .admit({
      request: run,
      run,
      workflow: "hello",
      project: cwd,
      input: {},
      provenance: {},
      options: {},
      generation: "hello-1",
      execution: run,
      task,
      parent: null,
    })
    .pipe(Effect.orDie);
  yield* store.place(run, {
    checkout: yield* placed({ cwd, branch: null, workspace: null, worktree: null }).pipe(
      Effect.orDie,
    ),
    task,
  });
});

test("an unsorted Task working under the Projects root suggests its repository's Project, and one outside it, one a Project names or one with two repositories does not", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      const content = yield* checkout(
        `${root}/spilnu/content`,
        "git@github.com:Spilnu/Content.git",
      );
      const named = yield* checkout(`${root}/cego/collie`, "https://github.com/cego/collie.git");
      const alpha = yield* checkout(`${root}/cego/alpha`, "https://github.com/cego/alpha.git");
      const beta = yield* checkout(`${root}/cego/beta`, "https://github.com/cego/beta.git");
      const outside = yield* checkout(
        `${rig.root}/elsewhere/herdr`,
        "https://github.com/cego/herdr.git",
      );
      const door = yield* host.door;
      expect(
        (yield* acted(
          door,
          { kind: "project_create", name: "Collie", repository: named },
          "collie",
        ))?.state,
      ).toBe("applied");
      const task = yield* unsorted(content);
      yield* unsorted(named);
      yield* unsorted(outside);
      const both = yield* unsorted(alpha);
      yield* ranAt(both, beta);
      expect(yield* suggestedNow(door, ["repo:github.com/spilnu/content"])).toEqual([
        {
          key: "repo:github.com/spilnu/content",
          name: "Content",
          repository: "github.com/spilnu/content",
          forge: "github",
          tasks: [task],
        },
      ]);
    }),
  ));

test("a checkout whose Git metadata is kept outside the Projects root counts by its working tree under it", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      const kept = yield* checkout(
        `${root}/cego/kept`,
        "https://github.com/cego/kept.git",
        `${rig.root}/meta/kept.git`,
      );
      const task = yield* unsorted(kept);
      expect(
        Arr.map(yield* suggestedNow(yield* host.door, ["repo:github.com/cego/kept"]), (one) => [
          one.key,
          one.tasks,
        ]),
      ).toEqual([["repo:github.com/cego/kept", [task]]]);
    }),
  ));

const linkedFrom = Effect.fn("test.linkedFrom")(function* (primary: string, name: string) {
  yield* exec(
    [
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "x",
    ],
    { cwd: primary },
  );
  const linked = `${rig.root}/elsewhere/${name}`;
  yield* exec(["git", "worktree", "add", "-q", linked], { cwd: primary });
  return linked;
});
const keysAndTasks = (suggestions: ReadonlyArray<ProjectSuggestion>) =>
  Arr.map(suggestions, (one) => [one.key, one.tasks]);

test("a linked worktree whose primary checkout keeps its Git metadata elsewhere is not suggested", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      const primary = yield* checkout(
        `${root}/cego/linked`,
        "https://github.com/cego/linked.git",
        `${rig.root}/meta/linked.git`,
      );
      yield* unsorted(yield* linkedFrom(primary, "linked"));
      expect(yield* (yield* host.door).projectSuggestions().pipe(Effect.orDie)).toEqual([]);
    }),
  ));

test("a linked worktree counts by its primary checkout wherever that lies under the Projects root: hidden, deep or inside another checkout", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      yield* checkout(`${root}/cego/outer`, "https://github.com/cego/outer.git");
      const linkedTask = (dir: string, origin: string, name: string) =>
        Effect.flatMap(checkout(dir, origin), (primary) =>
          Effect.flatMap(linkedFrom(primary, name), unsorted),
        );
      const hidden = yield* linkedTask(
        `${root}/.hidden/cego/hidden`,
        "https://github.com/cego/hidden.git",
        "hidden",
      );
      const deep = yield* linkedTask(
        `${root}/a/b/c/d/e/f/g/h/deep`,
        "https://github.com/cego/deep.git",
        "deep",
      );
      const nested = yield* linkedTask(
        `${root}/cego/outer/nested`,
        "https://github.com/cego/nested.git",
        "nested",
      );
      const expected = [
        ["repo:github.com/cego/deep", [deep]],
        ["repo:github.com/cego/hidden", [hidden]],
        ["repo:github.com/cego/nested", [nested]],
      ];
      expect(
        keysAndTasks(
          yield* suggestedNow(
            yield* host.door,
            Arr.map(expected, ([key]) => String(key)),
          ),
        ),
      ).toEqual(expected);
    }),
  ));

test("a .git file under the Projects root without a gitdir: line does not make an outside primary checkout count", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      const primary = yield* checkout(
        `${rig.root}/outside/plain`,
        "https://github.com/cego/plain.git",
      );
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${root}/cego/plain`, { recursive: true }).pipe(Effect.orDie);
      yield* fs.writeFileString(`${root}/cego/plain/.git`, `${primary}/.git\n`).pipe(Effect.orDie);
      yield* unsorted(yield* linkedFrom(primary, "plain"));
      expect(yield* (yield* host.door).projectSuggestions().pipe(Effect.orDie)).toEqual([]);
    }),
  ));

test("a symlink under the Projects root to a primary checkout outside it does not make that checkout count", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      const primary = yield* checkout(
        `${rig.root}/outside/linked`,
        "https://github.com/cego/symlinked.git",
      );
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${root}/cego`, { recursive: true }).pipe(Effect.orDie);
      yield* fs.symlink(primary, `${root}/cego/symlinked`).pipe(Effect.orDie);
      yield* unsorted(yield* linkedFrom(primary, "symlinked"));
      expect(yield* (yield* host.door).projectSuggestions().pipe(Effect.orDie)).toEqual([]);
    }),
  ));

test("moving the Projects root over a linked worktree's primary checkout suggests it on the next read, with no new Run", () =>
  hosting((host) =>
    Effect.gen(function* () {
      const primary = yield* checkout(
        `${rig.root}/other/cego/moved`,
        "https://github.com/cego/moved.git",
      );
      const task = yield* unsorted(yield* linkedFrom(primary, "moved"));
      const door = yield* host.door;
      expect(yield* door.projectSuggestions().pipe(Effect.orDie)).toEqual([]);
      yield* writeConfigValue(rig.userDir, "projects.root", `${rig.root}/other`);
      const read = yield* until(
        () => door.projectSuggestions().pipe(Effect.orDie),
        (suggestions) => suggestions.length > 0,
      );
      expect(keysAndTasks(read)).toEqual([["repo:github.com/cego/moved", [task]]]);
    }),
  ));

test("a board subscriber is sent the suggestion a Run's checkout under the Projects root makes, without asking again", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      const content = yield* checkout(
        `${root}/spilnu/content`,
        "https://github.com/spilnu/content",
      );
      const door = yield* host.door;
      expect(yield* door.capabilities()).toMatchObject({ projectSuggestions: true });
      const task = yield* unsorted(rig.projectDir);
      const heard: Array<BoardMessage> = [];
      yield* door.board().pipe(
        Stream.mapEffect(unwired),
        Stream.runForEach((message) => Effect.sync(() => void heard.push(message))),
        Effect.forkScoped,
      );
      yield* until(
        () => Effect.sync(() => heard.length),
        (count) => count > 0,
      );
      yield* ranAt(task, content);
      const pushed = yield* until(
        () =>
          Effect.sync(() =>
            Arr.findFirst(
              heard,
              (message) => message._tag === "Projects" && (message.suggestions ?? []).length > 0,
            ),
          ),
        Option.isSome,
      );
      expect(Option.getOrThrow(pushed)).toMatchObject({
        _tag: "Projects",
        suggestions: [{ key: "repo:github.com/spilnu/content", name: "Content", tasks: [task] }],
      });
    }),
  ));

test("a checkout given its origin after the host first read it is suggested once a Run is recorded there", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      const fresh = yield* checkout(`${root}/cego/fresh`, null);
      const door = yield* host.door;
      const task = yield* unsorted(fresh);
      expect(yield* suggestionsOf(door)).toEqual([]);
      yield* exec(["git", "remote", "add", "origin", "https://github.com/cego/fresh.git"], {
        cwd: fresh,
      });
      yield* ranAt(task, fresh);
      yield* suggestedNow(door, ["repo:github.com/cego/fresh"]);
    }),
  ));

test("a Project created from a suggestion takes its name and repository, moves its Tasks in and records where it came from, and the key is then refused", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      const content = yield* checkout(
        `${root}/spilnu/content`,
        "https://github.com/spilnu/content",
      );
      const door = yield* host.door;
      const desktop = yield* declared(host, { frontDoor: "desktop", from: { client: "mk-pc" } });
      const task = yield* unsorted(content);
      const key = "repo:github.com/spilnu/content";
      const made = yield* acted(desktop, { kind: "project_create", suggestion: key }, "create-1");
      expect(made).toMatchObject({
        state: "applied",
        note: expect.stringContaining("moving 1 Task in"),
      });
      expect(yield* viewOf(door, made?.project ?? "")).toMatchObject({
        name: "Content",
        repository: "github.com/spilnu/content",
        forge: "github",
        tasks: 1,
        origin: { suggestion: key, by: "desktop", auto: false, moved: [task] },
      });
      yield* projectOfTask(door, task, made?.project ?? null);
      yield* suggestedNow(door, []);
      const again = yield* acted(desktop, { kind: "project_create", suggestion: key }, "create-2");
      expect(again).toMatchObject({
        state: "failed",
        note: expect.stringContaining("not suggested now"),
      });
      const audit = yield* readAudit(host.dir()).pipe(Effect.provide(memoryRecords));
      expect(
        Arr.map(
          Arr.filter(audit, (line) => line.operation === "project_create"),
          (line) => line.actor.origin,
        ),
      ).toContain("desktop");
    }),
  ));

test("under ask me an agent's create from a suggestion and its dismissal are refused and leave it served, while chat in the human's words dismisses one and creates another as itself", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      const alpha = yield* checkout(`${root}/cego/alpha`, "https://github.com/cego/alpha.git");
      const beta = yield* checkout(`${root}/cego/beta`, "https://github.com/cego/beta.git");
      yield* registerAgent(
        { session: null, workspaceId: null, cwd: rig.projectDir },
        {
          role: "implementer",
          agent: "build-1",
          paneId: "p-1",
          workspaceId: null,
          runId: "run-1",
          workflow: "implement",
          at: "2026-11-04T09:00:00.000Z",
        },
      );
      const door = yield* host.door;
      const agent = yield* declared(host, { frontDoor: "agent", from: { agent: "build-1" } });
      const script = yield* declared(host, { frontDoor: "cli" });
      const chat = yield* declared(host, {
        frontDoor: "chat",
        conversation: "flock@mk-pc",
        said: "make those Projects",
      });
      yield* unsorted(alpha);
      const task = yield* unsorted(beta);
      const [alphaKey, betaKey] = ["repo:github.com/cego/alpha", "repo:github.com/cego/beta"];
      yield* suggestedNow(door, [alphaKey, betaKey]);
      const refused = [
        yield* acted(script, { kind: "project_create", suggestion: betaKey }, "script-create"),
        yield* acted(
          script,
          { kind: "project_suggestion_dismiss", key: alphaKey },
          "script-dismiss",
        ),
      ];
      for (const one of refused) {
        expect(one).toMatchObject({ state: "failed", note: expect.stringContaining('"ask me"') });
      }
      expect(
        yield* acted(agent, { kind: "project_create", suggestion: betaKey }, "agent-refused-0"),
      ).toMatchObject({
        state: "skipped",
        note: expect.stringContaining("a Run agent cannot carry out project_create"),
      });
      expect(
        yield* acted(
          agent,
          { kind: "project_suggestion_dismiss", key: alphaKey },
          "agent-refused-1",
        ),
      ).toMatchObject({
        state: "skipped",
        note: expect.stringContaining("a Run agent cannot carry out project_suggestion_dismiss"),
      });
      yield* suggestedNow(door, [alphaKey, betaKey]);

      const dismissed = yield* acted(
        chat,
        { kind: "project_suggestion_dismiss", key: alphaKey },
        "chat-dismiss",
      );
      expect(dismissed?.state).toBe("applied");
      yield* suggestedNow(door, [betaKey]);
      const made = yield* acted(
        chat,
        { kind: "project_create", suggestion: betaKey },
        "chat-create",
      );
      expect(made?.state).toBe("applied");
      expect(yield* viewOf(door, made?.project ?? "")).toMatchObject({
        name: "Beta",
        repository: "github.com/cego/beta",
        tasks: 1,
        origin: { suggestion: betaKey, by: "chat", auto: false, moved: [task] },
      });
      yield* suggestedNow(door, []);

      const audit = yield* readAudit(host.dir()).pipe(Effect.provide(memoryRecords));
      const by = (operation: string) =>
        Arr.map(
          Arr.filter(audit, (line) => line.operation === operation),
          (line) => line.actor.origin,
        );
      expect(by("project_suggestion_dismiss")).toEqual(["chat"]);
      expect(by("project_create")).toEqual(["chat"]);
    }),
  ));

const asked = Effect.fn("test.asked")(function* <A, E, R>(read: Effect.Effect<A, E, R>) {
  const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
  yield* read.pipe(
    Effect.provideService(Statement.CurrentTransformer, (statement) =>
      Effect.sync(() => {
        if (!isVersionProbe(statement)) {
          statements.push(statement.compile());
        }
        return statement;
      }),
    ),
  );
  const sql = yield* SqlClient.SqlClient;
  return yield* Effect.forEach(statements, ([query, params]) =>
    sql
      .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params)
      .pipe(Effect.map(Arr.map((row) => row.detail))),
  );
});

test("deriving suggestions issues the same few indexed statements however many unsorted Tasks there are", () =>
  hosting((_host, root) =>
    Effect.gen(function* () {
      const env = rig.pluginEnv();
      const tasksIn = (names: ReadonlyArray<string>) =>
        Effect.forEach(names, (name) =>
          Effect.gen(function* () {
            const dir = yield* checkout(
              `${root}/cego/${name}`,
              `https://github.com/cego/${name}.git`,
            );
            yield* ranAt(yield* unsorted(dir), dir);
          }),
        );
      yield* tasksIn(["alpha", "beta"]);
      yield* deriveSuggestions(env);
      const few = yield* issued(deriveSuggestions(env));
      yield* tasksIn(["gamma", "delta", "epsilon"]);
      const many = yield* issued(deriveSuggestions(env));
      expect([few.value.length, few.statements, many.value.length, many.statements]).toEqual([
        2, 3, 5, 3,
      ]);
      const unindexed = Arr.flatMap(yield* asked(deriveSuggestions(env)), (plan) =>
        Arr.filter(
          plan,
          (detail) =>
            Str.startsWith("SCAN ")(detail) &&
            !Str.includes(" INDEX ")(detail) &&
            !Str.startsWith("SCAN collie_projects")(detail),
        ),
      );
      expect(unindexed).toEqual([]);
    }),
  ));

const CREATE_SUGGESTED = "projects.create_suggested";
const createThem = () => writeConfigValue(rig.userDir, CREATE_SUGGESTED, true);
const projectsNow = (door: Door) => Effect.map(snapshotOf(door), (board) => board.projects ?? []);
const madeBy = (door: Door, count: number) =>
  until(
    () =>
      Effect.map(projectsNow(door), (projects) =>
        Arr.filter(projects, (one) => one.origin !== undefined),
      ),
    (made) => made.length === count,
  );
const onBoard = (door: Door, id: string) =>
  until(
    () => Effect.map(snapshotOf(door), (board) => Arr.some(board.tasks, (one) => one.id === id)),
    Boolean,
  );

test("under ask me a new suggestion is served and Collie creates no Project, however often it is derived", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      const alpha = yield* checkout(`${root}/cego/alpha`, "https://github.com/cego/alpha.git");
      const door = yield* host.door;
      const task = yield* unsorted(rig.projectDir);
      yield* ranAt(task, alpha);
      yield* suggestedNow(door, ["repo:github.com/cego/alpha"]);
      const later = yield* unsorted(rig.projectDir);
      yield* ranAt(later, rig.projectDir);
      yield* onBoard(door, later);
      yield* ranAt(task, alpha);
      yield* suggestedNow(door, ["repo:github.com/cego/alpha"]);
      expect(yield* projectsNow(door)).toEqual([]);
      yield* projectOfTask(door, task, null);
    }),
  ));

test("under create them a Run's checkout in a new repository makes Collie create that suggestion's Project with its Tasks, and deriving again creates nothing more", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      yield* createThem();
      const alpha = yield* checkout(`${root}/cego/alpha`, "https://github.com/cego/alpha.git");
      const door = yield* host.door;
      const task = yield* unsorted(rig.projectDir);
      yield* ranAt(task, alpha);
      const [made] = yield* madeBy(door, 1);
      expect(made).toMatchObject({
        name: "Alpha",
        repository: "github.com/cego/alpha",
        origin: {
          suggestion: "repo:github.com/cego/alpha",
          by: "collie",
          auto: true,
          moved: [task],
        },
      });
      yield* projectOfTask(door, task, made?.id ?? null);
      const audit = yield* readAudit(host.dir()).pipe(Effect.provide(memoryRecords));
      expect(
        Arr.map(
          Arr.filter(audit, (line) => line.operation === "project_create"),
          (line) => line.actor.origin,
        ),
      ).toEqual(["collie"]);

      const other = yield* unsorted(rig.projectDir);
      yield* ranAt(other, alpha);
      yield* onBoard(door, other);
      yield* ranAt(task, alpha);
      yield* suggestedNow(door, []);
      expect((yield* projectsNow(door)).length).toBe(1);
      yield* projectOfTask(door, other, null);
    }),
  ));

test("after Undo, or once its Project names another repository, a key is suggested again and Collie leaves it, while an agent may create it under create them", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      yield* createThem();
      const alpha = yield* checkout(`${root}/cego/alpha`, "https://github.com/cego/alpha.git");
      const beta = yield* checkout(`${root}/cego/beta`, "https://github.com/cego/beta.git");
      yield* registerAgent(
        { session: null, workspaceId: null, cwd: rig.projectDir },
        {
          role: "implementer",
          agent: "build-1",
          paneId: "p-1",
          workspaceId: null,
          runId: "run-1",
          workflow: "implement",
          at: "2026-11-04T09:00:00.000Z",
        },
      );
      const door = yield* host.door;
      const desktop = yield* declared(host, { frontDoor: "desktop", from: { client: "mk-pc" } });
      const agent = yield* declared(host, { frontDoor: "agent", from: { agent: "build-1" } });
      const script = yield* declared(host, { frontDoor: "cli" });
      const [alphaKey, betaKey] = ["repo:github.com/cego/alpha", "repo:github.com/cego/beta"];

      const first = yield* unsorted(rig.projectDir);
      yield* ranAt(first, alpha);
      const [alphaMade] = yield* madeBy(door, 1);
      const undone = [
        yield* acted(desktop, { kind: "project_archive", project: alphaMade?.id ?? "" }, "undo-1"),
        yield* acted(desktop, { kind: "task_file", filings: [{ task: first }] }, "undo-2"),
      ];
      expect(Arr.map(undone, (one) => one?.state)).toEqual(["applied", "applied"]);
      yield* projectOfTask(door, first, null);
      yield* suggestedNow(door, [alphaKey]);

      const second = yield* unsorted(rig.projectDir);
      yield* ranAt(second, beta);
      const betaMade = Arr.findFirst(
        yield* madeBy(door, 2),
        (one) => one.origin?.suggestion === betaKey,
      ).pipe(Option.getOrThrow);
      const moved = yield* acted(
        desktop,
        {
          kind: "project_set_repository",
          project: betaMade.id,
          repository: "github.com/cego/gamma",
        },
        "move-repo",
      );
      expect(moved?.state).toBe("applied");
      const third = yield* unsorted(rig.projectDir);
      yield* ranAt(third, beta);
      yield* suggestedNow(door, [alphaKey, betaKey]);
      yield* ranAt(first, alpha);
      yield* suggestedNow(door, [alphaKey, betaKey]);
      expect((yield* projectsNow(door)).length).toBe(2);

      expect(
        yield* acted(
          agent,
          { kind: "project_create", suggestion: alphaKey },
          "agent-create-blocked",
        ),
      ).toMatchObject({
        state: "skipped",
        note: expect.stringContaining("a Run agent cannot carry out project_create"),
      });
      const taken = yield* acted(
        script,
        { kind: "project_create", suggestion: alphaKey },
        "script-create",
      );
      expect(taken?.state).toBe("applied");
      expect(yield* viewOf(door, taken?.project ?? "")).toMatchObject({
        repository: "github.com/cego/alpha",
        origin: { suggestion: alphaKey, by: "cli", auto: false, moved: [first] },
      });
      yield* suggestedNow(door, [betaKey]);
      const dismissed = yield* acted(
        script,
        { kind: "project_suggestion_dismiss", key: betaKey },
        "script-dismiss",
      );
      expect(dismissed?.state).toBe("applied");
      yield* suggestedNow(door, []);
    }),
  ));

test("turning create them on while two suggestions wait creates both", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      const alpha = yield* checkout(`${root}/cego/alpha`, "https://github.com/cego/alpha.git");
      const beta = yield* checkout(`${root}/cego/beta`, "https://github.com/cego/beta.git");
      const door = yield* host.door;
      const desktop = yield* declared(host, { frontDoor: "desktop", from: { client: "mk-pc" } });
      yield* unsorted(alpha);
      yield* unsorted(beta);
      yield* suggestedNow(door, ["repo:github.com/cego/alpha", "repo:github.com/cego/beta"]);
      expect(Arr.map((yield* desktop.settings()).settings, (one) => one.key)).not.toContain(
        CREATE_SUGGESTED,
      );
      yield* desktop.setSettings({
        request: "create-them",
        settings: [{ key: CREATE_SUGGESTED, value: true, at: "2099-12-10T10:00:00.000Z" }],
      });
      const made = yield* madeBy(door, 2);
      expect(
        Arr.sort(
          Arr.map(made, (one) => `${one.name} ${one.origin?.by} ${one.origin?.auto}`),
          Order.String,
        ),
      ).toEqual(["Alpha collie true", "Beta collie true"]);
      yield* suggestedNow(door, []);
    }),
  ));

const linearKeyed = Effect.fn("test.linearKeyed")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* Config.String("HOME");
  yield* fs.makeDirectory(`${home}/.config/linear`, { recursive: true }).pipe(Effect.orDie);
  yield* fs
    .writeFileString(
      `${home}/.config/linear/env`,
      `LINEAR_API_KEY=${linear.key}\nLINEAR_API_URL=${LINEAR}\n`,
    )
    .pipe(Effect.orDie);
});
const takenIn = (door: Door, action: Schema.Json, request: string) =>
  acted(door, action, request).pipe(
    Effect.filterOrElse(
      (made) => made?.task !== undefined,
      (made) => Effect.die(new Error(`not taken in: ${made?.note}`)),
    ),
    Effect.map((made) => made?.task ?? ""),
  );

test("under create them a create that fails is not tried again on later board builds, and turning the setting on again retries it", () =>
  hosting((host) =>
    Effect.gen(function* () {
      yield* linearKeyed();
      const desktop = yield* declared(host, { frontDoor: "desktop", from: { client: "mk-pc" } });
      yield* takenIn(desktop, { kind: "linear_intake", issue: "PAY-60" }, "pay-60");
      const opsKey = `linear:${linear.projects[1]?.id}`;
      yield* suggestedNow(desktop, [opsKey]);
      const key = linear.key;
      linear.key = "expired";
      const links = () => Arr.filter(linear.seen, (one) => one.operation === "LinkProject").length;
      yield* desktop.setSettings({
        request: "create-them",
        settings: [{ key: CREATE_SUGGESTED, value: true, at: "2099-12-10T10:00:00.000Z" }],
      });
      yield* until(
        () => Effect.succeed(links()),
        (count) => count === 1,
      );
      for (const _ of [1, 2]) {
        const later = yield* unsorted(rig.projectDir);
        yield* ranAt(later, rig.projectDir);
        yield* onBoard(desktop, later);
      }
      yield* suggestedNow(desktop, [opsKey]);
      const refused = links();
      linear.key = key;
      yield* desktop.setSettings({
        request: "create-them-again",
        settings: [{ key: CREATE_SUGGESTED, value: true, at: "2099-12-10T11:00:00.000Z" }],
      });
      const [made] = yield* madeBy(desktop, 1);
      expect(made?.origin?.suggestion).toBe(opsKey);
      expect(refused).toBe(1);
    }),
  ));

test("an issue taken in keeps its Linear project: Tasks outside any repository suggest it, a repository whose issues share one carries it, and a Task moved while the Project is made is skipped", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      yield* linearKeyed();
      const payments = yield* checkout(
        `${root}/cego/payments`,
        "https://github.com/cego/payments.git",
      );
      const door = yield* host.door;
      const desktop = yield* declared(host, { frontDoor: "desktop", from: { client: "mk-pc" } });
      const inRepository = yield* takenIn(door, { kind: "linear_intake", issue: "PAY-1" }, "pay-1");
      yield* ranAt(inRepository, payments);
      const first = yield* takenIn(door, { kind: "linear_intake", issue: "PAY-60" }, "pay-60");
      const second = yield* takenIn(
        door,
        { kind: "linear_intake", issue: "PAY-60", distinct: true },
        "pay-60-again",
      );
      const [v2, ops] = Arr.map(linear.projects, ({ id, name, url }) => ({ id, name, url }));
      const opsKey = `linear:${ops?.id}`;
      expect(yield* suggestedNow(door, [opsKey, "repo:github.com/cego/payments"])).toEqual([
        {
          key: opsKey,
          name: "Payments ops",
          linear: ops,
          tasks: Arr.sort([first, second], Order.String),
        },
        {
          key: "repo:github.com/cego/payments",
          name: "Payments v2",
          repository: "github.com/cego/payments",
          forge: "github",
          linear: v2,
          tasks: [inRepository],
        },
      ]);

      const elsewhere = yield* acted(
        desktop,
        { kind: "project_create", name: "Elsewhere" },
        "elsewhere",
      );
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      const installation = (yield* snapshotOf(door)).installation;
      held = (operation) => {
        if (operation !== "LinkProject") {
          return Promise.resolve();
        }
        held = undefined;
        return run(
          acted(
            door,
            {
              kind: "task_file",
              filings: [{ task: second, project: { installation, id: elsewhere?.project ?? "" } }],
            },
            "moved-meanwhile",
          ).pipe(Effect.asVoid),
        );
      };
      const made = yield* acted(
        desktop,
        { kind: "project_create", suggestion: opsKey },
        "from-ops",
      );
      expect(made).toMatchObject({
        state: "applied",
        note: expect.stringContaining(`skipped ${second}`),
      });
      expect(yield* viewOf(door, made?.project ?? "")).toMatchObject({
        name: "Payments ops",
        linear: { name: "Payments ops", url: ops?.url },
        tasks: 1,
        origin: { suggestion: opsKey, by: "desktop", auto: false, moved: [first] },
      });
      yield* projectOfTask(door, second, elsewhere?.project ?? null);
    }),
  ));

test("a suggestion created with linear null names its repository and no Linear project, and its Tasks still move in", () =>
  hosting((host, root) =>
    Effect.gen(function* () {
      yield* linearKeyed();
      const payments = yield* checkout(
        `${root}/cego/payments`,
        "https://github.com/cego/payments.git",
      );
      const door = yield* host.door;
      const desktop = yield* declared(host, { frontDoor: "desktop", from: { client: "mk-pc" } });
      const task = yield* takenIn(door, { kind: "linear_intake", issue: "PAY-1" }, "pay-1");
      yield* ranAt(task, payments);
      const key = "repo:github.com/cego/payments";
      yield* suggestedNow(door, [key]);
      const links = () => Arr.filter(linear.seen, (one) => one.operation === "LinkProject").length;
      const before = links();
      const made = yield* acted(
        desktop,
        { kind: "project_create", suggestion: key, linear: null },
        "no-linear",
      );
      expect(made?.state).toBe("applied");
      const view = yield* viewOf(door, made?.project ?? "");
      expect(view).toMatchObject({
        name: "Payments v2",
        repository: "github.com/cego/payments",
        origin: { suggestion: key, moved: [task] },
      });
      expect(view?.linear).toBeUndefined();
      expect(links()).toBe(before);
    }),
  ));

test("two accepts of one suggestion at once make one Project, and the later is refused", () =>
  hosting((host) =>
    Effect.gen(function* () {
      yield* linearKeyed();
      const desktop = yield* declared(host, { frontDoor: "desktop", from: { client: "mk-pc" } });
      yield* takenIn(desktop, { kind: "linear_intake", issue: "PAY-60" }, "pay-60");
      const key = `linear:${linear.projects[1]?.id}`;
      const gate = Promise.withResolvers<void>();
      let links = 0;
      held = (operation) => {
        if (operation !== "LinkProject") {
          return Promise.resolve();
        }
        links += 1;
        if (links === 1) {
          return gate.promise;
        }
        gate.resolve();
        return Promise.resolve();
      };
      const accept = (request: string) =>
        Effect.forkChild(acted(desktop, { kind: "project_create", suggestion: key }, request));
      const first = yield* accept("accept-1");
      yield* until(
        () => Effect.sync(() => links),
        (count) => count > 0,
      );
      const second = yield* accept("accept-2");
      yield* Effect.promise(() => gate.promise).pipe(
        Effect.timeoutOrElse({ duration: "8 seconds", orElse: () => Effect.void }),
      );
      gate.resolve();
      const answers = [yield* Fiber.join(first), yield* Fiber.join(second)];
      expect(Arr.map(answers, (one) => one?.state)).toEqual(["applied", "failed"]);
      expect(answers[1]?.note).toContain("not suggested now");
      const made = Arr.filter(
        (yield* snapshotOf(desktop)).projects ?? [],
        (one) => one.name === "Payments ops",
      );
      expect(made.length).toBe(1);
    }),
  ));

type HostDoor = Effect.Success<ReturnType<typeof frontDoor>>;
const hostOf = (world: World) =>
  Effect.andThen(collie(world, ["board"]), frontDoor(socketOf(world.state)));
const hostSnapshot = (door: HostDoor) =>
  door.boardFresh().pipe(
    Effect.filterOrElse(
      (first): first is BoardSnapshot => first._tag === "Snapshot",
      () => Effect.die(new Error("the host sent no board")),
    ),
  );
const Started = Schema.Struct({ runId: Schema.String });
const runIn = Effect.fn("test.runIn")(function* (world: World, door: HostDoor, at: string) {
  const started = yield* collie(world, ["run", "start", "hello", "--input", "name=mk"], {
    COLLIE_CWD: at,
  });
  const { runId } = yield* Schema.decodeUnknownEffect(Started)(started.envelope.data).pipe(
    Effect.orDie,
  );
  return yield* until(
    () =>
      Effect.map(hostSnapshot(door), (board) =>
        Option.map(
          Arr.findFirst(board.tasks, (one) => one.runs.includes(runId)),
          (one) => one.id,
        ),
      ),
    Option.isSome,
  ).pipe(Effect.map(Option.getOrThrow));
});

test("the CLI and chat's board read list the suggestions, a terminal dismisses one and creates a Project from another, and a script's create is refused under ask me", () =>
  proves(
    "collie-suggested-cli-",
    (world) =>
      Effect.gen(function* () {
        const root = `${world.home}/work`;
        yield* writeConfigValue(world.config, "projects.root", root);
        const alpha = yield* checkout(`${root}/cego/alpha`, "https://github.com/cego/alpha.git");
        const beta = yield* checkout(`${root}/cego/beta`, "https://github.com/cego/beta.git");
        const door = yield* hostOf(world);
        yield* runIn(world, door, alpha);
        const task = yield* runIn(world, door, beta);
        const [alphaKey, betaKey] = ["repo:github.com/cego/alpha", "repo:github.com/cego/beta"];
        const listed = yield* collie(world, ["project", "suggestions"]);
        expect(listed.envelope).toMatchObject({
          ok: true,
          data: {
            suggestions: [
              { key: alphaKey, name: "Alpha" },
              { key: betaKey, name: "Beta", tasks: [task] },
            ],
          },
        });
        const env = readEnv({
          COLLIE_STATE_DIR: world.state,
          COLLIE_USER_DIR: world.config,
          HOME: world.home,
          COLLIE_CWD: world.project,
        });
        const herd = yield* toolNamed("collie_herd")!.call(env, {});
        expect(herd).toContain(
          `- ${betaKey}: "Beta", repository github.com/cego/beta, Tasks ${task}`,
        );
        const scripted = yield* collie(world, ["project", "create", "--suggestion", betaKey]);
        expect(scripted.envelope).toMatchObject({
          ok: false,
          error: { message: expect.stringContaining('"ask me"') },
        });
        const dismissed = yield* collieAtTerminal(world, [
          "project",
          "dismiss-suggestion",
          alphaKey,
        ]);
        expect(dismissed).toMatchObject({ exit: 0, output: expect.stringContaining(alphaKey) });
        const made = yield* collieAtTerminal(world, ["project", "create", "--suggestion", betaKey]);
        expect(made).toMatchObject({ exit: 0, output: expect.stringContaining('"Beta"') });
        const after = yield* collie(world, ["project", "suggestions"]);
        expect(after.envelope).toMatchObject({ ok: true, data: { suggestions: [] } });
        const projects = yield* hostSnapshot(door);
        expect(Arr.map(projects.projects ?? [], (one) => [one.name, one.origin?.by])).toEqual([
          ["Beta", "cli-tty"],
        ]);
      }),
    ["hello.workflow.ts"],
  ));
