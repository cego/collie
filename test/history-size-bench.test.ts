import { expect, test } from "bun:test";
import { Effect, FileSystem, Schedule } from "effect";
import * as Arr from "effect/Array";
import { connect } from "../src/host";
import { boardNow, cloneHistory, mismatches, seedLive } from "../bench/history-size/seed";
import { filledSinceStart } from "../bench/record-open/guards";
import { root, stopHost } from "./support/host";
import { proves } from "./support/world";

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

test("the cards the bench expects over 20 Live Tasks and 50 History Runs are the board its host publishes", () =>
  proves(
    "collie-history-size-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.copyFile(
          `${root}bench/history-size/workflows/bench-live.workflow.ts`,
          `${world.user}/bench-live.workflow.ts`,
        );
        const client = yield* connect(world.state);
        const seeded = yield* seedLive({
          client,
          core,
          state: world.state,
          project: world.project,
          queue: `${world.home}/outputs.json`,
        });
        yield* stopHost(world.state);
        expect(cloneHistory(world.state, seeded.template, 50, -MONTH_MS)).toBe(50);
        yield* fs.remove(`${world.state}/host.log`);
        const restarted = yield* connect(world.state);
        yield* fs.readFileString(`${world.state}/host.log`).pipe(
          Effect.orElseSucceed(() => ""),
          Effect.repeat({ until: filledSinceStart, schedule: Schedule.spaced("20 millis") }),
          Effect.timeout("30 seconds"),
        );
        const faces = yield* boardNow(world.state);
        expect(mismatches(seeded.live, faces)).toEqual([]);
        expect(Arr.filter(faces, (face) => face.narratives !== undefined)).toEqual([]);
        const views = yield* restarted.runs({ _tag: "live" });
        expect(views.length).toBe(20);
        expect(Arr.filter(views, (view) => view.status.status === "complete").length).toBe(10);
      }),
    [],
  ));
