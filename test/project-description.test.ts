import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { FileSystem } from "effect";
import { connect, frontDoor, socketOf } from "../src/host";
import { readEnv } from "../src/env";
import type { PluginEnv } from "../src/env";
import type { Actor } from "../src/proposals";
import { projectAbout } from "../src/proposals";
import type { Records } from "../src/records";
import type { PlatformServices } from "../src/platform";
import { newProject, writeProject } from "../src/project";
import { carryOut, carryOutAsked, declineEscalation } from "../src/run-actions";
import { request as request_ } from "../src/operations";
import { recordsAt } from "./support/records";
import { twoMachines } from "./support/peers";
import { runEffect } from "./support/effect";
import { stopHost } from "./support/host";
import { collie, collieAtTerminal, proves } from "./support/world";
import { Schema } from "effect";

const described = (text: string, request: string, project: string, base?: number) => ({
  actions: [
    base === undefined
      ? { kind: "project_describe" as const, project, text }
      : { kind: "project_describe" as const, project, text, base },
  ],
  request,
});

const door =
  (origin: Actor["origin"], voice: Omit<Actor, "origin" | "requestId"> = {}) =>
  (requestId: string) => {
    const actor: Actor = { origin, requestId, ...voice };
    return actor;
  };
const desktop = door("desktop", { from: { client: "mk-pc" } });
const told = door("chat", { conversation: "flock@mk-pc", said: "describe it" });
const manager = door("chat", { conversation: "payments@vm-mk" });
const agent = door("agent");
const HERD = "herd-1";

const inState = <A, E>(
  body: (env: PluginEnv, project: string) => Effect.Effect<A, E, Records | PlatformServices>,
) =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-describe-" });
      const env = readEnv({ ...process.env, COLLIE_STATE_DIR: stateDir, COLLIE_CWD: stateDir });
      return yield* Effect.gen(function* () {
        const project = yield* writeProject(yield* newProject({ name: "Payments" }));
        return yield* body(env, project.id);
      }).pipe(Effect.provide(recordsAt(stateDir)));
    }).pipe(Effect.scoped),
  );

const write = (env: PluginEnv, by: Actor, project: string, text: string, base?: number) =>
  Effect.map(
    carryOutAsked(
      env,
      [
        base === undefined
          ? { kind: "project_describe", project, text }
          : { kind: "project_describe", project, text, base },
      ],
      by,
    ),
    ([one]) => one,
  );
const about = (project: string) => Effect.map(projectAbout(project), (found) => found!);

test("only a door that speaks for the human writes a Project's description, a revision at a time", () =>
  inState((env, payments) =>
    Effect.gen(function* () {
      expect(yield* write(env, desktop("d-1"), payments, "Refunds settle once.")).toMatchObject({
        state: "applied",
      });
      expect((yield* about(payments)).description).toMatchObject({
        text: "Refunds settle once.",
        revision: 1,
        by: "human",
      });

      expect(
        yield* write(env, told("d-2"), payments, "Refunds settle once, by bank transfer.", 1),
      ).toMatchObject({ state: "applied" });
      const second = (yield* about(payments)).description!;
      expect(second).toMatchObject({ revision: 2, by: "chat" });

      const stale = yield* write(env, desktop("d-3"), payments, "Mine.", 1);
      expect(stale?.state).toBe("failed");
      expect(stale?.note).toContain("revision 2");
      expect(stale?.note).toContain("written by chat");
      expect(stale?.note).toContain(second.at);
      expect((yield* about(payments)).description?.text).toBe(
        "Refunds settle once, by bank transfer.",
      );

      for (const [by, request] of [
        [manager, "d-4"],
        [agent, "d-5"],
      ] as const) {
        const refused = yield* write(env, by(request), payments, "An agent's own words.", 2);
        expect(refused?.state).toBe("failed");
        expect(refused?.note).toContain("collie_propose");
        expect(refused?.note).toContain("project_description");
      }
      expect((yield* about(payments)).description?.revision).toBe(2);

      const long = yield* write(env, desktop("d-6"), payments, Str.repeat("x", 32_001), 2);
      expect(long?.state).toBe("failed");
      expect(long?.note).toContain("32001");
      expect((yield* about(payments)).description?.revision).toBe(2);

      expect(yield* write(env, desktop("d-7"), payments, "", 2)).toMatchObject({
        state: "applied",
      });
      expect((yield* about(payments)).description).toMatchObject({ text: "", revision: 3 });
    }),
  ));

const Proposed = Schema.Struct({
  proposal: Schema.Struct({ id: Schema.String, hash: Schema.String }),
});

