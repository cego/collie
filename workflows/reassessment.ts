import * as Arr from "effect/Array";
import * as Str from "effect/String";
import {
  Host,
  Run,
  PublicReassessmentSchema,
  ReassessmentSchema,
  WorkflowError,
  agentWork,
  formatFindings,
  publicFindingLabel,
  publicFindingLabels,
  targetKind,
  template,
  leaveReview,
} from "collie";
import type { Finding, MrRead, SynthesisReport } from "collie";
import { Effect, FileSystem, Schema } from "effect";
import * as Activity from "effect/workflow/Activity";
import markdown from "./reassess.md" with { type: "text" };
import { HEAD_MOVED, MR_ENDED } from "./reviewing.ts";

type Reply = NonNullable<MrRead["replies"]>[number];
const REASSESS = template(markdown, {
  head: Schema.String,
  findings: Schema.String,
  replies: Schema.String,
});

export const repliesTo = (
  finding: Finding,
  replies: ReadonlyArray<Reply>,
  run: string,
  ledger?: ReadonlyArray<Finding>,
) => {
  const threads = new Set(
    Arr.flatMap(replies, (one) =>
      one.run === run && finding.note && Str.includes(finding.note)(one.body) && one.thread !== null
        ? [one.thread]
        : [],
    ),
  );
  const publicLabel =
    finding.id === undefined
      ? undefined
      : ledger !== undefined
        ? (publicFindingLabels([...ledger, finding]).get(finding.id) ??
          publicFindingLabel(finding.id))
        : publicFindingLabel(finding.id);
  const cited =
    finding.id === undefined
      ? []
      : Arr.dedupe([finding.id, ...(publicLabel === undefined ? [] : [publicLabel])]);
  return Arr.filter(
    replies,
    (one) =>
      one.run !== run &&
      ((one.thread !== null && threads.has(one.thread)) ||
        Arr.some(cited, (label) =>
          new RegExp(`(^|[^\\w-])${RegExp.escape(label)}(?![\\w-])`).test(one.body),
        )),
  );
};

export const formatReplies = (replies: ReadonlyArray<Reply>) =>
  Arr.join(
    Arr.map(
      replies,
      (one) =>
        `${one.run === null ? "human-typed" : `Collie-signed by ${one.run}`} · @${one.author} · ${one.id}\n${one.body}`,
    ),
    "\n\n",
  );

export const reassess = (ask: {
  readonly target: string;
  readonly head: string;
  readonly at: number;
  readonly ledger: ReadonlyArray<Finding>;
  readonly findings: ReadonlyArray<Finding>;
  readonly replies: ReadonlyArray<Reply>;
}) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const run = yield* Run;
    const { dir, cwd } = yield* host.place(run.id);
    const ownRepo =
      targetKind(ask.target) === "mr"
        ? yield* Activity.make({
            name: `reassess-${ask.at}.own-repo`,
            success: Schema.Boolean,
            execute: host.isOwnRepository({ target: ask.target, cwd }),
          })
        : false;
    const ids = Arr.map(ask.findings, (one) => one.id!);
    const judged = yield* agentWork({
      operation: `reassess-${ask.at}`,
      role: "reviewer",
      instructions: REASSESS,
      input: {
        head: ask.head,
        findings: formatFindings(ask.findings),
        replies: formatReplies(ask.replies),
      },
      output:
        targetKind(ask.target) === "mr" && !ownRepo
          ? PublicReassessmentSchema(ids)
          : ReassessmentSchema(ids),
    });
    const findings = Arr.map(ask.ledger, (one) => {
      const found = Arr.findFirst(judged.findings, (next) => next.id === one.id);
      if (found._tag === "None") {
        return one;
      }
      const status = found.value;
      const judgedHere = {
        ...one,
        ...status,
        head: ask.head,
        note: status.status === one.status ? one.note : "",
      };
      return status.status === "disputed" ? { ...judgedHere, rebuttal: status.reason } : judgedHere;
    });
    const review: SynthesisReport = {
      summary: `Reassessed replies at ${ask.head}.`,
      verdict: Arr.some(findings, (one) => one.status === "open" || one.status === "disputed")
        ? "findings"
        : "clean",
      findings,
      disputed: [],
      dropped: [],
      fixed: [],
    };
    yield* leaveReview(dir, review);
    yield* (yield* FileSystem.FileSystem)
      .writeFileString(`${dir}/review-head`, ask.head)
      .pipe(Effect.orDie);
    yield* Activity.make({
      name: `reassess-completed-${ask.at}`,
      success: Schema.Void,
      error: WorkflowError,
      execute: host.completedRound({ runId: run.id, target: ask.target }),
    });
    yield* Activity.make({
      name: `reassess-head-${ask.at}`,
      success: Schema.Void,
      error: WorkflowError,
      execute: Effect.gen(function* () {
        const reading = yield* host.mrReading({ target: ask.target, cwd });
        if (reading.state !== "open") {
          return yield* new WorkflowError({ reason: `${MR_ENDED}${reading.state}` });
        }
        if (reading.head !== ask.head) {
          return yield* new WorkflowError({ reason: `${HEAD_MOVED} ${ask.head}` });
        }
      }),
    });
    return review;
  });
