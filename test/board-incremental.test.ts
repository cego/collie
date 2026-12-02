import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Option, Schema, Stream } from "effect";
import type { BoardMessage, TaskView } from "../src/board-model";
import { countsIn } from "../src/costs";
import { currentEnv } from "../src/env";
import { Herdr } from "../src/herdr";
import { connect, frontDoor, socketOf } from "../src/host";
import { until } from "./support/host";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const following = Effect.fn("Incremental.following")(function* (state: string) {
  const door = yield* frontDoor(socketOf(state)).pipe(Effect.orDie);
  const board = new Map<string, TaskView>();
  yield* door.board().pipe(
    Stream.runForEach((message: BoardMessage) =>
      Effect.sync(() => {
        if (message._tag === "Snapshot") {
          board.clear();
          for (const task of message.tasks) {
            board.set(task.id, task);
          }
        } else if (message._tag === "Upsert") {
          board.set(message.task.id, message.task);
        } else if (message._tag === "Remove") {
          board.delete(message.id);
        }
      }),
    ),
    Effect.forkScoped,
  );
  return (run: string) =>
    Option.getOrUndefined(Arr.findFirst([...board.values()], (card) => card.runs.includes(run)));
});

const counting = (world: World) => {
  const extra = { COLLIE_COSTS_FILE: `${world.home}/costs.json` };
  const derivations = Effect.sync(
    () => countsIn(`${extra.COLLIE_COSTS_FILE}.counts`)().derivations,
  );
  // WARNING: settled once a second passes with no card derived.
  const settled = Effect.gen(function* () {
    let last = -1;
    for (let tries = 0; tries < 40; tries++) {
      const now = yield* derivations;
      if (now === last) {
        return now;
      }
      last = now;
      yield* Effect.sleep("1 second");
    }
    return yield* Effect.die(new Error("cards were still being derived after 40 s"));
  });
  const start = (args: ReadonlyArray<string>) =>
    collie(world, ["run", "start", ...args], extra).pipe(
      Effect.flatMap(({ envelope }) =>
        Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String }))(envelope.data),
      ),
      Effect.map(({ runId }) => runId),
      Effect.orDie,
    );
  return { derivations, settled, start };
};

test("one agent's turn ending derives that Task's card alone, and a quiet host derives nothing", () =>
  proves(
    "collie-incremental-turn-",
    (world, core) =>
      Effect.gen(function* () {
        const { derivations, settled, start } = counting(world);
        const reviewing = () =>
          start([
            "agent",
            "--input",
            "target=worktree",
            "--input",
            `cwd=${world.project}`,
            "--input",
            "skip=false",
          ]);
        const first = yield* reviewing();
        const second = yield* reviewing();
        const cardOf = yield* following(world.state);
        yield* until(
          () => Effect.sync(() => [cardOf(first), cardOf(second)]),
          (cards) => Arr.every(cards, (card) => (card?.agents.length ?? 0) > 0),
        );
        const env = yield* currentEnv.pipe(Effect.orDie);
        for (const agent of yield* new Herdr(env).agentList().pipe(Effect.orDie)) {
          yield* core.report(agent.name, "working");
        }
        yield* until(
          () => Effect.sync(() => [cardOf(first), cardOf(second)]),
          (cards) => Arr.every(cards, (card) => card?.agents[0]?.status === "working"),
        );
        const quiet = yield* settled;
        yield* Effect.sleep("6 seconds");
        expect(yield* derivations).toBe(quiet);

        yield* core.report(cardOf(first)!.agents[0]!.name, "idle");
        yield* until(
          () => Effect.sync(() => cardOf(first)?.agents[0]?.status),
          (status) => status === "idle",
        );
        expect((yield* settled) - quiet).toBe(1);
      }),
    ["agent.workflow.ts", "notes.md"],
  ));

test("a Run falling asleep in its engine moves its card and is told to who watches it, with nothing else written", () =>
  proves(
    "collie-incremental-engine-",
    (world) =>
      Effect.gen(function* () {
        const { settled, start } = counting(world);
        const gate = `${world.home}/gate`;
        const napping = yield* start(["naps", "--input", `gate=${gate}`]);
        const cardOf = yield* following(world.state);
        const client = yield* connect(world.state).pipe(Effect.orDie);
        const seen: Array<string> = [];
        yield* client.watch({ runId: napping }).pipe(
          Stream.runForEach((view) =>
            Effect.sync(() => void seen.push(view?.status.status ?? "gone")),
          ),
          Effect.forkScoped,
        );
        yield* until(
          () => Effect.succeed(seen),
          (said) => said.length > 0 && !said.includes("suspended"),
        );
        yield* settled;
        yield* (yield* FileSystem.FileSystem).writeFileString(gate, "").pipe(Effect.orDie);
        yield* until(
          () => Effect.sync(() => cardOf(napping)?.flow?.current?.said ?? ""),
          Str.startsWith("Wakes at"),
        );
        yield* until(
          () => Effect.succeed(seen),
          (said) => said.at(-1) === "suspended",
        );
      }),
    ["naps.workflow.ts"],
  ));
