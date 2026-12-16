import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, FileSystem, Option, Schema, Semaphore } from "effect";
import { FindingDisposition, HostRefused } from "./board-model";
import type { ReviewFinding } from "./board-model";
import { asJsonText } from "./canonical";
import {
  encodeFindings,
  FINDINGS_FILE,
  findingsIn,
  identified,
  isBlocking,
  renderReview,
  REVIEW_FILE,
} from "./output";
import type { Finding, SynthesisSchema } from "./output";
import { readAhead, RunRecords, runOfDir } from "./run-records";
import { nowIso } from "./time";

export const changingFindings = Semaphore.makeUnsafe(1).withPermits(1);
export const OPEN_FINDINGS = "open-findings";
export const BLOCKING_FINDINGS = "blocking-findings";
const DISPOSITIONS = "finding-dispositions";
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(FindingDisposition)));

export const actionable = (finding: ReviewFinding) =>
  finding.status === "open" || finding.status === "disputed";

const withStatus = Effect.fn("Findings.status")(function* (
  dir: string,
  saved: ReadonlyArray<Finding>,
) {
  const run = runOfDir(dir);
  const findings = identified(dir, saved);
  if (findings.length === 0) {
    return [];
  }
  const data = yield* RunRecords.use((records) => records.fact(run, DISPOSITIONS));
  const kept = data === null ? [] : yield* decode(data).pipe(Effect.orDie);
  const byId = new Map(Arr.map(kept, (one) => [one.id, one] as const));
  const result: ReadonlyArray<ReviewFinding> = Arr.map(findings, (finding) => {
    const { id, head, ...rest } = finding;
    const disposition = byId.get(id);
    return {
      ...rest,
      id,
      ...(head && { head }),
      judgement: finding.status ?? "open",
      status: disposition?.status ?? finding.status ?? "open",
      ...(disposition && { disposition }),
      file: finding.file ?? null,
      line: finding.line ?? null,
      detail: finding.detail ?? null,
    };
  });
  return result;
});

export const findingsWithStatus = (dir: string) =>
  Effect.flatMap(findingsIn(dir), (saved) => withStatus(dir, saved));

export const projectFindings = Effect.fn("Findings.project")(function* (
  run: string,
  findings: ReadonlyArray<ReviewFinding>,
) {
  const records = yield* RunRecords;
  const blocking = Arr.filter(
    findings,
    (f) =>
      f.judgement !== "fixed" &&
      f.judgement !== "obsolete" &&
      isBlocking({ title: f.title, severity: f.severity }),
  ).length;
  yield* records.put(run, BLOCKING_FINDINGS, String(blocking));
  yield* records.put(run, OPEN_FINDINGS, String(Arr.filter(findings, actionable).length));
});

export const leaveOutstanding = Effect.fn("Findings.leave")(function* (
  dir: string,
  findings: ReadonlyArray<Finding>,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(`${dir}/${FINDINGS_FILE}`, encodeFindings(findings)).pipe(Effect.orDie);
  const records = yield* Effect.serviceOption(RunRecords);
  if (Option.isSome(records)) {
    yield* withStatus(dir, findings).pipe(
      Effect.flatMap((found) => projectFindings(runOfDir(dir), found)),
      Effect.provideService(RunRecords, records.value),
    );
  }
}, changingFindings);

export const leaveReview = (dir: string, synthesis: typeof SynthesisSchema.Type) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(`${dir}/${REVIEW_FILE}`, renderReview(synthesis)).pipe(Effect.orDie);
    yield* leaveOutstanding(dir, synthesis.findings);
  });

export const materializeFindings = Effect.fn("Findings.materialize")(function* (
  dir: string,
  initialIds: ReadonlyArray<string>,
) {
  const runRecords = yield* RunRecords;
  const counts = yield* runRecords.factsOf(initialIds, OPEN_FINDINGS);
  const missing = Arr.filter(initialIds, (id) => !counts.has(id));
  if (missing.length) {
    const ahead = readAhead(runRecords, missing);
    yield* Effect.forEach(
      missing,
      (id) =>
        findingsWithStatus(`${dir}/runs/${id}`).pipe(
          Effect.provideService(RunRecords, ahead),
          Effect.flatMap((found) => projectFindings(id, found)),
        ),
      { discard: true },
    );
  }
});

const save = Effect.fn("Findings.save")(function* (
  run: string,
  findings: ReadonlyArray<ReviewFinding>,
  changes: ReadonlyMap<string, FindingDisposition | null>,
) {
  const records = yield* RunRecords;
  const open = Arr.filter(findings, (f) => {
    const id = f.id!;
    return changes.has(id)
      ? changes.get(id) === null && (f.judgement === "open" || f.judgement === "disputed")
      : actionable(f);
  });
  const count = String(open.length);
  if (!changes.size) {
    if ((yield* records.fact(run, OPEN_FINDINGS)) !== count) {
      yield* records.put(run, OPEN_FINDINGS, count);
    }
    return;
  }
  yield* records.update(run, DISPOSITIONS, (current) =>
    Effect.gen(function* () {
      const kept = current === null ? [] : yield* decode(current).pipe(Effect.orDie);
      const byId = new Map(Arr.map(kept, (f) => [f.id, f] as const));
      for (const [id, value] of changes) {
        if (value === null) {
          byId.delete(id);
        } else {
          byId.set(id, value);
        }
      }
      yield* records.put(run, OPEN_FINDINGS, count);
      return asJsonText([...byId.values()]);
    }),
  );
});

