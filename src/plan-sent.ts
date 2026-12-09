import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, FileSystem, Option, Result, Schema } from "effect";
import { Artefacts } from "./artefacts";
import { sha256Hex } from "./attachments";
import { actorOf, whoActed } from "./audit";
import type { PlanFileChange, PlanSent } from "./board-model";
import type { Actor } from "./proposals";
import { RunRecords } from "./run-records";
import type { RunFacts } from "./runs";
import { linesChanged } from "./task-spec";
import { nowIso } from "./time";

const PLAN_SENT = "plan-sent.json";
// WARNING: the artefact index takes a few files a pass, so a send waits at most this many passes.
const PASSES = 32;

const Sent = Schema.fromJsonString(
  Schema.Struct({
    request: Schema.String,
    at: Schema.String,
    by: Schema.Struct({ name: Schema.String, origin: Schema.String }),
    files: Schema.Array(
      Schema.Struct({
        file: Schema.String,
        id: Schema.String,
        revision: Schema.Int,
        digest: Schema.String,
      }),
    ),
  }),
);

const planOf = (run: RunFacts) => `${run.dir}/plan`;

const planFiles = (run: RunFacts) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const issues = Arr.filter(
      yield* fs.readDirectory(`${planOf(run)}/issues`).pipe(Effect.orElseSucceed(() => [])),
      (name) => Str.endsWith(".md")(name),
    ).sort();
    const spec = yield* fs.exists(`${planOf(run)}/SPEC.md`).pipe(Effect.orElseSucceed(() => false));
    return [...(spec ? ["SPEC.md"] : []), ...Arr.map(issues, (name) => `issues/${name}`)];
  });

const textOf = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(file)).pipe(Effect.option);

export const recordPlanSent = Effect.fn("PlanSent.record")(function* (run: RunFacts, by: Actor) {
  const fs = yield* FileSystem.FileSystem;
  const files = yield* planFiles(run);
  if (files.length === 0) {
    return;
  }
  const kept = yield* RunRecords.use((records) => records.fact(run.id, PLAN_SENT));
  if (
    kept !== null &&
    Option.exists(Schema.decodeOption(Sent)(kept), (one) => one.request === by.requestId)
  ) {
    return;
  }
  const digests = new Map<string, string>();
  for (const file of files) {
    digests.set(file, sha256Hex(yield* fs.readFile(`${planOf(run)}/${file}`)));
  }
  const artefacts = yield* Artefacts;
  const current = (items: ReadonlyArray<{ readonly ref: string; readonly digest?: string }>) =>
    Arr.every(files, (file) =>
      Arr.some(items, (item) => item.ref === `plan:${file}` && item.digest === digests.get(file)),
    );
  let items = (yield* artefacts.reconcile(run)).items;
  for (let pass = 1; pass < PASSES && !current(items); pass++) {
    items = (yield* artefacts.reconcile(run)).items;
  }
  const recorded = Arr.filterMap(files, (file) =>
    Option.match(
      Arr.findFirst(
        items,
        (item) => item.ref === `plan:${file}` && item.digest === digests.get(file),
      ),
      {
        onNone: () => Result.failVoid,
        onSome: (item) =>
          Result.succeed({ file, id: item.id, revision: item.revision, digest: item.digest ?? "" }),
      },
    ),
  );
  const sent = yield* Schema.encodeEffect(Sent)({
    request: by.requestId,
    at: yield* nowIso,
    by: { name: whoActed(actorOf(by, by.requestId)), origin: by.origin },
    files: recorded,
  });
  yield* RunRecords.use((records) => records.put(run.id, PLAN_SENT, sent));
});

export const planSentOf = Effect.fn("PlanSent.read")(function* (run: RunFacts) {
  const kept = yield* RunRecords.use((records) => records.fact(run.id, PLAN_SENT));
  const sent = kept === null ? Option.none() : Schema.decodeOption(Sent)(kept);
  if (Option.isNone(sent)) {
    return undefined;
  }
  const now = yield* planFiles(run);
  const before = new Set(Arr.map(sent.value.files, (one) => one.file));
  const revised: Array<PlanFileChange> = [];
  const removed: Array<string> = [];
  for (const one of sent.value.files) {
    if (!now.includes(one.file)) {
      removed.push(one.file);
      continue;
    }
    const was = yield* textOf(`${run.dir}/.artefacts/${one.digest}`);
    const is = yield* textOf(`${planOf(run)}/${one.file}`);
    if (Option.isNone(was) || Option.isNone(is)) {
      continue;
    }
    const change = linesChanged(was.value, is.value);
    if (change.added.length > 0 || change.removed.length > 0) {
      revised.push({ file: one.file, ...change });
    }
  }
  const returned: PlanSent = {
    at: sent.value.at,
    by: sent.value.by,
    added: Arr.filter(now, (file) => !before.has(file)),
    revised,
    removed,
  };
  return returned;
});
