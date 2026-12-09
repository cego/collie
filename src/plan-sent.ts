import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, FileSystem, Option, Path, Schema, Semaphore, Stream } from "effect";
import { ATTACHMENT_BYTES } from "./attachments";
import { Artefacts } from "./artefacts";
import { actorOf, whoActed } from "./audit";
import type { PlanFileChange, PlanSent } from "./board-model";
import type { Actor } from "./proposals";
import { RunRecords } from "./run-records";
import type { RunFacts } from "./runs";
import { sectionChanges } from "./task-spec";
import { nowIso } from "./time";

const PLAN_SENT = "plan-sent.json";
// WARNING: a plan file past this size is compared on its first part only, and read as revised with `truncated`.
const COMPARED_BYTES = 256 * 1024;

const KeptFile = Schema.Struct({
  file: Schema.String,
  id: Schema.String,
  revision: Schema.Int,
  digest: Schema.String,
  size: Schema.Int,
});

const Sent = Schema.fromJsonString(
  Schema.Struct({
    requests: Schema.Array(Schema.String),
    at: Schema.String,
    by: Schema.Struct({ name: Schema.String, origin: Schema.String }),
    files: Schema.Array(KeptFile),
  }),
);

const PLAN = "plan:";
const blobOf = (run: RunFacts, digest: string) => `${run.dir}/.artefacts/${digest}`;

const sending = new Map<string, Semaphore.Semaphore>();
export const sendingPlan = (run: string) => {
  const known = sending.get(run);
  if (known !== undefined) {
    return known;
  }
  const made = Semaphore.makeUnsafe(1);
  sending.set(run, made);
  return made;
};

const sentOf = (run: RunFacts) =>
  RunRecords.use((records) => records.fact(run.id, PLAN_SENT)).pipe(
    Effect.map((kept) => (kept === null ? Option.none() : Schema.decodeOption(Sent)(kept))),
  );

export const capturePlan = Effect.fn("PlanSent.capture")(function* (run: RunFacts, by: Actor) {
  const prior = yield* sentOf(run);
  if (Option.exists(prior, (sent) => sent.requests.includes(by.requestId))) {
    return undefined;
  }
  const kept = yield* (yield* Artefacts).observePlan(run);
  if (kept.length === 0) {
    return undefined;
  }
  return {
    requests: [
      ...Option.match(prior, { onNone: () => [], onSome: (sent) => sent.requests }),
      by.requestId,
    ],
    at: yield* nowIso,
    by: { name: whoActed(actorOf(by, by.requestId)), origin: by.origin },
    files: Arr.map(kept, (item) => ({
      file: Str.slice(PLAN.length)(item.ref),
      id: item.id,
      revision: item.revision,
      digest: item.digest,
      size: item.size,
    })),
  };
});

export type PlanCapture = NonNullable<Effect.Success<ReturnType<typeof capturePlan>>>;

export const keepPlan = Effect.fn("PlanSent.kept")(function* (run: RunFacts, capture: PlanCapture) {
  const sent = yield* Schema.encodeEffect(Sent)(capture);
  yield* RunRecords.use((records) => records.put(run.id, PLAN_SENT, sent));
});

const HIDDEN = /^(?:\.|(?:credentials?|secrets?|settings)(?:\.|$))/i;

const currentPlan = Effect.fn("PlanSent.current")(function* (run: RunFacts) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = new Map<string, { real: string; size: number }>();
  const root = `${run.dir}/plan`;
  const base = yield* fs.realPath(root).pipe(Effect.option);
  if (Option.isNone(base)) {
    return files;
  }
  const names = yield* fs
    .readDirectory(root, { recursive: true })
    .pipe(Effect.orElseSucceed(() => []));
  for (const name of [...names].sort()) {
    if (Arr.some(Str.split(name, /[\\/]/), (part) => HIDDEN.test(part))) {
      continue;
    }
    const real = yield* fs.realPath(path.join(root, name)).pipe(Effect.option);
    if (Option.isNone(real) || !Str.startsWith(`${base.value}${path.sep}`)(real.value)) {
      continue;
    }
    const info = yield* fs.stat(real.value).pipe(Effect.option);
    if (Option.isSome(info) && info.value.type === "File") {
      files.set(name, { real: real.value, size: Number(info.value.size) });
    }
  }
  return files;
});

const digestOf = Effect.fn("PlanSent.digest")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const hasher = new Bun.CryptoHasher("sha256");
  yield* fs
    .stream(file, { bytesToRead: ATTACHMENT_BYTES })
    .pipe(Stream.runForEach((chunk) => Effect.sync(() => hasher.update(chunk))));
  return hasher.digest("hex");
});

const textOf = Effect.fn("PlanSent.text")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .stream(file, { bytesToRead: COMPARED_BYTES })
    .pipe(Stream.decodeText(), Stream.mkString);
});

export const planSentOf = Effect.fn("PlanSent.read")(function* (run: RunFacts) {
  const sent = yield* sentOf(run);
  if (Option.isNone(sent)) {
    return undefined;
  }
  const now = yield* currentPlan(run);
  const revised: Array<PlanFileChange> = [];
  const removed: Array<string> = [];
  for (const one of sent.value.files) {
    const current = now.get(one.file);
    if (current === undefined) {
      removed.push(one.file);
      continue;
    }
    const read = yield* Effect.all([
      textOf(blobOf(run, one.digest)),
      textOf(current.real),
      current.size === one.size ? digestOf(current.real) : Effect.succeed(""),
    ]).pipe(Effect.option);
    if (Option.isNone(read) || read.value[2] === one.digest) {
      continue;
    }
    const sections = sectionChanges(read.value[0], read.value[1]);
    if (one.size > COMPARED_BYTES || current.size > COMPARED_BYTES) {
      revised.push({ file: one.file, sections, truncated: true });
    } else if (sections.length > 0) {
      revised.push({ file: one.file, sections });
    }
  }
  const before = new Set(Arr.map(sent.value.files, (one) => one.file));
  const returned: PlanSent = {
    at: sent.value.at,
    by: sent.value.by,
    added: Arr.filter([...now.keys()], (file) => !before.has(file)),
    revised,
    removed,
  };
  return returned;
});
