import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Order } from "effect";
import * as Arr from "effect/Array";
import type { ForgeModel } from "./support/forge";
import { Rig } from "./support/recorder";
import { watching } from "./support/watching";
import { runEffect } from "./support/effect";
import { fixtures } from "./support/host";
import { artefactImportOn } from "../desktop/src/bun/machine";

type Door = Effect.Success<ReturnType<typeof watching>["door"]>;
interface Doors {
  readonly desktop: Door;
  readonly manager: Door;
  readonly undeclared: Door;
}

const NO_FORGE: ForgeModel = { installed: true, loggedIn: [], login: "mk", mrs: [] };
let rig: Rig;
let host: ReturnType<typeof watching>;
beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      host = watching(rig);
      yield* (yield* FileSystem.FileSystem).makeDirectory(rig.projectDir, { recursive: true });
    }),
  ),
);
afterEach(() => runEffect(rig.close()));

type Served = Effect.Services<Parameters<ReturnType<typeof watching>["session"]>[1]>;
const onDoors = <A, E>(body: (doors: Doors, project: string) => Effect.Effect<A, E, Served>) =>
  host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      return yield* host.session(
        forge,
        Effect.gen(function* () {
          const desktop = yield* host.door;
          yield* desktop.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
          const manager = yield* host.door;
          yield* manager.declare({ frontDoor: "chat", conversation: "payments@vm-mk" });
          const undeclared = yield* host.door;
          const [made] = yield* desktop.act({
            actions: [{ kind: "project_create", name: "Payments" }],
            request: "project-1",
          });
          return yield* body({ desktop, manager, undeclared }, made?.project ?? "");
        }),
      );
    }).pipe(Effect.orDie),
  );

const brief = (dir: string, text: string) =>
  Effect.gen(function* () {
    const path = `${dir}/brief.md`;
    yield* (yield* FileSystem.FileSystem).writeFileString(path, text);
    return path;
  });

test("an agent attaches a file to a Project, a changed copy is its next revision, and seen names a revision", () =>
  onDoors(({ desktop, manager }, payments) =>
    Effect.gen(function* () {
      const path = yield* brief(rig.projectDir, "Refunds settle once.");
      const first = yield* manager.artefactRegister({ project: payments, path, request: "a-1" });
      expect(first.address).toMatchObject({ owner: payments, id: first.item.id });
      expect(first.address).not.toHaveProperty("run");
      expect(first.item).toMatchObject({ owner: payments, revision: 1 });
      expect(first.item).not.toHaveProperty("run");
      expect(first.item.registeredBy).toMatchObject({ origin: "chat" });

      yield* brief(rig.projectDir, "Refunds settle once, by bank transfer.");
      const second = yield* manager.artefactRegister({ project: payments, path, request: "a-2" });
      expect(second.item).toMatchObject({ id: first.item.id, revision: 2 });

      const seen = yield* desktop.artefactSeen({
        project: payments,
        id: first.item.id,
        revision: 1,
        request: "s-1",
      });
      expect(seen).toMatchObject({ revision: 2, seen: { revision: 1 } });
      const unseen = yield* desktop.artefactSearch({ project: payments, unseen: true });
      expect(Arr.map(unseen.items, (one) => one.id)).toEqual([first.item.id]);
      const read = yield* desktop.artefactRead({
        project: payments,
        id: first.item.id,
        revision: 1,
        offset: 0,
      });
      expect(Buffer.from(read.content, "base64").toString()).toBe("Refunds settle once.");
    }),
  ));

test("a file dropped on a Project's About on another Machine is uploaded and registered as the Project's", () =>
  onDoors(({ desktop }, payments) =>
    Effect.gen(function* () {
      const path = yield* brief(rig.projectDir, "Dropped from the pc.");
      const vm = { machine: { installation: "i-vm", profile: "p-vm", name: "vm" }, desktop };
      const placed = yield* artefactImportOn(vm, { project: payments }, path, "drop-1");
      expect(placed.item).toMatchObject({ owner: payments, revision: 1 });
      expect(placed.item).not.toHaveProperty("run");
      const read = yield* desktop.artefactRead({
        project: payments,
        id: placed.item.id,
        revision: 1,
        offset: 0,
      });
      expect(Buffer.from(read.content, "base64").toString()).toBe("Dropped from the pc.");
    }),
  ));

test("a Project's own artefacts reach only a request that names the Project or asks for Projects", () =>
  onDoors(({ desktop }, payments) =>
    Effect.gen(function* () {
      const { runId } = yield* host.started(`${fixtures}/plain.workflow.ts`, "plain", {
        note: "files",
      });
      const runPath = `${rig.projectDir}/findings.md`;
      yield* (yield* FileSystem.FileSystem).writeFileString(runPath, "Findings.");
      const ofRun = yield* desktop.artefactRegister({ runId, path: runPath, request: "r-1" });
      expect(ofRun.item).toMatchObject({ run: runId, owner: runId });
      expect(ofRun.address).toMatchObject({ run: runId, owner: runId });
      const path = yield* brief(rig.projectDir, "Refunds settle once.");
      const ofProject = yield* desktop.artefactRegister({
        project: payments,
        path,
        request: "p-1",
      });

      const ids = (items: ReadonlyArray<{ readonly id: string }>) =>
        Arr.sort(
          Arr.map(items, (one) => one.id),
          Order.String,
        );
      expect(ids((yield* desktop.artefacts({ runId })).items)).toEqual([ofRun.item.id]);
      expect(ids((yield* desktop.artefactSearch({})).items)).toEqual([ofRun.item.id]);
      expect(ids((yield* desktop.artefactSearch({ query: "brief" })).items)).toEqual([]);
      expect(ids((yield* desktop.artefactSearch({ project: payments })).items)).toEqual([
        ofProject.item.id,
      ]);
      expect(ids((yield* desktop.artefactSearch({ projects: true })).items)).toEqual(
        [ofRun.item.id, ofProject.item.id].sort(),
      );
      expect(ids((yield* desktop.artefacts({ project: payments })).items)).toEqual([
        ofProject.item.id,
      ]);
    }),
  ));

