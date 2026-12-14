import * as Str from "effect/String";
import * as Rec from "effect/Record";
import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Option, Schema, Stream } from "effect";
import { recordIn } from "../src/board-model";
import { runDir } from "../src/engine";
import { frontDoor, socketOf } from "../src/host";
import { tellHost } from "../src/tell-host";
import { epochMs } from "../src/time";
import { stopHost } from "./support/host";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

type Door = Effect.Success<ReturnType<typeof frontDoor>>;

const TICKET_A =
  "# A\n\n## In scope\n\n- [ ] The first criterion.\n- [ ] Kept as written.\n\n## Out of scope\n\n- Refunds.\n";
const BIG = Str.repeat("a line of a large plan file\n", 4000);
const HUGE = Str.repeat(`${Str.repeat("x", 99)}\n`, 3000);
const SPEC = "# Spec\n\n## Scope\n\n- One.\n\n## Scope\n\n- Two.\n";

// WARNING: a stepped Run waits at its gated Step, so a note for a later Step is a delivery it takes.
const planned = (world: World, name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const gates = `${world.home}/gates-${name}`;
    yield* fs.makeDirectory(gates, { recursive: true });
    const input = { mode: "stop", gates };
    const { envelope } = yield* collie(world, [
      "run",
      "start",
      "stepped",
      ...Arr.flatMap(Rec.toEntries(input), ([key, value]) => ["--input", `${key}=${value}`]),
    ]);
    const { runId } = yield* Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String }))(
      envelope.data,
    );
    const plan = `${runDir(world.state, runId)}/plan`;
    yield* fs.makeDirectory(`${plan}/issues`, { recursive: true });
    yield* fs.writeFileString(`${plan}/SPEC.md`, SPEC);
    yield* fs.writeFileString(`${plan}/issues/01-a.md`, TICKET_A);
    yield* fs.writeFileString(`${plan}/issues/02-b.md`, "# B\n\n- [ ] Another criterion.\n");
    yield* fs.writeFileString(`${plan}/repo-changes.patch`, "diff --git a/x b/x\n-old\n+new\n");
    yield* fs.makeDirectory(`${plan}/notes`, { recursive: true });
    yield* fs.writeFileString(`${plan}/notes/big.md`, BIG);
    yield* fs.writeFileString(`${plan}/notes/huge.md`, HUGE);
    yield* fs.writeFileString(`${world.home}/outside-${name}.md`, "# Outside\n");
    yield* fs.symlink(`${world.home}/outside-${name}.md`, `${plan}/leak.md`);
    return { runId, plan };
  }).pipe(Effect.orDie);

const builds = (world: World, work: string) =>
  Effect.gen(function* () {
    const gates = `${world.home}/gates-builder`;
    yield* (yield* FileSystem.FileSystem).makeDirectory(gates, { recursive: true });
    const { envelope } = yield* collie(world, [
      "run",
      "start",
      "builds-from-plan",
      "--input",
      `gates=${gates}`,
      "--input",
      `work=${work}`,
    ]);
    const { runId } = yield* Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String }))(
      envelope.data,
    );
    return runId;
  }).pipe(Effect.orDie);

const sent = (door: Door, runId: string, request: string, plan?: true) => {
  const text = "1. issues/01-a.md\n> The first criterion.\n\nSay what proves it.";
  const asked = { kind: "deliver", run: runId, step: "wrap", text } as const;
  return door
    .act({
      request,
      actions: [plan === undefined ? asked : { ...asked, plan }],
    })
    .pipe(
      Effect.tap(([result]) =>
        Effect.sync(() => expect(result).toMatchObject({ state: "applied" })),
      ),
    );
};

const revised = (world: World, plan: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const changed = {
      "issues/01-a.md": Str.replace(
        "The first criterion.",
        "A test reads the refund once.",
      )(TICKET_A),
      "issues/03-c.md": "# C\n\n- [ ] A third criterion.\n",
      "repo-changes.patch": "diff --git a/x b/x\n-old\n+newer\n",
      "notes/big.md": `${BIG}one more line\n`,
      "notes/huge.md": `${Str.slice(0, -2)(HUGE)}y\n`,
      "leak.md": "# Outside\n\n- A secret line.\n",
    };
    for (const [name, text] of Rec.toEntries(changed)) {
      yield* fs.writeFileString(`${plan}/${name}`, text);
    }
    yield* tellHost(
      world.state,
      Arr.map(Rec.keys(changed), (name) => `${plan}/${name}`),
    );
  });

const planPanel = (door: Door, runId: string, pages = 1) =>
  door.runDetail({ runId, tail: false, pages, refreshMr: false }).pipe(
    Stream.map(recordIn),
    Stream.runHead,
    Effect.timeout("30 seconds"),
    Effect.map((detail) => Option.getOrNull(detail)?.plan),
  );

