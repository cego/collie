import { expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as EntityAddress from "effect/cluster/EntityAddress";
import * as EntityId from "effect/cluster/EntityId";
import * as EntityType from "effect/cluster/EntityType";
import * as MessageStorage from "effect/cluster/MessageStorage";
import * as ShardId from "effect/cluster/ShardId";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { EngineTouches, engineTouchesLayer, touching } from "../src/engine-touches";

const sqlite = SqliteClient.layer({ filename: ":memory:" }).pipe(Layer.provide(Reactivity.layer));

test("clearing one engine address moves only that Run's engine state", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const touches = yield* EngineTouches;
      const heard: Array<string | null> = [];
      touches.heard((execution) => heard.push(execution));
      const storage = touching(MessageStorage.noop, yield* SqlClient.SqlClient, touches);
      const before = touches.of("other");
      yield* storage.clearAddress(
        EntityAddress.make({
          shardId: ShardId.make("default", 1),
          entityType: EntityType.make("Workflow/release"),
          entityId: EntityId.make("cleared"),
        }),
      );
      expect(heard).toEqual(["cleared"]);
      expect(touches.of("other")).toBe(before);
    }).pipe(Effect.provide(Layer.merge(sqlite, engineTouchesLayer))),
  ));
