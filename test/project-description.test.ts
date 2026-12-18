import * as Str from "effect/String";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Exit, Scope } from "effect";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { FileSystem } from "effect";
import { connect, frontDoor, socketOf } from "../src/host";
import type { PlatformServices } from "../src/platform";
import type { ForgeModel } from "./support/forge";
import { Rig } from "./support/recorder";
import { watching } from "./support/watching";
import { twoMachines } from "./support/peers";
import type { Side } from "./support/peers";
import { runEffect } from "./support/effect";
import { stopHost } from "./support/host";
import { collie, collieAtTerminal, proves } from "./support/world";
import { Schema } from "effect";
import { BoardMessage } from "../src/board-model";
import { Wired } from "../src/publication";

const described = (text: string, request: string, project: string, base?: number) => ({
  actions: [
    base === undefined
      ? { kind: "project_describe" as const, project, text }
      : { kind: "project_describe" as const, project, text, base },
  ],
  request,
});

type Door = Effect.Success<ReturnType<typeof watching>["door"]>;
interface Doors {
  readonly desktop: Door;
  readonly told: Door;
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

const onDoors = <A, E>(
  body: (doors: Doors, project: string) => Effect.Effect<A, E, PlatformServices | Scope.Scope>,
) =>
  host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      return yield* host.session(
        forge,
        Effect.gen(function* () {
          const desktop = yield* host.door;
          yield* desktop.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
          const told = yield* host.door;
          yield* told.declare({
            frontDoor: "chat",
            conversation: "flock@mk-pc",
            said: "describe it",
          });
          const manager = yield* host.door;
          yield* manager.declare({ frontDoor: "chat", conversation: "payments@vm-mk" });
          const undeclared = yield* host.door;
          const [made] = yield* desktop.act({
            actions: [{ kind: "project_create", name: "Payments" }],
            request: "project-1",
          });
          return yield* body({ desktop, told, manager, undeclared }, made?.project ?? "");
        }),
      );
    }).pipe(Effect.orDie),
  );

const write = (by: Door, request: string, project: string, text: string, base?: number) =>
  Effect.map(by.act(described(text, request, project, base)), ([one]) => one);
const about = (by: Door, project: string) => by.projectAbout({ project });

test("a human, chat or Manager writes a Project's description a revision at a time, while an undeclared door is refused", () =>
  onDoors(({ desktop, told, manager, undeclared }, payments) =>
    Effect.gen(function* () {
      expect(yield* write(desktop, "d-1", payments, "Refunds settle once.")).toMatchObject({
        state: "applied",
      });
      expect((yield* about(desktop, payments)).description).toMatchObject({
        text: "Refunds settle once.",
        revision: 1,
        by: expect.stringMatching(/^human:d-1/),
      });

      expect(
        yield* write(told, "d-2", payments, "Refunds settle once, by bank transfer.", 1),
      ).toMatchObject({ state: "applied" });
      const second = (yield* about(desktop, payments)).description!;
      expect(second).toMatchObject({ revision: 2, by: expect.stringMatching(/^chat:d-2/) });

      const stale = yield* write(desktop, "d-3", payments, "Mine.", 1);
      expect(stale?.state).toBe("failed");
      expect(stale?.note).toContain("revision 2");
      expect(stale?.note).toContain("written by chat:d-2");
      expect(stale?.note).toContain(second.at);
      expect((yield* about(desktop, payments)).description?.text).toBe(
        "Refunds settle once, by bank transfer.",
      );

      const refused = yield* write(undeclared, "d-5", payments, "An undeclared door.", 2);
      expect(refused?.state).toBe("failed");
      expect(refused?.note).toContain("collie_propose");
      expect(refused?.note).toContain("project_description");
      expect((yield* about(desktop, payments)).description?.revision).toBe(2);

      expect(
        yield* write(manager, "d-4", payments, "Refunds settle once, verified by Manager.", 2),
      ).toMatchObject({ state: "applied" });
      expect((yield* about(desktop, payments)).description?.revision).toBe(3);

      const long = yield* write(desktop, "d-6", payments, Str.repeat("x", 32_001), 3);
      expect(long?.state).toBe("failed");
      expect(long?.note).toContain("32001");
      expect((yield* about(desktop, payments)).description?.revision).toBe(3);

      expect(yield* write(desktop, "d-7", payments, "", 3)).toMatchObject({ state: "applied" });
      expect((yield* about(desktop, payments)).description).toMatchObject({
        text: "",
        revision: 4,
      });
    }),
  ));

const boardMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(BoardMessage));
const projectNames = (door: Door) =>
  door.boardFresh().pipe(
    Effect.flatMap((first) =>
      Option.match(Schema.decodeUnknownOption(Wired)(first), {
        onNone: () => Effect.succeed(first),
        onSome: (wired) => boardMessage(wired.wire),
      }),
    ),
    Effect.map((first) =>
      first._tag === "Snapshot" ? Arr.map(first.projects ?? [], (one) => one.name) : [],
    ),
  );

test("a Project is created with its description by a human or chat, and an undeclared door's create with one is refused", () =>
  onDoors(({ desktop, told, manager, undeclared }) =>
    Effect.gen(function* () {
      const create = (by: Door, request: string, name: string, description: string) =>
        Effect.map(
          by.act({
            actions: [
              {
                kind: "project_create",
                name,
                description,
                source: `readme:${Str.toLowerCase(name)}`,
              },
            ],
            request,
          }),
          ([one]) => one,
        );
      const refunds = yield* create(desktop, "c-1", "Refunds", "Refunds settle once.");
      expect(refunds?.state).toBe("applied");
      expect((yield* about(desktop, refunds?.project ?? "")).description).toMatchObject({
        text: "Refunds settle once.",
        revision: 1,
        source: "readme:refunds",
        by: expect.stringMatching(/^human:c-1/),
      });
      const ledger = yield* create(told, "c-2", "Ledger", "One ledger for every refund.");
      expect(ledger?.state).toBe("applied");
      expect((yield* about(desktop, ledger?.project ?? "")).description).toMatchObject({
        text: "One ledger for every refund.",
        source: "readme:ledger",
        by: expect.stringMatching(/^chat:c-2/),
      });
      const byManager = yield* create(manager, "c-3", "Managed", "Manager written.");
      expect(byManager?.state).toBe("applied");

      const refused = yield* create(undeclared, "c-4", "Agents", "An undeclared door.");
      expect(refused?.state).toBe("failed");
      expect(refused?.note).toContain("collie_propose");
      expect(refused?.note).toContain("project_description");
      expect(yield* projectNames(desktop)).not.toContain("Agents");
    }),
  ));

test("project_create and project_describe reject same request ID with distinct descriptions of identical length", () =>
  onDoors(({ desktop }, payments) =>
    Effect.gen(function* () {
      const [firstCreate] = yield* desktop.act({
        actions: [{ kind: "project_create", name: "Billing", description: "Alpha beta!" }],
        request: "same-create-req",
      });
      expect(firstCreate?.state).toBe("applied");

      const [conflictCreate] = yield* desktop.act({
        actions: [{ kind: "project_create", name: "Billing", description: "Gamma delta" }],
        request: "same-create-req",
      });
      expect(conflictCreate?.state).toBe("failed");

      const firstDescribe = yield* write(desktop, "same-describe-req", payments, "First text!");
      expect(firstDescribe?.state).toBe("applied");

      const conflictDescribe = yield* write(desktop, "same-describe-req", payments, "Other text!");
      expect(conflictDescribe?.state).toBe("failed");
      expect((yield* about(desktop, payments)).description?.text).toBe("First text!");
    }),
  ));

const Proposed = Schema.Struct({
  proposal: Schema.Struct({ id: Schema.String, hash: Schema.String }),
});