test("an artefact request naming both a Run and a Project, or neither, is refused", () =>
  onDoors(({ desktop }, payments) =>
    Effect.gen(function* () {
      const { runId } = yield* host.started(`${fixtures}/plain.workflow.ts`, "plain", {
        note: "files",
      });
      const path = yield* brief(rig.projectDir, "Refunds settle once.");
      for (const owner of [{}, { runId, project: payments }]) {
        expect(yield* desktop.artefacts(owner).pipe(Effect.flip)).toMatchObject({
          _tag: "HostRefused",
        });
        expect(
          yield* desktop.artefactRegister({ ...owner, path, request: "both" }).pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostRefused" });
        expect(
          yield* desktop
            .artefactRead({ ...owner, id: "x", revision: 1, offset: 0 })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostRefused" });
        expect(
          yield* desktop
            .artefactSeen({ ...owner, id: "x", revision: 1, request: "seen" })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostRefused" });
      }
      expect((yield* desktop.artefacts({ project: payments })).items).toEqual([]);
    }),
  ));

test("only the human removes a Project artefact, which keeps its revisions, and anyone restores it", () =>
  onDoors(({ desktop, manager, undeclared }, payments) =>
    Effect.gen(function* () {
      const path = yield* brief(rig.projectDir, "Refunds settle once.");
      const { item } = yield* manager.artefactRegister({ project: payments, path, request: "a-1" });
      const listed = Effect.map(desktop.artefacts({ project: payments }), (found) =>
        Arr.map(found.items, (one) => one.id),
      );
      const searched = Effect.map(desktop.artefactSearch({ project: payments }), (found) =>
        Arr.map(found.items, (one) => one.id),
      );
      const asked = (kind: "project_artefact_remove" | "project_artefact_restore") => ({
        actions: [{ kind, project: payments, id: item.id }],
      });

      for (const [by, request] of [
        [manager, "rm-1"],
        [undeclared, "rm-2"],
      ] as const) {
        const [refused] = yield* by.act({ ...asked("project_artefact_remove"), request });
        expect(refused?.state).toBe("failed");
        expect(refused?.note).toContain("only the human removes a Project artefact");
      }
      expect(yield* listed).toEqual([item.id]);

      const [removed] = yield* desktop.act({
        ...asked("project_artefact_remove"),
        request: "rm-3",
      });
      expect(removed?.state).toBe("applied");
      expect(yield* listed).toEqual([]);
      expect(yield* searched).toEqual([]);
      const read = yield* desktop.artefactRead({
        project: payments,
        id: item.id,
        revision: 1,
        offset: 0,
      });
      expect(Buffer.from(read.content, "base64").toString()).toBe("Refunds settle once.");

      const [restored] = yield* manager.act({
        ...asked("project_artefact_restore"),
        request: "rs-1",
      });
      expect(restored?.state).toBe("applied");
      expect(yield* listed).toEqual([item.id]);
      expect(yield* searched).toEqual([item.id]);
    }),
  ));

test("a search page past a removed Project artefact reaches the next one", () =>
  onDoors(({ desktop }, payments) =>
    Effect.gen(function* () {
      for (const [name, request] of [
        ["one", "a-1"],
        ["two", "a-2"],
      ] as const) {
        const path = `${rig.projectDir}/${name}.md`;
        yield* (yield* FileSystem.FileSystem).writeFileString(path, `Note ${name}.`);
        yield* desktop.artefactRegister({ project: payments, path, request });
      }
      const first = (yield* desktop.artefactSearch({ project: payments, limit: 1 })).items;
      const all = (yield* desktop.artefacts({ project: payments })).items;
      const [removed] = yield* desktop.act({
        actions: [{ kind: "project_artefact_remove", project: payments, id: first[0]!.id }],
        request: "rm-1",
      });
      expect(removed?.state).toBe("applied");
      const page = yield* desktop.artefactSearch({ project: payments, limit: 1 });
      expect(Arr.map(page.items, (one) => one.id)).toEqual(
        Arr.filter(
          Arr.map(all, (one) => one.id),
          (id) => id !== first[0]!.id,
        ),
      );
      expect(page.more).toBe(false);
    }),
  ));

test("removing or restoring for no Project here changes nothing, not even a Run's artefact", () =>
  onDoors(({ desktop }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { runId } = yield* host.started(`${fixtures}/plain.workflow.ts`, "plain", {
        note: "files",
      });
      const path = `${rig.projectDir}/findings.md`;
      yield* fs.writeFileString(path, "Findings.");
      const { item } = yield* desktop.artefactRegister({ runId, path, request: "r-1" });
      for (const [kind, project, request] of [
        ["project_artefact_restore", "../escape", "x-1"],
        ["project_artefact_remove", "../escape", "x-2"],
        ["project_artefact_remove", runId, "x-3"],
      ] as const) {
        const [done] = yield* desktop.act({
          actions: [{ kind, project, id: item.id }],
          request,
        });
        expect(done).toMatchObject({
          state: "failed",
          note: expect.stringContaining("No Project"),
        });
      }
      expect(yield* fs.exists(`${rig.stateDir}/escape`)).toBe(false);
      const found = yield* desktop.artefactSearch({ run: runId });
      expect(Arr.map(found.items, (one) => one.id)).toEqual([item.id]);
    }),
  ));
