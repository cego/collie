import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { Effect, FileSystem, Option, Schema } from "effect";
import { Artefacts } from "./artefacts";
import { sha256Hex } from "./attachments";
import { actorOf, whoActed } from "./audit";
import type { PlanFileChange, PlanSent } from "./board-model";
import type { Actor } from "./proposals";
import { RunRecords } from "./run-records";
import type { RunFacts } from "./runs";
import { sectionChanges } from "./task-spec";
import { nowIso } from "./time";

const PLAN_SENT = "plan-sent.json";
// WARNING: a plan file past this size is kept by its size and time only, and read as revised without lines.
const COMPARED_BYTES = 64 * 1024;

const KeptFile = Schema.Struct({
  file: Schema.String,
  size: Schema.Int,
  modified: Schema.optionalKey(Schema.Finite),
  digest: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.Int),
});
type KeptFile = typeof KeptFile.Type;

const Sent = Schema.fromJsonString(
  Schema.Struct({
    requests: Schema.Array(Schema.String),
    at: Schema.String,
    by: Schema.Struct({ name: Schema.String, origin: Schema.String }),
    files: Schema.Array(KeptFile),
  }),
);

const planOf = (run: RunFacts) => `${run.dir}/plan`;
const blobOf = (run: RunFacts, digest: string) => `${run.dir}/.artefacts/${digest}`;

const HIDDEN = /^(?:\.|(?:credentials?|secrets?|settings)(?:\.|$))/i;

const planFiles = Effect.fn("PlanSent.files")(function* (run: RunFacts) {
  const fs = yield* FileSystem.FileSystem;
  const names = yield* fs
    .readDirectory(planOf(run), { recursive: true })
    .pipe(Effect.orElseSucceed(() => []));
  const files: Array<{
    file: string;
    size: number;
    modified: number | undefined;
  }> = [];
  for (const file of [...names].sort()) {
    if (Arr.some(Str.split(file, /[\\/]/), (part) => HIDDEN.test(part))) {
      continue;
    }
    const info = yield* fs.stat(`${planOf(run)}/${file}`).pipe(Effect.option);
    if (Option.isSome(info) && info.value.type === "File") {
      files.push({
        file,
        size: Number(info.value.size),
        modified: Option.getOrUndefined(info.value.mtime)?.getTime(),
      });
    }
  }
  return files;
});

const sentOf = (run: RunFacts) =>
  RunRecords.use((records) => records.fact(run.id, PLAN_SENT)).pipe(
    Effect.map((kept) => (kept === null ? Option.none() : Schema.decodeOption(Sent)(kept))),
  );

const kept = Effect.fn("PlanSent.keep")(function* (
  run: RunFacts,
  one: { file: string; size: number; modified: number | undefined },
) {
  if (one.size > COMPARED_BYTES) {
    const large: KeptFile =
      one.modified === undefined
        ? { file: one.file, size: one.size }
        : { file: one.file, size: one.size, modified: one.modified };
    return large;
  }
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(`${planOf(run)}/${one.file}`);
  const digest = sha256Hex(bytes);
  const target = blobOf(run, digest);
  if (!(yield* fs.exists(target))) {
    yield* fs.makeDirectory(`${run.dir}/.artefacts`, { recursive: true });
    const temp = `${target}.${yield* (yield* SecureRandom.SecureRandom).uuidV4()}.tmp`;
    yield* fs.writeFile(temp, bytes);
    yield* fs.rename(temp, target);
  }
  const small: KeptFile = { file: one.file, size: bytes.length, digest };
  return small;
});

export const capturePlan = Effect.fn("PlanSent.capture")(function* (run: RunFacts, by: Actor) {
  const prior = yield* sentOf(run);
  if (Option.exists(prior, (sent) => sent.requests.includes(by.requestId))) {
    return undefined;
  }
  const files = yield* planFiles(run);
  if (files.length === 0) {
    return undefined;
  }
  const at = yield* nowIso;
  const captured: Array<KeptFile> = [];
  for (const one of files) {
    captured.push(yield* kept(run, one));
  }
  const requests = [
    ...Option.match(prior, { onNone: () => [], onSome: (sent) => sent.requests }),
    by.requestId,
  ];
  return {
    requests,
    at,
    by: { name: whoActed(actorOf(by, by.requestId)), origin: by.origin },
    files: captured,
  };
});

export type PlanCapture = NonNullable<Effect.Success<ReturnType<typeof capturePlan>>>;

export const keepPlan = Effect.fn("PlanSent.kept")(function* (run: RunFacts, capture: PlanCapture) {
  const items = (yield* (yield* Artefacts).reconcile(run)).items;
  const files = Arr.map(capture.files, (one) =>
    Option.match(
      Arr.findFirst(
        items,
        (item) =>
          one.digest !== undefined && item.ref === `plan:${one.file}` && item.digest === one.digest,
      ),
      { onNone: () => one, onSome: (item) => ({ ...one, id: item.id, revision: item.revision }) },
    ),
  );
  const sent = yield* Schema.encodeEffect(Sent)({ ...capture, files });
  yield* RunRecords.use((records) => records.put(run.id, PLAN_SENT, sent));
});

const textOf = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(file)).pipe(Effect.option);

export const planSentOf = Effect.fn("PlanSent.read")(function* (run: RunFacts) {
  const sent = yield* sentOf(run);
  if (Option.isNone(sent)) {
    return undefined;
  }
  const now = new Map(Arr.map(yield* planFiles(run), (one) => [one.file, one] as const));
  const revised: Array<PlanFileChange> = [];
  const removed: Array<string> = [];
  for (const one of sent.value.files) {
    const current = now.get(one.file);
    if (current === undefined) {
      removed.push(one.file);
      continue;
    }
    if (one.digest === undefined || current.size > COMPARED_BYTES) {
      if (
        one.digest !== undefined ||
        current.size !== one.size ||
        current.modified !== one.modified
      ) {
        revised.push({ file: one.file, sections: [], truncated: true });
      }
      continue;
    }
    const was = yield* textOf(blobOf(run, one.digest));
    const is = yield* textOf(`${planOf(run)}/${one.file}`);
    if (Option.isNone(was) || Option.isNone(is)) {
      continue;
    }
    const sections = sectionChanges(was.value, is.value);
    if (sections.length > 0) {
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