test("an agent's description is a proposal the human accepts in their own words, declines, or finds stale", () =>
  onDoors(({ desktop, manager, undeclared }, payments) =>
    Effect.gen(function* () {
      yield* write(desktop, "d-1", payments, "Refunds settle once.");
      const propose = (request: string, text: string, base: number) =>
        manager
          .propose({
            herd: null,
            interpretation: `Why ${request}`,
            actions: [{ kind: "project_description", project: payments, text, base }],
            request,
          })
          .pipe(
            Effect.tap((said) => Effect.sync(() => expect(said.ok).toBe(true))),
            Effect.flatMap((said) => Schema.decodeUnknownEffect(Proposed)(said.data)),
            Effect.map((said) => said.proposal),
          );
      const confirming = (by: Door, request: string, id: string, hash: string, text?: string) =>
        by
          .confirm(
            text === undefined
              ? { proposal: id, hash, request }
              : { proposal: id, hash, request, text },
          )
          .pipe(Effect.flip);
      const decided = yield* propose("p-1", "Refunds settle once; Finance decides.", 1);
      const dropped = yield* propose("p-2", "Refunds never settle.", 1);
      const cleared = yield* propose("p-3", "Refunds settle twice.", 1);
      expect((yield* about(desktop, payments)).description?.text).toBe("Refunds settle once.");
      expect((yield* about(desktop, payments)).proposals).toMatchObject([
        {
          id: decided.id,
          text: "Refunds settle once; Finance decides.",
          base: 1,
          rationale: "Why p-1",
        },
        { id: dropped.id },
        { id: cleared.id },
      ]);

      const bundled = yield* manager.propose({
        herd: null,
        interpretation: "two at once",
        actions: [
          { kind: "project_description", project: payments, text: "x", base: 1 },
          { kind: "project_star", project: payments },
        ],
        request: "p-4",
      });
      expect(bundled.ok).toBe(false);

      for (const [by, request, text] of [
        [manager, "p-1-yes", undefined],
        [manager, "p-1-long", Str.repeat("x", 32_001)],
        [undeclared, "p-1-cli", undefined],
      ] as const) {
        expect(yield* confirming(by, request, decided.id, decided.hash, text)).toMatchObject({
          refused: "operator_only",
        });
      }
      expect((yield* about(desktop, payments)).description?.revision).toBe(1);

      expect(
        yield* confirming(desktop, "yes-0", decided.id, decided.hash, Str.repeat("x", 32_001)),
      ).toMatchObject({ refused: "too_long" });
      const mine = "Refunds settle once; Finance decides over 500 EUR.";
      const accepted = yield* desktop.confirm({
        proposal: decided.id,
        hash: decided.hash,
        request: "yes-1",
        text: mine,
      });
      expect(accepted.results).toMatchObject([{ kind: "project_description", state: "applied" }]);
      expect((yield* about(desktop, payments)).description).toMatchObject({
        text: mine,
        revision: 2,
        by: expect.stringMatching(/^human:yes-1/),
      });

      expect(
        yield* confirming(manager, "p-3-stale", cleared.id, cleared.hash, "Mine."),
      ).toMatchObject({ refused: "operator_only" });

      yield* desktop.decline({ proposal: dropped.id, hash: dropped.hash, request: "no-1" });
      expect((yield* about(desktop, payments)).description?.text).toBe(mine);

      expect(yield* confirming(desktop, "yes-2", cleared.id, cleared.hash, "")).toMatchObject({
        refused: "stale_base",
      });
      expect((yield* about(desktop, payments)).description).toMatchObject({
        text: mine,
        revision: 2,
      });
      expect((yield* about(desktop, payments)).proposals).toMatchObject([{ id: cleared.id }]);

      const fresh = yield* propose("p-5", "Refunds settle twice.", 2);
      yield* desktop.confirm({ proposal: fresh.id, hash: fresh.hash, request: "yes-3", text: "" });
      expect((yield* about(desktop, payments)).description).toMatchObject({
        text: "",
        revision: 3,
      });
    }),
  ));

