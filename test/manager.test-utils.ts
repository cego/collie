import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { Effect, FileSystem, Schema, Stream, SubscriptionRef } from "effect";
import type { Action } from "../src/actions";
import type { ProjectView } from "../src/board-model";
import { frontDoor, socketOf } from "../src/host";
import { read as readNews } from "../src/news";
import type { FakeHc } from "./support/fake-hc";
import { until } from "./support/host";
import type { World } from "./support/world";

const Sent = Schema.fromJsonString(
  Schema.Struct({
    cmd: Schema.String,
    params: Schema.optionalKey(
      Schema.Struct({
        name: Schema.optionalKey(Schema.String),
        terminal: Schema.optionalKey(Schema.String),
        text: Schema.optionalKey(Schema.String),
        labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        argv: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  }),
);

export const hostEnvOf = (world: World, core: FakeHc) => ({
  HC_SOCKET: core.socketPath,
  HERDR_SOCKET_PATH: `${world.home}/herdr.sock`,
});

export const calls = (core: FakeHc) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(core.logPath).pipe(Effect.orElseSucceed(() => ""));
    return Arr.filterMap(Str.split(text, "\n"), (line) => Schema.decodeResult(Sent)(line));
  });

export const sendsTo = (core: FakeHc, terminal: string) =>
  Effect.map(calls(core), (all) =>
    Arr.flatMap(all, (call) =>
      call.cmd === "terminal.send" && call.params?.terminal === terminal
        ? [call.params.text ?? ""]
        : [],
    ),
  );

export const act = (world: World, action: Action, request: string) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    const [done] = yield* door.act({ actions: [action], request });
    return done;
  });

export const receipts = (world: World, conversation: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const herds = yield* fs
      .readDirectory(`${world.state}/herd`)
      .pipe(Effect.orElseSucceed(() => Arr.empty<string>()));
    const lines = Arr.flatten(
      yield* Effect.forEach(herds, (herd) => readNews(`${world.state}/herd/${herd}/news.jsonl`)),
    );
    return Arr.flatMap(lines, (line) =>
      (line.kind === "read" || line.kind === "uncertain") && line.conversation === conversation
        ? [[line.kind, line.key] as const]
        : [],
    );
  });

export const projectsDrawn = (world: World) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    const drawn = yield* SubscriptionRef.make<ReadonlyArray<ProjectView>>([]);
    yield* door.board().pipe(
      Stream.runForEach((message) =>
        message._tag === "Snapshot" || message._tag === "Projects"
          ? SubscriptionRef.set(drawn, message.projects ?? [])
          : Effect.void,
      ),
      Effect.forkScoped,
    );
    return (wanted: (project: ProjectView | undefined) => boolean, id: string) =>
      until(
        () =>
          Effect.map(SubscriptionRef.get(drawn), (all) =>
            Option.getOrUndefined(Arr.findFirst(all, (one) => one.id === id)),
          ),
        wanted,
      );
  });