export const setFinding = Effect.fn("Findings.set")(function* (
  dir: string,
  id: string,
  status: "dismissed" | "open",
  why: string | null,
  by: string,
) {
  const findings = yield* findingsWithStatus(dir);
  const found = Arr.findFirst(findings, (f) => f.id === id);
  const reason = Str.trim(why ?? "");
  if (status === "dismissed" && reason === "") {
    return yield* new HostRefused({ reason: "Dismissing a finding needs a reason" });
  }
  if (
    found._tag === "None" ||
    (status === "dismissed" ? !actionable(found.value) : found.value.status !== "dismissed")
  ) {
    return yield* new HostRefused({
      reason: `Cannot ${status === "open" ? "reopen" : "dismiss"} finding ${id}`,
    });
  }
  const change: FindingDisposition = {
    id,
    status,
    ...(status === "dismissed" && { reason }),
    by,
    at: yield* nowIso,
  };
  yield* save(runOfDir(dir), findings, new Map([[id, status === "open" ? null : change]]));
  return change;
});

export const Selection = Schema.Struct({
  source: Schema.String,
  ids: Schema.Array(Schema.String),
  offer: Schema.String,
  by: Schema.String,
});
export type Selection = typeof Selection.Type;

const idsAreStrings = Schema.is(Schema.Array(Schema.String));
export const chooseFindings = Effect.fn("Findings.choose")(function* (
  dir: string,
  given: Schema.Json | undefined,
  mode: "many" | "one" | "direct",
  reviewedHead?: string,
) {
  const open = Arr.map(
    Arr.filter(
      yield* findingsWithStatus(dir),
      (one) =>
        actionable(one) &&
        (reviewedHead === undefined || (reviewedHead !== "" && one.head === reviewedHead)),
    ),
    (one) => one.id!,
  );
  const ids = given === undefined ? [] : given;
  if (
    !idsAreStrings(ids) ||
    (mode === "many" && !ids.length) ||
    (mode === "one" && ids.length !== 1) ||
    new Set(ids).size !== ids.length ||
    Arr.some(ids, (id) => !open.includes(id)) ||
    !open.length
  ) {
    return yield* new HostRefused({
      reason:
        mode === "one"
          ? "Choose exactly one actionable finding ID on this Run"
          : "Choose distinct, actionable finding IDs on this Run",
    });
  }
  return ids.length ? ids : open;
});

export const findingGoal = Effect.fn("Findings.goal")(function* (
  sourceRun: string,
  sourceDir: string,
  finding: ReviewFinding,
) {
  const fs = yield* FileSystem.FileSystem;
  const reviewPath = `${sourceDir}/${REVIEW_FILE}`;
  const findingsPath = `${sourceDir}/${FINDINGS_FILE}`;
  const origin =
    finding.report !== undefined && Str.trim(finding.report) !== ""
      ? Str.trim(finding.report)
      : (yield* fs.exists(reviewPath).pipe(Effect.orElseSucceed(() => false)))
        ? reviewPath
        : (yield* fs.exists(findingsPath).pipe(Effect.orElseSucceed(() => false)))
          ? findingsPath
          : null;
  const place =
    finding.file === null
      ? null
      : finding.line === null
        ? finding.file
        : `${finding.file}:${finding.line}`;
  const lines = [
    `${finding.id ?? sourceRun}: ${finding.title} (${finding.severity})`,
    `Source: ${sourceRun}${finding.id === undefined ? "" : ` · ${finding.id}`}`,
    ...(origin === null ? [] : [`Source report: ${origin}`]),
    ...(place === null ? [] : [`Location: ${place}`]),
    ...(finding.detail === null || Str.trim(finding.detail) === ""
      ? []
      : [`Detail: ${Str.trim(finding.detail)}`]),
    ...(finding.basis === undefined || Str.trim(finding.basis) === ""
      ? []
      : [`Basis: ${Str.trim(finding.basis)}`]),
    ...(finding.evidence === undefined || Str.trim(finding.evidence) === ""
      ? []
      : [`Evidence: ${Str.trim(finding.evidence)}`]),
    ...(finding.note === undefined || Str.trim(finding.note) === ""
      ? []
      : [`Note: ${Str.trim(finding.note)}`]),
  ];
  return Arr.join(lines, "\n");
});

export const finishSelection = Effect.fn("Findings.finish")(function* (
  dir: string,
  selection: Selection,
  child: string,
  at: string,
) {
  const findings = yield* findingsWithStatus(dir);
  const changes = new Map<string, FindingDisposition>();
  for (const id of selection.ids) {
    if (!Arr.some(findings, (f) => f.id === id && f.disposition !== undefined)) {
      changes.set(id, {
        id,
        status: "taken",
        offer: selection.offer,
        run: child,
        by: selection.by,
        at,
      });
    }
  }
  yield* save(selection.source, findings, changes);
});
