import { Array as Arr, Effect, FileSystem, Option, Schema, Semaphore, Struct } from "effect";
import { AuditLine } from "./audit";
import { factMoved } from "./costs";

export const Steered = Schema.Struct({
  note: Schema.optional(Schema.String),
  agent: Schema.String,
  // WARNING: delivered means submitted to the harness, never accepted by this queue.
  delivered: Schema.Boolean,
  delivery: Schema.optionalKey(Schema.String),
  detail: Schema.String,
  queued: Schema.optionalKey(Schema.Boolean),
  gone: Schema.optionalKey(Schema.Boolean),
  finished: Schema.optionalKey(Schema.Boolean),
  workflowNotice: Schema.optionalKey(Schema.String),
  observed: Schema.optionalKey(Schema.Boolean),
  how: Schema.optionalKey(Schema.String),
  pane: Schema.optionalKey(Schema.String),
  kept: Schema.optionalKey(Schema.String),
  redacted: Schema.optionalKey(Schema.Array(Schema.String)),
});

const Queued = Schema.Struct({
  runId: Schema.String,
  request: Schema.String,
  text: Schema.String,
  operation: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String),
  stepNote: Schema.optionalKey(Schema.String),
  actor: Schema.optionalKey(AuditLine.fields.actor.mapFields(Struct.omit(["requestId"]))),
  workflowNotice: Schema.optionalKey(Schema.String),
  result: Schema.NullOr(Steered),
});
export type Queued = typeof Queued.Type;
const json = Schema.fromJsonString(Schema.Array(Queued));
const lock = Semaphore.makeUnsafe(1);

export const readQueue = Effect.fn("DeliveryQueue.read")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = `${dir}/delivery-queue.json`;
  if (!(yield* fs.exists(file))) {
    return [];
  }
  return yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeEffect(json)));
});

export const keepQueued = (dir: string, queued: Queued) =>
  lock.withPermits(1)(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const before = yield* readQueue(dir);
      const old = Option.getOrUndefined(
        Arr.findFirst(before, (one) => one.request === queued.request),
      );
      if (old !== undefined && (old.result !== null || queued.result === null)) {
        return false;
      }
      const next =
        old === undefined
          ? [...before, queued]
          : Arr.map(before, (one) =>
              one.request === queued.request ? { ...one, result: queued.result } : one,
            );
      yield* fs.makeDirectory(dir, { recursive: true });
      const encoded = yield* Schema.encodeEffect(json)(next).pipe(Effect.orDie);
      yield* fs.writeFileString(`${dir}/delivery-queue.json.tmp`, encoded);
      yield* fs.rename(`${dir}/delivery-queue.json.tmp`, `${dir}/delivery-queue.json`);
      if (old === undefined) {
        factMoved("delivery");
      }
      return old === undefined;
    }),
  );

export const cancelQueued = (dir: string, request: string) =>
  lock.withPermits(1)(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const before = yield* readQueue(dir);
      const target = Arr.findFirst(
        before,
        (one) => one.request === request && one.result === null,
      );
      if (Option.isNone(target)) {
        return false;
      }
      const next = Arr.filter(before, (one) => !(one.request === request && one.result === null));
      yield* fs.makeDirectory(dir, { recursive: true });
      const encoded = yield* Schema.encodeEffect(json)(next).pipe(Effect.orDie);
      yield* fs.writeFileString(`${dir}/delivery-queue.json.tmp`, encoded);
      yield* fs.rename(`${dir}/delivery-queue.json.tmp`, `${dir}/delivery-queue.json`);
      factMoved("delivery");
      return true;
    }),
  );
