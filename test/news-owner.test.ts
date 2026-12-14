import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { append as appendNews, newsPath } from "../src/news";
import { Store } from "../src/store";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { watching } from "./support/watching";

const HERD = "some-herd";
const INSTALLATION = "test-install";

const newsOfTwoProjects = (host: ReturnType<typeof watching>, cwd: string) =>
  Effect.gen(function* () {
    const door = yield* host.door;
    const store = yield* Store;
    const act = (request: string, action: Parameters<typeof door.act>[0]["actions"][number]) =>
      door.act({ actions: [action], request }).pipe(Effect.map((done) => done[0]));
    const payments =
      (yield* act("p-1", { kind: "project_create", name: "Payments" }))?.project ?? "";
    const ledger = (yield* act("p-2", { kind: "project_create", name: "Ledger" }))?.project ?? "";
    const filed =
      (yield* act("t-1", { kind: "create_task", instruction: "Refunds", project: payments }))
        ?.task ?? "";
    const loose =
      (yield* act("t-2", { kind: "create_task", instruction: "Loose ends" }))?.task ?? "";
    const file = yield* newsPath(host.dir(), HERD);
    for (const [run, task] of [
      ["a", filed],
      ["b", loose],
    ] as const) {
      yield* store.admit({
        request: `start-${run}`,
        run,
        workflow: "plain",
        project: cwd,
        input: {},
        provenance: {},
        options: {},
        generation: "plain-1",
        execution: run,
        task,
        parent: null,
      });
      yield* appendNews(file, { key: `${run}:ended`, run, text: `${run} ended.` });
    }
    yield* appendNews(file, { key: "c:noted", run: "", text: "the host noticed." });
    const owners = (conversation: string, request: string, keys?: ReadonlyArray<string>) => {
      const asked = { herd: HERD, conversation, as: "read" as const, request };
      return door
        .news(keys === undefined ? asked : { ...asked, keys })
        .pipe(Effect.map((batch) => Arr.map(batch.items, ({ key, project }) => [key, project])));
    };
    const moveToLedger = act("move-1", {
      kind: "task_file",
      filings: [{ task: filed, project: { installation: INSTALLATION, id: ledger } }],
    });
    return { payments, ledger, owners, moveToLedger };
  });

type NewsFixture = Effect.Success<ReturnType<typeof newsOfTwoProjects>>;

const withNews = <A, E>(work: (fixture: NewsFixture) => Effect.Effect<A, E>) =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const host = watching(rig);
      yield* rig.startCore();
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${host.dir()}/installation`, INSTALLATION);
      const forge = yield* host.gitlab({ installed: true, loggedIn: [], login: "mk", mrs: [] });
      yield* host.session(
        forge,
        newsOfTwoProjects(host, rig.projectDir).pipe(Effect.flatMap(work), Effect.scoped),
      );
    }),
  );

test("each News item is answered with the Project its Run's Task is filed in now, and none without one", () =>
  withNews(({ payments, ledger, owners, moveToLedger }) =>
    Effect.gen(function* () {
      expect(yield* owners("flock@pc", "n-1", [])).toEqual([
        ["a:ended", { installation: INSTALLATION, id: payments }],
        ["b:ended", undefined],
        ["c:noted", undefined],
      ]);
      expect((yield* moveToLedger)?.filed?.[0]?.result).toBe("filed");
      const moved = [
        ["a:ended", { installation: INSTALLATION, id: ledger }],
        ["b:ended", undefined],
        ["c:noted", undefined],
      ];
      expect(yield* owners("flock@pc", "n-1", [])).toEqual(moved);
      expect(yield* owners("flock@pc", "n-2")).toEqual(moved);
    }),
  ));

test("moving a Task leaves its News receipts as they were: read by one conversation, still news to another", () =>
  withNews(({ ledger, owners, moveToLedger }) =>
    Effect.gen(function* () {
      yield* owners("project@pc", "n-1", ["a:ended"]);
      expect((yield* moveToLedger)?.filed?.[0]?.result).toBe("filed");
      expect(yield* owners("flock@pc", "n-2", [])).toContainEqual([
        "a:ended",
        { installation: INSTALLATION, id: ledger },
      ]);
      expect(Arr.map(yield* owners("project@pc", "n-3", []), ([key]) => key)).toEqual([
        "b:ended",
        "c:noted",
      ]);
    }),
  ));
