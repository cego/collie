// WARNING: A Run no journal says anything about gets no marks, never a reassuring clean default.
import { Effect, Path, Schema } from "effect";
import type { Card } from "./cards";
import type { Marks } from "./lines";
import { DriftReportSchema } from "./evaluator";
import type { DriftReport } from "./evaluator";
import { appendJournal, readJournal } from "./journal";
import type { ProposalRecord } from "./proposals";
import { herdDir } from "./steering";
import type { Delivery } from "./steering";

export interface Live {
  run: string | null;
  cards: Array<Card>;
  drift: Array<DriftReport>;
  deliveries: Array<Delivery>;
  proposals: Array<ProposalRecord>;
  pending: Array<DriftReport>;
  news: { readonly waiting: number; readonly uncertain: number };
}

export interface LiveRun {
  id: string;
  dir: string;
}

const DriftJson = Schema.fromJsonString(DriftReportSchema);

export const pendingReportsPath = Effect.fn("Live.pendingReportsPath")(function* (
  stateDir: string,
  herdKey: string,
  run: string,
) {
  const path = yield* Path.Path;
  return path.join(yield* herdDir(stateDir, herdKey), "pending-reports", `${run}.jsonl`);
});

export const appendPendingReport = Effect.fn("Live.appendPendingReport")(function* (
  stateDir: string,
  herdKey: string,
  run: string,
  report: DriftReport,
) {
  yield* appendJournal(yield* pendingReportsPath(stateDir, herdKey, run), DriftJson, report);
});

export const readPendingReports = Effect.fn("Live.readPendingReports")(function* (
  stateDir: string,
  herdKey: string,
  run: string,
) {
  return yield* readJournal(yield* pendingReportsPath(stateDir, herdKey, run), DriftJson);
});

export interface MarkedRun extends LiveRun {
  held: boolean;
  harnesses: ReadonlyArray<string>;
}

export interface BoardLive {
  readonly live: Live | null;
  readonly marks: Marks;
}