test("an agent's description is a proposal the human accepts in their own words, declines, or finds stale", () =>
  inState((env, payments) =>
    Effect.gen(function* () {
      yield* write(env, desktop("d-1"), payments, "Refunds settle once.");
      const propose = (request: string, text: string, base: number) =>
        request_(env, HERD, {
          interpretation: `Why ${request}`,
          actions: [{ kind: "project_description", project: payments, text, base }],
          actor: manager(request),
        }).pipe(
          Effect.tap((said) => Effect.sync(() => expect(said.ok).toBe(true))),
          Effect.flatMap((said) =>
            Schema.decodeUnknownEffect(Proposed)(said.ok ? said.data : undefined),
          ),
          Effect.map((said) => said.proposal),
        );
      const confirming = (id: string, hash: string, by: Actor, text?: string) =>
        carryOut(env, id, hash, by, false, text).pipe(Effect.flip);
      const decided = yield* propose("p-1", "Refunds settle once; Finance decides.", 1);
      const dropped = yield* propose("p-2", "Refunds never settle.", 1);
      const cleared = yield* propose("p-3", "Refunds settle twice.", 1);
      expect((yield* about(payments)).description?.text).toBe("Refunds settle once.");
      expect((yield* about(payments)).proposals).toMatchObject([
        {
          id: decided.id,
          text: "Refunds settle once; Finance decides.",
          base: 1,
          rationale: "Why p-1",
        },
        { id: dropped.id },
        { id: cleared.id },
      ]);

      const bundled = yield* request_(env, HERD, {
        interpretation: "two at once",
        actions: [
          { kind: "project_description", project: payments, text: "x", base: 1 },
          { kind: "project_star", project: payments },
        ],
        actor: manager("p-4"),
      });
      expect(bundled.ok).toBe(false);

      expect(yield* confirming(decided.id, decided.hash, manager("p-1-yes"))).toMatchObject({
        refused: "operator_only",
      });
      expect((yield* about(payments)).description?.revision).toBe(1);

      expect(
        yield* confirming(decided.id, decided.hash, desktop("yes-0"), Str.repeat("x", 32_001)),
      ).toMatchObject({ refused: "too_long" });
      const mine = "Refunds settle once; Finance decides over 500 EUR.";
      const accepted = yield* carryOut(
        env,
        decided.id,
        decided.hash,
        desktop("yes-1"),
        false,
        mine,
      );
      expect(accepted.results).toMatchObject([{ kind: "project_description", state: "applied" }]);
      expect((yield* about(payments)).description).toMatchObject({
        text: mine,
        revision: 2,
        by: "human",
      });

      yield* declineEscalation(HERD, dropped.id, desktop("no-1"));
      expect((yield* about(payments)).description?.text).toBe(mine);

      expect(yield* confirming(cleared.id, cleared.hash, desktop("yes-2"), "")).toMatchObject({
        refused: "stale_base",
      });
      expect((yield* about(payments)).description).toMatchObject({ text: mine, revision: 2 });
      expect((yield* about(payments)).proposals).toMatchObject([{ id: cleared.id }]);

      const fresh = yield* propose("p-5", "Refunds settle twice.", 2);
      yield* carryOut(env, fresh.id, fresh.hash, desktop("yes-3"), false, "");
      expect((yield* about(payments)).description).toMatchObject({ text: "", revision: 3 });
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
          description: { text, revision: 1, by: "human" },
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
          described_at: at,
        });

        const read = yield* door.read({ tool: "collie_project", input: { project: payments } });
        expect(read).toContain("Refunds settle once, through the ledger.");
        expect(read).toContain("revision 1");
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    [],
  ));

test("an agent on one Machine reads the description of a Project another Machine keeps", () =>
  runEffect(
    twoMachines(
      "collie-describe-away-",
      (first, second) =>
        Effect.gen(function* () {
          yield* first.lists([second]);
          // WARNING: a command that reaches the far Machine is what pairs the two.
          expect((yield* first.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
          const far = yield* connect(second.world.state);
          yield* far.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
          const [made] = yield* far.act({
            actions: [{ kind: "project_create" as const, name: "Payments" }],
            request: "project-1",
          });
          const payments = made?.project ?? "";
          yield* far.act(described("Refunds settle once.", "d-1", payments));

          const door = yield* frontDoor(socketOf(first.world.state));
          const away = yield* door.read({
            tool: "collie_project",
            input: { project: `second:${payments}` },
          });
          expect(away).toContain("Refunds settle once.");
          expect(away).toContain("revision 1");
        }).pipe(Effect.orDie),
      [],
    ),
  ));