test("the board says when a description changed, and its reads and the CLI say what it is", () =>
  proves(
    "collie-describe-read-",
    (world) =>
      Effect.gen(function* () {
        const operator = yield* connect(world.state);
        yield* operator.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        const [made] = yield* operator.act({
          actions: [{ kind: "project_create" as const, name: "Payments" }],
          request: "project-1",
        });
        const payments = made?.project ?? "";
        const door = yield* frontDoor(socketOf(world.state));
        const entry = Effect.gen(function* () {
          const board = yield* door.boardFresh();
          return board._tag === "Snapshot"
            ? Option.getOrUndefined(
                Arr.findFirst(board.projects ?? [], (one) => one.id === payments),
              )
            : undefined;
        });
        expect(yield* entry).not.toHaveProperty("described_at");

        const text = "# Payments\n\nRefunds settle once, through the ledger.";
        const path = `${world.home}/payments.md`;
        yield* (yield* FileSystem.FileSystem).writeFileString(path, text);
        const scripted = yield* collie(world, [
          "project",
          "describe",
          "--project",
          payments,
          "--file",
          path,
        ]);
        expect(scripted.envelope.ok).toBe(false);
        expect(scripted.envelope.error?.message).toContain("collie_propose");

        const typed = yield* collieAtTerminal(world, [
          "project",
          "describe",
          "--project",
          payments,
          "--file",
          path,
        ]);
        expect(typed.exit).toBe(0);
        const shown = yield* collie(world, ["project", "show", "--project", payments]);
        expect(shown.envelope.data).toMatchObject({
          project: payments,
          description: { text, revision: 1, by: expect.stringMatching(/^human:/) },
        });
        const { at } = (yield* Schema.decodeUnknownEffect(
          Schema.Struct({ description: Schema.Struct({ at: Schema.String }) }),
        )(shown.envelope.data)).description;

        const listed = yield* entry;
        expect(listed?.described_at).toBe(at);
        expect(listed).toEqual({
          installation: expect.any(String),
          id: payments,
          name: "Payments",
          starred: false,
          archived: false,
          tasks: 0,
          needs: 0,
          release: "manual",
          described_at: at,
          grants: {
            start: "own",
            follow_up: "own",
            heal: "own",
            answer: "own",
            past_usage: "own",
            merge_shared: "own",
            locked: ["merge_default", "release", "stage"],
          },
        });

        const read = yield* door.read({ tool: "collie_project", input: { project: payments } });
        expect(read).toContain("Refunds settle once, through the ledger.");
        expect(read).toContain("revision 1");
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    [],
  ));

describe("a Project another Machine keeps", () => {
  let held: Scope.Closeable;
  let first: Side;
  let payments: string;

  beforeAll(
    () =>
      runEffect(
        Effect.gen(function* () {
          held = yield* Scope.make();
          yield* twoMachines(
            "collie-describe-away-",
            (one, second) =>
              Effect.gen(function* () {
                first = one;
                yield* first.lists([second]);
                // WARNING: a command that reaches the far Machine is what pairs the two.
                expect((yield* first.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
                const far = yield* connect(second.world.state);
                yield* far.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
                const [made] = yield* far.act({
                  actions: [{ kind: "project_create" as const, name: "Payments" }],
                  request: "project-1",
                });
                payments = made?.project ?? "";
                yield* far.act(described("Refunds settle once.", "d-1", payments));
              }),
            [],
          ).pipe(Scope.provide(held));
        }),
      ),
    // WARNING: two hosts starting on a loaded machine is readiness, not the read under test.
    120_000,
  );

  afterAll(() => runEffect(Scope.close(held, Exit.void)));

  test("an agent on one Machine reads its description", () =>
    runEffect(
      Effect.gen(function* () {
        const door = yield* frontDoor(socketOf(first.world.state));
        const away = yield* door.read({
          tool: "collie_project",
          input: { project: `second:${payments}` },
        });
        expect(away).toContain("Refunds settle once.");
        expect(away).toContain("revision 1");
      }),
    ));
});