const desktop = (world: World) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    yield* door.declare({ frontDoor: "desktop" });
    return door;
  });

test("a marked plan send is the plan the panel compares", () =>
  proves(
    "collie-plan-sent-",
    (world) =>
      Effect.gen(function* () {
        const marked = yield* planned(world, "marked");
        const door = yield* desktop(world);
        const before = yield* Clock.currentTimeMillis;
        yield* sent(door, marked.runId, "send-marked", true);
        yield* revised(world, marked.plan);
        const panel = yield* planPanel(door, marked.runId);
        expect(panel?.sent).toEqual({
          at: expect.any(String),
          by: { name: "Desktop", origin: "desktop" },
          added: ["issues/03-c.md"],
          revised: [
            {
              file: "issues/01-a.md",
              sections: [
                {
                  heading: "In scope",
                  added: ["- [ ] A test reads the refund once."],
                  removed: ["- [ ] The first criterion."],
                },
              ],
            },
            {
              file: "notes/big.md",
              sections: [{ heading: "", added: ["one more line"], removed: [] }],
            },
            { file: "notes/huge.md", sections: [], truncated: true },
            {
              file: "repo-changes.patch",
              sections: [{ heading: "", added: ["+newer"], removed: ["+new"] }],
            },
          ],
          removed: [],
        });
        expect(epochMs(panel?.sent?.at ?? "")).toBeGreaterThanOrEqual(before - 1000);
        const paged = yield* planPanel(door, marked.runId, 2);
        expect(paged?.sent?.revised).toContainEqual({
          file: "notes/huge.md",
          sections: [
            { heading: "", added: [`${Str.repeat("x", 98)}y`], removed: [Str.repeat("x", 99)] },
          ],
        });
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["stepped.workflow.ts"],
  ));

test("an unmarked send leaves the plan panel without a send", () =>
  proves(
    "collie-plan-unmarked-",
    (world) =>
      Effect.gen(function* () {
        const unmarked = yield* planned(world, "unmarked");
        const door = yield* desktop(world);
        yield* sent(door, unmarked.runId, "send-unmarked");
        yield* revised(world, unmarked.plan);
        const plain = yield* planPanel(door, unmarked.runId);
        expect(plain?.tickets.length).toBe(3);
        expect(plain).not.toHaveProperty("sent");
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["stepped.workflow.ts"],
  ));

test("after a send, a ticket removed reads as removed, a section swap as revised, and a send with nothing after it reads no change", () =>
  proves(
    "collie-plan-resent-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { runId, plan } = yield* planned(world, "removing");
        const door = yield* desktop(world);
        yield* sent(door, runId, "send-first", true);
        yield* fs.remove(`${plan}/issues/02-b.md`);
        yield* fs.writeFileString(
          `${plan}/issues/01-a.md`,
          "# A\n\n## In scope\n\n- Refunds.\n\n## Out of scope\n\n- [ ] The first criterion.\n- [ ] Kept as written.\n",
        );
        yield* tellHost(world.state, [`${plan}/issues/02-b.md`, `${plan}/issues/01-a.md`]);
        expect((yield* planPanel(door, runId))?.sent).toMatchObject({
          added: [],
          revised: [
            {
              file: "issues/01-a.md",
              sections: [
                {
                  heading: "In scope",
                  added: ["- Refunds."],
                  removed: ["- [ ] The first criterion.", "- [ ] Kept as written."],
                },
                {
                  heading: "Out of scope",
                  added: ["- [ ] The first criterion.", "- [ ] Kept as written."],
                  removed: ["- Refunds."],
                },
              ],
            },
          ],
          removed: ["issues/02-b.md"],
        });

        yield* sent(door, runId, "send-again", true);
        expect((yield* planPanel(door, runId))?.sent).toMatchObject({
          added: [],
          revised: [],
          removed: [],
        });

        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["stepped.workflow.ts"],
  ));

test("overlapping marked sends both count as sent, so replaying either records nothing", () =>
  proves(
    "collie-plan-overlap-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { runId, plan } = yield* planned(world, "overlapping");
        const door = yield* desktop(world);
        yield* Effect.all(
          [sent(door, runId, "send-one", true), sent(door, runId, "send-two", true)],
          { concurrency: "unbounded" },
        );
        yield* fs.writeFileString(`${plan}/issues/04-d.md`, "# D\n\n- [ ] A fourth criterion.\n");
        yield* tellHost(world.state, [`${plan}/issues/04-d.md`]);
        yield* sent(door, runId, "send-one", true);
        yield* sent(door, runId, "send-two", true);
        expect((yield* planPanel(door, runId))?.sent).toMatchObject({
          added: ["issues/04-d.md"],
          revised: [],
          removed: [],
        });
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["stepped.workflow.ts"],
  ));

test("an older marked send replayed after a newer one keeps the newer send", () =>
  proves(
    "collie-plan-replayed-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { runId, plan } = yield* planned(world, "replaying");
        const door = yield* desktop(world);
        yield* sent(door, runId, "send-first", true);
        yield* sent(door, runId, "send-again", true);
        const again = (yield* planPanel(door, runId))?.sent;
        yield* fs.writeFileString(`${plan}/issues/04-d.md`, "# D\n\n- [ ] A fourth criterion.\n");
        yield* tellHost(world.state, [`${plan}/issues/04-d.md`]);
        yield* sent(door, runId, "send-first", true);
        const replayed = (yield* planPanel(door, runId))?.sent;
        expect(replayed).toMatchObject({
          added: ["issues/04-d.md"],
          revised: [],
          removed: [],
        });
        expect(replayed?.at).toBe(again?.at ?? "");
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["stepped.workflow.ts"],
  ));

test("a delivery replayed with the mark after a newer send leaves the newer send", () =>
  proves(
    "collie-plan-unkept-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { runId, plan } = yield* planned(world, "unkept");
        const door = yield* desktop(world);
        yield* sent(door, runId, "send-plain");
        yield* sent(door, runId, "send-marked", true);
        yield* fs.writeFileString(`${plan}/issues/04-d.md`, "# D\n\n- [ ] A fourth criterion.\n");
        yield* tellHost(world.state, [`${plan}/issues/04-d.md`]);
        yield* sent(door, runId, "send-plain", true);
        expect((yield* planPanel(door, runId))?.sent).toMatchObject({ added: ["issues/04-d.md"] });
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["stepped.workflow.ts"],
  ));

test("a marked send nobody takes leaves the last send", () =>
  proves(
    "collie-plan-untaken-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { runId, plan } = yield* planned(world, "untaken");
        const door = yield* desktop(world);
        yield* sent(door, runId, "send-first", true);
        const first = (yield* planPanel(door, runId))?.sent;
        yield* fs.writeFileString(`${plan}/issues/04-d.md`, "# D\n\n- [ ] A fourth criterion.\n");
        yield* tellHost(world.state, [`${plan}/issues/04-d.md`]);
        const [result] = yield* door.act({
          request: "send-nowhere",
          actions: [
            {
              kind: "deliver",
              run: runId,
              agent: "nobody",
              text: "Say what proves it.",
              plan: true,
            },
          ],
        });
        expect(result).not.toMatchObject({ state: "applied" });
        const after = (yield* planPanel(door, runId))?.sent;
        expect(after).toMatchObject({ added: ["issues/04-d.md"], revised: [], removed: [] });
        expect(after?.at).toBe(first?.at ?? "");
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["stepped.workflow.ts"],
  ));

test("a plan file too large to keep stops the marked send", () =>
  proves(
    "collie-plan-vast-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { runId, plan } = yield* planned(world, "vast");
        yield* fs.writeFileString(`${plan}/notes/vast.md`, "");
        yield* fs.truncate(`${plan}/notes/vast.md`, 101 * 1024 * 1024);
        const door = yield* desktop(world);
        const text = "Say what proves it.";
        const [result] = yield* door.act({
          request: "send-vast",
          actions: [{ kind: "deliver", run: runId, step: "wrap", text, plan: true }],
        });
        expect(result).toMatchObject({ state: "failed" });
        expect(yield* planPanel(door, runId)).not.toHaveProperty("sent");
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["stepped.workflow.ts"],
  ));

test("a plan directory linked out of its Run is neither kept nor compared", () =>
  proves(
    "collie-plan-linked-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { runId, plan } = yield* planned(world, "linked");
        const door = yield* desktop(world);
        yield* sent(door, runId, "send-first", true);
        const moved = `${world.home}/moved-plan`;
        yield* fs.rename(plan, moved);
        yield* fs.writeFileString(`${moved}/SPEC.md`, "# Spec\n\n- A secret line.\n");
        yield* fs.symlink(moved, plan);
        yield* tellHost(world.state, [`${plan}/SPEC.md`]);
        const removedAll = {
          added: [],
          revised: [],
          removed: expect.arrayContaining(["SPEC.md", "issues/01-a.md", "notes/huge.md"]),
        };
        expect((yield* planPanel(door, runId))?.sent).toMatchObject(removedAll);
        yield* sent(door, runId, "send-linked", true);
        expect((yield* planPanel(door, runId))?.sent).toMatchObject({
          added: [],
          revised: [],
          removed: [],
        });
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["stepped.workflow.ts"],
  ));

test("a plan directory removed after a send lists every sent file as removed", () =>
  proves(
    "collie-plan-gone-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { runId, plan } = yield* planned(world, "gone");
        const door = yield* desktop(world);
        yield* sent(door, runId, "send-first", true);
        yield* fs.remove(plan, { recursive: true });
        yield* tellHost(world.state, [`${plan}/SPEC.md`]);
        expect((yield* planPanel(door, runId))?.sent).toMatchObject({
          added: [],
          revised: [],
          removed: expect.arrayContaining(["SPEC.md", "issues/01-a.md", "notes/huge.md"]),
        });
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["stepped.workflow.ts"],
  ));

test("a marked send after the last plan file is gone is the new send", () =>
  proves(
    "collie-plan-emptied-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { runId, plan } = yield* planned(world, "emptied");
        const door = yield* desktop(world);
        yield* sent(door, runId, "send-first", true);
        const first = (yield* planPanel(door, runId))?.sent;
        yield* fs.remove(plan, { recursive: true });
        yield* fs.makeDirectory(plan);
        yield* tellHost(world.state, [`${plan}/SPEC.md`]);
        yield* sent(door, runId, "send-empty", true);
        const emptied = (yield* planPanel(door, runId))?.sent;
        expect(emptied).toMatchObject({ added: [], revised: [], removed: [] });
        expect(emptied?.at).not.toBe(first?.at ?? "");
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["stepped.workflow.ts"],
  ));

test("an edit that keeps a plan file's size and mtime still reads as revised", () =>
  proves(
    "collie-plan-same-stamp-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { runId, plan } = yield* planned(world, "same-stamp");
        const door = yield* desktop(world);
        yield* sent(door, runId, "send-first", true);
        expect((yield* planPanel(door, runId))?.sent?.revised).toEqual([]);
        const ticket = `${plan}/issues/02-b.md`;
        const mtime = Option.getOrThrow((yield* fs.stat(ticket)).mtime);
        yield* fs.writeFileString(ticket, "# B\n\n- [ ] Anotherxcriterion.\n");
        yield* fs.utimes(ticket, mtime, mtime);
        yield* tellHost(world.state, [ticket]);
        expect((yield* planPanel(door, runId))?.sent?.revised).toEqual([
          {
            file: "issues/02-b.md",
            sections: [
              {
                heading: "B",
                added: ["- [ ] Anotherxcriterion."],
                removed: ["- [ ] Another criterion."],
              },
            ],
          },
        ]);
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["stepped.workflow.ts"],
  ));

test("a Run built from another Run's plan records its marked send on that Run and reads it from there", () =>
  proves(
    "collie-plan-sent-",
    (world) =>
      Effect.gen(function* () {
        const owner = yield* planned(world, "owner");
        const runId = yield* builds(world, owner.plan);
        const door = yield* desktop(world);
        yield* sent(door, runId, "send-from-builder", true);
        yield* revised(world, owner.plan);
        const [own, built] = yield* Effect.all([
          planPanel(door, owner.runId),
          planPanel(door, runId),
        ]);
        expect(own?.sent?.added).toEqual(["issues/03-c.md"]);
        expect(built?.sent).toEqual(own?.sent);
        yield* (yield* FileSystem.FileSystem).remove(owner.plan, { recursive: true });
        yield* tellHost(world.state, [owner.plan]);
        const [gone, builtGone] = yield* Effect.all([
          planPanel(door, owner.runId),
          planPanel(door, runId),
        ]);
        expect(gone?.sent?.removed).toContain("issues/01-a.md");
        expect(builtGone?.sent).toEqual(gone?.sent);
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["stepped.workflow.ts", "builds-from-plan.workflow.ts"],
  ));

test("a plan outside this host's Runs is no Run's plan, whatever Run its path names", () =>
  proves(
    "collie-plan-sent-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const owner = yield* planned(world, "owner");
        const borrowed = `${world.home}/borrowed/runs/${owner.runId}/plan`;
        yield* fs.makeDirectory(`${borrowed}/issues`, { recursive: true });
        yield* fs.writeFileString(`${borrowed}/SPEC.md`, SPEC);
        yield* fs.writeFileString(`${borrowed}/issues/01-a.md`, TICKET_A);
        const runId = yield* builds(world, borrowed);
        const door = yield* desktop(world);
        yield* sent(door, runId, "send-borrowed", true);
        expect((yield* planPanel(door, owner.runId))?.sent).toBeUndefined();
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["stepped.workflow.ts", "builds-from-plan.workflow.ts"],
  ));
