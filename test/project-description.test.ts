import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { FileSystem } from "effect";
import { connect, frontDoor, socketOf } from "../src/host";
import { stopHost } from "./support/host";
import { collie, collieAtTerminal, proves } from "./support/world";
import { Schema } from "effect";

const Proposed = Schema.Struct({
  proposal: Schema.Struct({ id: Schema.String, hash: Schema.String }),
});

const described = (text: string, request: string, project: string, base?: number) => ({
  actions: [
    base === undefined
      ? { kind: "project_describe" as const, project, text }
      : { kind: "project_describe" as const, project, text, base },
  ],
  request,
});

test("only a door that speaks for the human writes a Project's description, a revision at a time", () =>
  proves(
    "collie-describe-",
    (world) =>
      Effect.gen(function* () {
        const operator = yield* connect(world.state);
        yield* operator.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        const told = yield* connect(world.state);
        yield* told.declare({
          frontDoor: "chat",
          conversation: "flock@mk-pc",
          said: "describe it",
        });
        const manager = yield* connect(world.state);
        yield* manager.declare({ frontDoor: "chat" });
        // WARNING: undeclared, as an agent's shell or a script reaches the host.
        const agent = yield* connect(world.state);

        const [made] = yield* operator.act({
          actions: [{ kind: "project_create" as const, name: "Payments" }],
          request: "project-1",
        });
        const payments = made?.project ?? "";

        const [first] = yield* operator.act(described("Refunds settle once.", "d-1", payments));
        expect(first).toMatchObject({ state: "applied" });
        expect((yield* operator.projectAbout({ project: payments })).description).toMatchObject({
          text: "Refunds settle once.",
          revision: 1,
          by: "human",
        });

        const [second] = yield* told.act(
          described("Refunds settle once, by bank transfer.", "d-2", payments, 1),
        );
        expect(second).toMatchObject({ state: "applied" });
        expect((yield* operator.projectAbout({ project: payments })).description).toMatchObject({
          text: "Refunds settle once, by bank transfer.",
          revision: 2,
          by: "chat",
        });

        for (const [door, request] of [
          [manager, "d-3"],
          [agent, "d-4"],
        ] as const) {
          const [refused] = yield* door.act(described("Ship it all.", request, payments));
          expect(refused?.state).toBe("failed");
          expect(refused?.note).toContain("collie_propose");
          expect(refused?.note).toContain("project_description");
        }

        const [stale] = yield* operator.act(described("My older edit.", "d-5", payments, 1));
        expect(stale?.state).toBe("failed");
        const kept = (yield* operator.projectAbout({ project: payments })).description;
        expect(kept).toMatchObject({
          text: "Refunds settle once, by bank transfer.",
          revision: 2,
        });
        expect(stale?.note).toContain("revision 2");
        expect(stale?.note).toContain("written by chat");
        expect(stale?.note).toContain(kept?.at ?? "no time");

        const [long] = yield* operator.act(described(Str.repeat("x", 32_001), "d-6", payments));
        expect(long?.state).toBe("failed");
        expect(long?.note).toContain("32001");
        expect((yield* operator.projectAbout({ project: payments })).description?.revision).toBe(2);

        const [cleared] = yield* operator.act(described("", "d-7", payments));
        expect(cleared).toMatchObject({ state: "applied" });
        expect((yield* operator.projectAbout({ project: payments })).description).toMatchObject({
          text: "",
          revision: 3,
        });
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    [],
  ));

test("an agent's description is a proposal the human accepts in their own words, declines, or finds stale", () =>
  proves(
    "collie-describe-proposal-",
    (world) =>
      Effect.gen(function* () {
        const operator = yield* connect(world.state);
        yield* operator.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        const manager = yield* connect(world.state);
        yield* manager.declare({ frontDoor: "chat" });
        // WARNING: undeclared, as an agent's shell or a script reaches the host.
        const agent = yield* connect(world.state);
        const [made] = yield* operator.act({
          actions: [{ kind: "project_create" as const, name: "Payments" }],
          request: "project-1",
        });
        const payments = made?.project ?? "";
        yield* operator.act(described("Refunds settle once.", "d-1", payments));
        const about = () => operator.projectAbout({ project: payments });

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
        const decided = yield* propose("p-1", "Refunds settle once; Finance decides.", 1);
        const dropped = yield* propose("p-2", "Refunds never settle.", 1);
        const late = yield* propose("p-3", "Refunds settle twice.", 1);
        expect((yield* about()).description?.text).toBe("Refunds settle once.");
        expect((yield* about()).proposals).toMatchObject([
          {
            id: decided.id,
            text: "Refunds settle once; Finance decides.",
            base: 1,
            rationale: "Why p-1",
          },
          { id: dropped.id },
          { id: late.id },
        ]);

        const bundled = yield* manager.propose({
          herd: null,
          interpretation: "two at once",
          actions: [
            { kind: "project_description", project: payments, text: "x", base: 1 },
            { kind: "cleanup" },
          ],
          request: "p-4",
        });
        expect(bundled.ok).toBe(false);

        const own = yield* agent
          .confirm({ proposal: decided.id, hash: decided.hash, request: "agent-yes" })
          .pipe(Effect.flip);
        expect(own).toMatchObject({ _tag: "ProposalRefused", refused: "operator_only" });
        expect((yield* about()).description?.revision).toBe(1);

        const mine = "Refunds settle once; Finance decides over 500 EUR.";
        const accepted = yield* operator.confirm({
          proposal: decided.id,
          hash: decided.hash,
          request: "yes-1",
          text: mine,
        });
        expect(accepted.results).toMatchObject([{ kind: "project_description", state: "applied" }]);
        expect((yield* about()).description).toMatchObject({
          text: mine,
          revision: 2,
          by: "human",
        });

        yield* operator.decline({ proposal: dropped.id, hash: dropped.hash, request: "no-1" });
        expect((yield* about()).description?.text).toBe(mine);

        const stale = yield* operator
          .confirm({ proposal: late.id, hash: late.hash, request: "yes-2" })
          .pipe(Effect.flip);
        expect(stale).toMatchObject({ _tag: "ProposalRefused", refused: "stale_base" });
        expect((yield* about()).description).toMatchObject({ text: mine, revision: 2 });
        expect((yield* about()).proposals).toMatchObject([{ id: late.id }]);
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    [],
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
        expect(Bun.inspect(listed)).not.toContain(text);

        const read = yield* door.read({ tool: "collie_project", input: { project: payments } });
        expect(read).toContain("Refunds settle once, through the ledger.");
        expect(read).toContain("revision 1");
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    [],
  ));
