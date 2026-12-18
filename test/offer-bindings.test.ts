import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import * as Rec from "effect/Record";
import { Effect, Schema } from "effect";
import * as Option from "effect/Option";
import { connect, frontDoor, socketOf } from "../src/host";
import type { HostClient } from "../src/host";
import { stopHost, until } from "./support/host";
import { proves, save } from "./support/world";
import type { World } from "./support/world";

const MR = "https://gitlab.example.com/group/app/-/merge_requests/7";

const drawn = Schema.decodeUnknownEffect(
  Schema.Struct({
    properties: Schema.Record(Schema.String, Schema.Unknown),
    required: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
);
const startedWith = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const projectOf = Effect.fn("OfferBindingsTest.project")(function* (world: World) {
  const project = `${world.project}/work`;
  yield* save(`${project}/.collie/workflows`, [
    "hands-over.workflow.ts",
    "ship-target.workflow.ts",
    "merges-by-action.workflow.ts",
  ]);
  return project;
});

const finished = Effect.fn("OfferBindingsTest.finished")(function* (
  client: HostClient,
  project: string,
  id = "hands-over",
) {
  const started = yield* client.start({
    project,
    id,
    request: "req-1",
    input: { mr: MR },
  });
  yield* until(
    () => client.run({ runId: started.runId }),
    (view) => view?.status.status === "complete",
  );
  return started.runId;
});

test("Merge and Release say what they ship, ask only for a human's option, and start with what they bind", () =>
  proves(
    "collie-offer-bindings-",
    (world) =>
      Effect.gen(function* () {
        const project = yield* projectOf(world);
        const client = yield* connect(world.state).pipe(Effect.orDie);
        const runId = yield* finished(client, project).pipe(Effect.orDie);

        const offers = yield* client.offers({ runId }).pipe(Effect.orDie);
        expect(Arr.map(offers, (one) => [one.id, one.title, one.ships, one.confirm])).toEqual([
          ["release", "Release", "release", "Merges it, tags it and deploys the tag."],
          ["merge", "Merge", "merge", "Merges it and stops: nothing is tagged or deployed."],
        ]);
        for (const offer of offers) {
          expect(Rec.keys((yield* drawn(offer.arguments)).properties)).toEqual(["notify"]);
        }

        const started = yield* client
          .invoke({ runId, offer: "merge", input: { notify: false }, request: "act-1" })
          .pipe(Effect.orDie);
        const done = yield* until(
          () => client.run({ runId: started.runId }).pipe(Effect.orDie),
          (view) => view?.status.status === "complete",
        );
        expect(done?.parent).toBe(runId);
        expect(done?.status.status).toBe("complete");
        const value = done?.status.status === "complete" ? done.status.value : null;
        expect(yield* startedWith(value)).toEqual({ mr: MR, notify: false, ship: "merge" });
        yield* stopHost(world.state);
      }),
    [],
  ));

test("an action draws neither the arguments it binds nor its target's internal inputs, and starts with what it binds", () =>
  proves(
    "collie-offer-action-bindings-",
    (world) =>
      Effect.gen(function* () {
        const project = yield* projectOf(world);
        const client = yield* connect(world.state).pipe(Effect.orDie);
        const runId = yield* finished(client, project, "merges-by-action").pipe(Effect.orDie);

        const [merge] = yield* client.offers({ runId }).pipe(Effect.orDie);
        const drawnAs = yield* drawn(merge?.arguments);
        expect(Rec.keys(drawnAs.properties)).toEqual(["notify"]);
        expect(drawnAs.required ?? []).toEqual([]);

        const started = yield* client
          .invoke({ runId, offer: "merge", input: {}, request: "act-1" })
          .pipe(Effect.orDie);
        const done = yield* until(
          () => client.run({ runId: started.runId }).pipe(Effect.orDie),
          (view) => view?.status.status === "complete",
        );
        const value = done?.status.status === "complete" ? done.status.value : null;
        expect(yield* startedWith(value)).toEqual({ mr: MR, ship: "merge" });
        yield* stopHost(world.state);
      }),
    [],
  ));

test("an offer refuses a value for what it binds or for an internal input, and starts nothing", () =>
  proves(
    "collie-offer-internal-",
    (world) =>
      Effect.gen(function* () {
        const project = yield* projectOf(world);
        const client = yield* connect(world.state).pipe(Effect.orDie);
        const runId = yield* finished(client, project).pipe(Effect.orDie);

        for (const [input, named, request] of [
          [{ ship: "release" }, "ship", "act-1"],
          [{ merge_only: true }, "merge_only", "act-2"],
          [{ together: [MR] }, "together", "act-3"],
          [{ head: "abc123" }, "head", "act-4"],
        ] as const) {
          const refused = yield* client
            .invoke({ runId, offer: "merge", input, request })
            .pipe(Effect.flip, Effect.orDie);
          expect("reason" in refused ? refused.reason : String(refused)).toContain(`"${named}"`);
        }
        expect((yield* client.runs({ _tag: "live" }).pipe(Effect.orDie)).length).toBe(1);
        yield* stopHost(world.state);
      }),
    [],
  ));

test("Release takes the head the human reviewed by the invoke's own field, and starts with it bound", () =>
  proves(
    "collie-offer-head-",
    (world) =>
      Effect.gen(function* () {
        const project = yield* projectOf(world);
        const client = yield* connect(world.state).pipe(Effect.orDie);
        yield* client.declare({ frontDoor: "cli-tty" }).pipe(Effect.orDie);
        const runId = yield* finished(client, project).pipe(Effect.orDie);

        const started = yield* client
          .invoke({ runId, offer: "release", input: {}, head: "abc123", request: "act-1" })
          .pipe(Effect.orDie);
        const done = yield* until(
          () => client.run({ runId: started.runId }).pipe(Effect.orDie),
          (view) => view?.status.status === "complete",
        );
        const value = done?.status.status === "complete" ? done.status.value : null;
        expect(yield* startedWith(value)).toEqual({ mr: MR, ship: "release", head: "abc123" });
        yield* stopHost(world.state);
      }),
    [],
  ));

test("what a project can start leaves out the inputs only another workflow's orchestration sets", () =>
  proves(
    "collie-startable-internal-",
    (world) =>
      Effect.gen(function* () {
        yield* projectOf(world);
        yield* connect(world.state);
        const door = yield* frontDoor(socketOf(world.state));
        yield* door.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        const startable = yield* door.workflows({ project: `${world.project}/work` });
        const target = Option.getOrUndefined(
          Arr.findFirst(startable, (one) => one.id === "ship-target"),
        );
        expect(Arr.map(target?.inputs ?? [], (one) => one.name)).toEqual(["mr", "ship", "notify"]);
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    [],
  ));
