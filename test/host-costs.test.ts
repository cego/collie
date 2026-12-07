import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { countsIn } from "../src/costs";
import { connect, frontDoor, socketOf } from "../src/host";
import { stringifyJson } from "../src/json";
import { tellHost } from "../src/tell-host";
import { hosted } from "./support/hosted";

const settled = (read: () => ReturnType<ReturnType<typeof countsIn>>) =>
  Effect.gen(function* () {
    let last = "";
    let still = 0;
    while (still < 5) {
      const now = stringifyJson(read());
      still = now === last ? still + 1 : 0;
      last = now;
      yield* Effect.sleep("100 millis");
    }
    return read();
  }).pipe(Effect.timeout("30 seconds"), Effect.orDie);

test("a host started with COLLIE_COSTS_FILE counts exactly the file a front-door read reads, the command a front-door shell spawns and a hook's notice, and another notice as nothing", () =>
  hosted("collie-host-costs-", ({ world }) =>
    Effect.gen(function* () {
      const costs = `${world.state}/costs`;
      yield* connect(world.state, { hostEnv: { COLLIE_COSTS_FILE: costs } });
      const door = yield* frontDoor(socketOf(world.state));
      yield* door.declare({ frontDoor: "desktop", from: { client: "test-desktop" } });
      const notes = `${world.project}/notes.txt`;
      yield* (yield* FileSystem.FileSystem).writeFileString(notes, "abcdef");
      const read = countsIn(`${costs}.counts`);
      const moved = (before: ReturnType<typeof read>, after: ReturnType<typeof read>) => ({
        files_read: after.files_read - before.files_read,
        commands_spawned: after.commands_spawned - before.commands_spawned,
        notice: after.moved_facts.notice - before.moved_facts.notice,
        agent: after.moved_facts.agent - before.moved_facts.agent,
      });
      const across = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const before = yield* settled(read);
          yield* operation;
          return moved(before, yield* settled(read));
        });
      expect(yield* across(door.readFile({ path: notes }))).toEqual({
        files_read: 1,
        commands_spawned: 0,
        notice: 0,
        agent: 0,
      });
      expect(
        (yield* across(door.shell({ request: "shell-1", script: "true" }))).commands_spawned,
      ).toBe(1);
      expect(yield* across(tellHost(world.state, [notes], true))).toEqual({
        files_read: 0,
        commands_spawned: 0,
        notice: 1,
        agent: 0,
      });
      expect(yield* across(tellHost(world.state, [notes]))).toEqual({
        files_read: 0,
        commands_spawned: 0,
        notice: 0,
        agent: 0,
      });
    }),
  ));
