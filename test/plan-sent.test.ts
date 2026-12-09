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

const TICKET_A = "# A\n\n- [ ] The first criterion.\n- [ ] Kept as written.\n";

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
    yield* fs.writeFileString(`${plan}/SPEC.md`, "# Spec\n");
    yield* fs.writeFileString(`${plan}/issues/01-a.md`, TICKET_A);
    yield* fs.writeFileString(`${plan}/issues/02-b.md`, "# B\n\n- [ ] Another criterion.\n");
    return { runId, plan };
  }).pipe(Effect.orDie);

const sent = (door: Door, runId: string, request: string, plan?: true) => {
  const text = "1. issues/01-a.md\n> The first criterion.\n\nSay what proves it.";
  const asked = { kind: "deliver", run: runId, step: "wrap", text } as const;
  return door
    .act({ request, actions: [plan === undefined ? asked : { ...asked, plan }] })
    .pipe(
      Effect.tap(([result]) =>
        Effect.sync(() => expect(result).toMatchObject({ state: "applied" })),
      ),
    );
};

const revised = (world: World, plan: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      `${plan}/issues/01-a.md`,
      "# A\n\n- [ ] A test reads the refund once.\n- [ ] Kept as written.\n",
    );
    yield* fs.writeFileString(`${plan}/issues/03-c.md`, "# C\n\n- [ ] A third criterion.\n");
    yield* tellHost(world.state, [`${plan}/issues/01-a.md`, `${plan}/issues/03-c.md`]);
  });

const planPanel = (door: Door, runId: string) =>
  door.runDetail({ runId, tail: false, pages: 1, refreshMr: false }).pipe(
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
              added: ["- [ ] A test reads the refund once."],
              removed: ["- [ ] The first criterion."],
            },
          ],
          removed: [],
        });
        expect(epochMs(panel?.sent?.at ?? "")).toBeGreaterThanOrEqual(before - 1000);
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

test("a ticket removed after a send reads as removed, and a send with nothing after it reads no change", () =>
  proves(
    "collie-plan-resent-",
    (world) =>
      Effect.gen(function* () {
        const { runId, plan } = yield* planned(world, "removing");
        const door = yield* desktop(world);
        yield* sent(door, runId, "send-first", true);
        yield* (yield* FileSystem.FileSystem).remove(`${plan}/issues/02-b.md`);
        yield* tellHost(world.state, [`${plan}/issues/02-b.md`]);
        expect((yield* planPanel(door, runId))?.sent).toMatchObject({
          added: [],
          revised: [],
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
