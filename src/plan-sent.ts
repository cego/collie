import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, Exit, FileSystem, Option, Path, Schema, Semaphore, Stream } from "effect";
import { ATTACHMENT_BYTES } from "./attachments";
import { Artefacts } from "./artefacts";
import { actorOf, readAudit, whoActed } from "./audit";
import type { PlanFileChange, PlanSent } from "./board-model";
import type { Actor } from "./proposals";
import { RunRecords } from "./run-records";
import type { RunFacts } from "./runs";
import { sectionChanges } from "./task-spec";
import { nowIso } from "./time";

const PLAN_SENT = "plan-sent.json";
// WARNING: each further page of the record compares this much more of a plan file; past it, a file reads as revised with `truncated`.
const COMPARED_BYTES = 256 * 1024;
const COMPARED_KEPT = 1024;

const KeptFile = Schema.Struct({
  file: Schema.String,
  id: Schema.String,
  revision: Schema.Int,
  digest: Schema.String,
  size: Schema.Int,
});

const Sent = Schema.fromJsonString(
  Schema.Struct({
    at: Schema.String,
    by: Schema.Struct({ name: Schema.String, origin: Schema.String }),
    files: Schema.Array(KeptFile),
  }),
);

const PLAN = "plan:";
const blobOf = (run: RunFacts, digest: string) => `${run.dir}/.artefacts/${digest}`;

const sending = new Map<string, Semaphore.Semaphore>();
const sendingPlan = (run: string) => {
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

const capturePlan = Effect.fn("PlanSent.capture")(function* (run: RunFacts, by: Actor) {
  const kept = yield* (yield* Artefacts).observePlan(run);
  if (kept.length === 0) {
    return undefined;
  }
  return yield* Schema.encodeEffect(Sent)({
    at: yield* nowIso,
    by: { name: whoActed(actorOf(by, by.requestId)), origin: by.origin },
    files: Arr.map(kept, (item) => ({
      file: Str.slice(PLAN.length)(item.ref),
      id: item.id,
      revision: item.revision,
      digest: item.digest,
      size: item.size,
    })),
  });
});

export const planSent = <A extends { readonly state: string }, E, R>(
  run: RunFacts,
  by: Actor,
  delivery: Effect.Effect<A, E, R>,
) =>
  sendingPlan(run.id).withPermit(
    Effect.gen(function* () {
      const replayed = Arr.some(yield* readAudit(run.dir), (line) => line.request === by.requestId);
      const capture = replayed ? undefined : yield* capturePlan(run, by);
      if (capture === undefined) {
        return yield* delivery;
      }
      const prior = yield* RunRecords.use((records) => records.fact(run.id, PLAN_SENT));
      yield* RunRecords.use((records) => records.put(run.id, PLAN_SENT, capture));
      return yield* delivery.pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) && exit.value.state === "applied"
            ? Effect.void
            : RunRecords.use((records) => records.put(run.id, PLAN_SENT, prior)),
        ),
      );
    }),
  );

const HIDDEN = /^(?:\.|(?:credentials?|secrets?|settings)(?:\.|$))/i;

const currentPlan = Effect.fn("PlanSent.current")(function* (run: RunFacts) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = new Map<string, { real: string; size: number; stamp: string }>();
  const root = `${run.dir}/plan`;
  const [base, home] = yield* Effect.all([fs.realPath(root), fs.realPath(run.dir)]).pipe(
    Effect.option,
    Effect.map(Option.getOrElse(() => ["", ""])),
  );
  if (base === "" || base !== path.join(home, "plan")) {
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
    if (Option.isNone(real) || !Str.startsWith(`${base}${path.sep}`)(real.value)) {
      continue;
    }
    const info = yield* fs.stat(real.value).pipe(Effect.option);
    if (Option.isSome(info) && info.value.type === "File") {
      const size = Number(info.value.size);
      const mtime = Option.getOrUndefined(info.value.mtime)?.getTime() ?? "";
      files.set(name, { real: real.value, size, stamp: `${size}:${mtime}` });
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

const textOf = Effect.fn("PlanSent.text")(function* (file: string, bytes: number) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stream(file, { bytesToRead: bytes }).pipe(Stream.decodeText(), Stream.mkString);
});

const changeOf = Effect.fn("PlanSent.change")(function* (
  run: RunFacts,
  one: typeof KeptFile.Type,
  current: { readonly real: string; readonly size: number },
  bytes: number,
) {
  if (current.size === one.size && (yield* digestOf(current.real)) === one.digest) {
    return null;
  }
  const [before, after] = yield* Effect.all([
    textOf(blobOf(run, one.digest), bytes),
    textOf(current.real, bytes),
  ]);
  const sections = sectionChanges(before, after);
  const change: PlanFileChange | null =
    one.size > bytes || current.size > bytes
      ? { file: one.file, sections, truncated: true }
      : sections.length > 0
        ? { file: one.file, sections }
        : null;
  return change;
});

const compared = new Map<
  string,
  { readonly stamp: string; readonly change: PlanFileChange | null }
>();

export const planSentOf = Effect.fn("PlanSent.read")(function* (run: RunFacts, pages: number) {
  const sent = yield* sentOf(run);
  if (Option.isNone(sent)) {
    return undefined;
  }
  const bytes = COMPARED_BYTES * Math.max(1, pages);
  const now = yield* currentPlan(run);
  const revised: Array<PlanFileChange> = [];
  const removed: Array<string> = [];
  for (const one of sent.value.files) {
    const current = now.get(one.file);
    if (current === undefined) {
      removed.push(one.file);
      continue;
    }
    const key = `${run.id}\0${one.file}`;
    const stamp = `${one.digest}:${current.stamp}:${bytes}`;
    const known = compared.get(key);
    const change =
      known?.stamp === stamp
        ? known.change
        : yield* changeOf(run, one, current, bytes).pipe(
            Effect.tap((made) =>
              Effect.sync(() => {
                compared.delete(key);
                compared.set(key, { stamp, change: made });
                if (compared.size > COMPARED_KEPT) {
                  compared.delete(compared.keys().next().value ?? key);
                }
              }),
            ),
            Effect.orElseSucceed(() => null),
          );
    if (change !== null) {
      revised.push(change);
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
