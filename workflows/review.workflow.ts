import * as Arr from "effect/Array";
import * as Str from "effect/String";
import {
  Agents,
  FINDINGS_FILE,
  FixOutputSchema,
  Children,
  Host,
  REVIEW_FILE,
  Run,
  PublicSynthesisSchema,
  SynthesisSchema,
  WorkflowError,
  MrRead,
  PinnedHead,
  agentWork,
  ask,
  askWhileWatching,
  defineWorkflow,
  isBlocking,
  mrLabel,
  watch,
  formatFindings,
  formatPublicFindings,
  findingKey,
  findingsIn,
  leaveReview,
  forgeOfRef,
  handOffWork,
  mrForgeFacts,
  parseMrTarget,
  publicFindingLabel,
  publicFindingLabels,
  repoArgs,
  riskLine,
  sameFinding,
  forecast,
  panelOf,
  conflictingDispositions,
  remainingDisputes,
  renderPublicReview,
  settleRound,
  splitDisputed,
  step,
  targetKind,
} from "collie";
import type { ActionProvider, Finding, PostRefusal, SynthesisReport, Woke, Answered } from "collie";
import { Effect, FileSystem, Result, Schema } from "effect";
import { connection } from "./connections.ts";
import { PUBLIC_REWORD_TEMPLATE, withPublicReword } from "./public-reword.ts";
import { reviewFindingOffers } from "./selected.ts";
import { reassess, repliesTo, formatReplies } from "./reassessment.ts";
import * as Activity from "effect/workflow/Activity";
import {
  DEFAULT_BASE,
  FIX_PROMPT,
  checkedBeforeReview,
  HEAD_MOVED,
  followUp,
  IMPLEMENTER,
  NO_MR,
  REVIEWER,
  reviewPass,
  reviewRound,
  synthesisStep,
} from "./reviewing.ts";

const FIX = "Fix findings";
const IMPLEMENT = "Fix findings in a full implement run";
const DONE = "Don't post";
const AGAIN = "Review again";
const FOLLOW = "review.follow_through";
const APPROVE = "Approve";
const NOT_NOW = "Not now";
const Posted = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.String,
  signature: Schema.optionalKey(Schema.String),
  superseded: Schema.optionalKey(Schema.String),
  publicTextRefused: Schema.optionalKey(Schema.Boolean),
  refusal: Schema.optionalKey(
    Schema.Literals(["public_text", "superseded", "permanent", "transient"]),
  ),
});

const ROUNDS = 4;

const ReviewedCheckout = Schema.Union([
  Schema.Struct({ cwd: Schema.String, branch: Schema.String }),
  Schema.Struct({ refused: Schema.String }),
]);

const menu = step({
  id: "menu",
  title: "What next",
  kind: "question",
  description: "Choose whether to fix, post, repeat or finish the review.",
});
const fixingStep = step({
  id: "fix",
  title: "Fix findings",
  kind: "agent",
  role: "implementer",
  description: "The implementer fixes the findings before the next review.",
});
const rewordStep = step({
  id: "reword",
  title: "Reword public note",
  kind: "agent",
  role: "reviewer",
  description: "Reword the review note after a public-text refusal.",
});

const ReviewedBranch = Schema.Union([
  Schema.Struct({ branch: Schema.String }),
  Schema.Struct({ refused: Schema.String }),
]);

const ReviewJson = Schema.fromJsonString(Schema.Unknown, { space: 2 });

const refusalOf = (posted: {
  readonly refusal?: PostRefusal;
  readonly publicTextRefused?: boolean;
  readonly superseded?: string;
}) => {
  if (posted.refusal !== undefined) {
    return posted.refusal;
  }
  if (posted.publicTextRefused === true) {
    return "public_text" satisfies PostRefusal;
  }
  if (posted.superseded !== undefined) {
    return "superseded" satisfies PostRefusal;
  }
  return "transient" satisfies PostRefusal;
};

const mergeRewordedReview = (original: SynthesisReport, rewritten: SynthesisReport) => {
  if (rewritten.findings.length !== original.findings.length) {
    return {
      ok: false as const,
      reason: `reworded review changed finding count from ${original.findings.length} to ${rewritten.findings.length}; preserve every finding`,
    };
  }
  const byId = new Map<string, Finding>();
  for (const one of rewritten.findings) {
    if (one.id === undefined) {
      continue;
    }
    if (byId.has(one.id)) {
      return {
        ok: false as const,
        reason: `reworded review duplicated finding id ${one.id}`,
      };
    }
    byId.set(one.id, one);
  }
  const mergedFindings: Array<Finding> = [];
  for (const [index, orig] of original.findings.entries()) {
    const next = orig.id !== undefined ? byId.get(orig.id) : rewritten.findings[index];
    if (next === undefined || (orig.id === undefined && next.id !== undefined)) {
      return {
        ok: false as const,
        reason:
          orig.id !== undefined
            ? `reworded review omitted finding ${orig.id}; preserve every finding id`
            : "reworded review changed finding identities",
      };
    }
    const origStatus = orig.status ?? "open";
    const nextStatus = next.status ?? "open";
    if (nextStatus !== origStatus) {
      return {
        ok: false as const,
        reason: `reworded review changed finding ${orig.id ?? orig.title} status from ${origStatus} to ${nextStatus}`,
      };
    }
    if (Str.toLowerCase(Str.trim(next.severity)) !== Str.toLowerCase(Str.trim(orig.severity))) {
      return {
        ok: false as const,
        reason: `reworded review changed finding ${orig.id ?? orig.title} severity from ${orig.severity} to ${next.severity}`,
      };
    }
    const { detail: _d, rebuttal: _rb, reason: _rs, internal: _in, ...kept } = orig;
    const merged: Finding = {
      ...kept,
      title: next.title,
    };
    if (next.detail !== undefined) {
      merged.detail = next.detail;
    }
    if (next.rebuttal !== undefined) {
      merged.rebuttal = next.rebuttal;
    }
    if (next.reason !== undefined) {
      merged.reason = next.reason;
    }
    if (next.internal !== undefined) {
      merged.internal = next.internal;
    }
    mergedFindings.push(merged);
  }
  const { public_summary: _ps, ...keptReport } = original;
  const mergedReport: SynthesisReport =
    rewritten.public_summary === undefined
      ? {
          ...keptReport,
          summary: rewritten.summary,
          findings: mergedFindings,
        }
      : {
          ...keptReport,
          summary: rewritten.summary,
          public_summary: rewritten.public_summary,
          findings: mergedFindings,
        };
  return {
    ok: true as const,
    value: mergedReport,
  };
};

export const IMPROVE_ACTION: ActionProvider = {
  id: "improve",
  title: "Improve",
  workflow: "review-improve",
  selects: "many",
  arguments: { findings: Schema.Array(Schema.String) },
  inputs: { target: "diff-target", previous: "run-id" },
  eligible: (facts) => {
    if (facts.review?.owned !== true) {
      throw new Error("Collie never pushes to someone else's branch");
    }
    if (
      facts.openFindings === 0 ||
      facts.review.head === "" ||
      facts.review.head !== facts.review.reviewed
    ) {
      throw new Error("no finding is open at the current head");
    }
    return true;
  },
};

export interface ReviewRequest {
  readonly target: string;
  readonly slack?: string;
  readonly improving?: boolean;
  readonly findings?: ReadonlyArray<string>;
  readonly plan?: string;
  readonly proves?: string;
}

export const runReview = (requested: ReviewRequest) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const children = yield* Children;
    const fs = yield* FileSystem.FileSystem;
    const run = yield* Run;
    const place = yield* host.place(run.id);
    const ref = parseMrTarget(requested.target);
    const reading = ref === null ? null : yield* connection(forgeOfRef(ref));
    const asked =
      reading === null || reading.state === "ok" ? requested : { ...requested, target: "worktree" };
    if (reading !== null && reading.state !== "ok") {
      yield* host.record(
        run.id,
        `Reviews the local diff only: ${reading.detail}. Fix: ${reading.fix}`,
      );
    }
    if ((yield* panelOf("reviewer")).length > 1) {
      yield* forecast([reviewRound, synthesisStep, menu]);
    }
    const kind = targetKind(asked.target);
    const headAt = (round: number) =>
      Activity.make({
        name: `reviewed-head-${round}`,
        success: Schema.String,
        execute: host.reviewedHead({ target: asked.target, cwd: place.cwd }),
      });
    let head = kind === "mr" ? yield* headAt(1) : "";
    const local = kind !== "mr" && place.features?.review_delta === true;
    const checkout = Effect.map(host.place(run.id), (now) => now.cwd);
    const localHeadAt = (round: number) =>
      Activity.make({
        name: `reviewed-head-${round}`,
        success: Schema.String,
        execute: Effect.flatMap(checkout, (cwd) =>
          host.reviewedHead({ target: asked.target, cwd }),
        ),
      });
    let localHead = local ? yield* localHeadAt(1) : "";

    const previous = place.options.previous ?? "";
    const earlierPlace = previous === "" ? null : yield* host.place(previous);
    const before =
      earlierPlace === null
        ? ""
        : yield* fs
            .readFileString(`${earlierPlace.dir}/${REVIEW_FILE}`)
            .pipe(Effect.orElseSucceed(() => ""));
    const fullLedger: ReadonlyArray<Finding> | undefined =
      earlierPlace === null
        ? undefined
        : Arr.map(yield* findingsIn(earlierPlace.dir), (one, index) => ({
            ...one,
            id: one.id ?? `${previous}-F${index + 1}`,
            status: one.status ?? "open",
          }));
    const earlierHead =
      earlierPlace === null
        ? ""
        : Str.trim(
            yield* fs
              .readFileString(`${earlierPlace.dir}/review-head`)
              .pipe(Effect.orElseSucceed(() => fullLedger?.[0]?.head ?? "")),
          );
    const improving = requested.improving === true;
    let ledger: ReadonlyArray<Finding> | undefined = fullLedger;
    let preserved: ReadonlyArray<Finding> = [];
    let reservedIds: ReadonlyArray<string> = [];
    if (improving && fullLedger !== undefined) {
      const states = yield* Activity.make({
        name: "improve-findings",
        success: Schema.Array(
          Schema.Struct({
            id: Schema.optionalKey(Schema.String),
            judgement: Schema.optionalKey(Schema.String),
            status: Schema.optionalKey(Schema.String),
            disposition: Schema.optionalKey(
              Schema.Struct({
                status: Schema.Literals(["open", "dismissed", "taken"]),
                run: Schema.optionalKey(Schema.String),
              }),
            ),
          }),
        ),
        execute: host.findings(previous),
      });
      const byLedgerId = new Map(
        Arr.flatMap(fullLedger, (one) => (one.id === undefined ? [] : [[one.id, one] as const])),
      );
      const byId = new Map(
        Arr.flatMap(states, (one) => (one.id === undefined ? [] : [[one.id, one] as const])),
      );
      const eligibleForRun = (id: string) => {
        const entry = byLedgerId.get(id);
        if (entry === undefined || earlierHead === "" || entry.head !== earlierHead) {
          return false;
        }
        const state = byId.get(id);
        const judgement = state?.judgement ?? state?.status ?? entry.status ?? "open";
        if (judgement !== "open" && judgement !== "disputed") {
          return false;
        }
        return (
          state?.disposition === undefined ||
          (state.disposition.status === "taken" && state.disposition.run === run.id)
        );
      };
      const requestedIds = requested.findings ?? [];
      const chosen =
        requestedIds.length > 0
          ? Arr.filter(requestedIds, (id) => eligibleForRun(id))
          : Arr.flatMap(fullLedger, (one) =>
              one.id !== undefined && eligibleForRun(one.id) ? [one.id] : [],
            );
      if (requestedIds.length > 0 && chosen.length !== requestedIds.length) {
        return yield* new WorkflowError({
          reason: "The selected findings are no longer eligible for Improve",
        });
      }
      ledger = Arr.filter(fullLedger, (one) => one.id !== undefined && chosen.includes(one.id));
      preserved = Arr.filter(fullLedger, (one) => one.id === undefined || !chosen.includes(one.id));
      reservedIds = Arr.flatMap(preserved, (one) => (one.id === undefined ? [] : [one.id]));
    }
    const fixContext =
      kind === "mr"
        ? yield* Activity.make({
            name: improving ? "improve-eligibility" : "fix-ownership",
            success: Schema.Struct({
              owned: Schema.Boolean,
              head: Schema.String,
              reviewed: Schema.String,
              lineage: Schema.Array(Schema.String),
              following: Schema.Boolean,
            }),
            execute: host.reviewFix(improving ? previous : run.id, asked.target),
          })
        : null;
    if (
      improving &&
      (fixContext?.owned !== true ||
        earlierHead === "" ||
        fixContext.head !== earlierHead ||
        !Arr.some(
          ledger ?? [],
          (one) =>
            ((one.status ?? "open") === "open" || one.status === "disputed") &&
            one.head === earlierHead,
        ))
    ) {
      return yield* new WorkflowError({
        reason: "Improve requires open findings at the current head on your own branch",
      });
    }
    const changesAt = (round: number, earlier: string) =>
      earlier === "" || kind !== "mr"
        ? Effect.succeed("")
        : Activity.make({
            name: `review-changes-${round}`,
            success: Schema.String,
            error: WorkflowError,
            execute: host.reviewChanges({
              target: asked.target,
              cwd: place.cwd,
              previous: earlier,
              head,
            }),
          });
    // WARNING: journaled, so a replay takes the road the round took whatever the setting says now.
    const following = (round: number) =>
      kind !== "mr"
        ? Effect.succeed(false)
        : Activity.make({
            name: `follow-through-${round}`,
            success: Schema.Boolean,
            execute: host.config(FOLLOW).pipe(Effect.map((value) => Str.trim(value) === "true")),
          });
    const fact = (name: string, line: string) =>
      Activity.make({ name, execute: host.record(run.id, line) });
    const began = (round: number) =>
      Activity.make({
        name: `follow-begin-${round}`,
        error: WorkflowError,
        execute: host.startedRound({
          runId: run.id,
          target: asked.target,
          name: `follow-${round}`,
          head,
        }),
      });
    const ended = (round: number) =>
      Activity.make({
        name: `follow-end-${round}`,
        error: WorkflowError,
        execute: host.completedRound({ runId: run.id, target: asked.target }),
      });
    const discarded = (round: number) =>
      Activity.make({
        name: `follow-discarded-${round}`,
        error: WorkflowError,
        execute: host.discardedRound({
          runId: run.id,
          target: asked.target,
          cwd: place.cwd,
          head,
        }),
      });
    const roundAt = (
      round: number,
      changes: string,
      carry: boolean,
      assessment?: {
        readonly findings: ReadonlyArray<Finding>;
        readonly replies: NonNullable<MrRead["replies"]>;
      },
    ) =>
      Effect.gen(function* () {
        const previous =
          round === 1
            ? before
            : yield* fs
                .readFileString(`${place.dir}/${REVIEW_FILE}`)
                .pipe(Effect.orElseSucceed(() => ""));
        return yield* reviewRound(
          (assessment === undefined
            ? reviewPass({
                target: asked.target,
                plan: asked.plan ?? "",
                proves: asked.proves ?? "",
                previous,
                ledger: ledger ?? [],
                head,
                changes,
                answered: "",
                risks: place.options.risks ?? "",
                at: round,
                of: round,
                disputed: [],
              })
            : reassess({
                target: asked.target,
                head,
                at: round,
                ledger: ledger ?? [],
                ...assessment,
              })
          ).pipe(
            Effect.catchIf(
              (failure) => carry && Str.startsWith(HEAD_MOVED)(failure.reason),
              () =>
                findingsIn(place.dir).pipe(
                  Effect.tap((findings) =>
                    Effect.sync(() => {
                      ledger = findings;
                    }),
                  ),
                  Effect.as(null),
                ),
            ),
          ),
          { round },
        );
      });
    const slackAt = (round: number, stage: string, wanted: ReadonlyArray<string>) =>
      Activity.make({
        name: `follow-slack-${round}-${stage}`,
        error: WorkflowError,
        execute: Effect.gen(function* () {
          if (
            wanted.includes("white_check_mark") &&
            !(yield* host.approvedAt({ target: asked.target, cwd: place.cwd, head }))
          ) {
            return;
          }
          const message = yield* host.reviewSlack({
            runId: run.id,
            target: asked.target,
            cwd: place.cwd,
            permalink: asked.slack,
            wanted,
          });
          yield* host.record(run.id, message);
        }),
      });
    const rewordReview = (options: {
      readonly operation: string;
      readonly review: SynthesisReport;
      readonly rendered: string;
      readonly refusal: string;
      readonly attempt: number;
      readonly maxAttempts: number;
    }) =>
      Effect.gen(function* () {
        const ownRepo =
          kind === "mr"
            ? yield* Activity.make({
                name: `${options.operation}.own-repo`,
                success: Schema.Boolean,
                execute: host.isOwnRepository({ target: asked.target, cwd: place.cwd }),
              })
            : false;
        const output = kind === "mr" && !ownRepo ? PublicSynthesisSchema : SynthesisSchema;
        return yield* rewordStep(
          agentWork({
            operation: options.operation,
            role: "reviewer",
            closesWhenAccepted: true,
            instructions: PUBLIC_REWORD_TEMPLATE,
            input: {
              attempt: String(options.attempt),
              max_attempts: String(options.maxAttempts),
              refusal: options.refusal,
              offending: options.rendered,
              guidance: Arr.join(
                [
                  "Preserve every finding's `id`, `status`, `severity`, `head`, and `note` fields unchanged.",
                  "Rewrite only human-facing prose (`public_summary`, `summary`, `title`, `detail`, `rebuttal`, `reason`), or mark purely Collie-process findings `internal: true`.",
                  "",
                  "Current review JSON:",
                  Result.getOrThrow(Schema.encodeResult(ReviewJson)(options.review)),
                ],
                "\n",
              ),
            },
            output,
          }),
          { round: options.attempt },
        );
      });
    let followRefused = "";
    let followRefusal: PostRefusal | null = null;
    const postedAt = (review: SynthesisReport, round: number) =>
      Effect.gen(function* () {
        const note = reviewNote(review, ledger, head);
        if (note === "") {
          yield* fact(`follow-posted-${round}`, "no findings changed; no review note posted");
          return review;
        }
        const outcome = yield* withPublicReword({
          initial: review,
          render: (current) => reviewNote(current, ledger, head),
          empty: () => ({
            ok: true,
            message: "no public findings left to post after rewording",
          }),
          publish: (rendered, attempt) =>
            Effect.gen(function* () {
              const noteFile =
                attempt === 0
                  ? `${place.dir}/review-note-${round}.md`
                  : `${place.dir}/review-note-${round}-reword-${attempt}.md`;
              yield* fs.writeFileString(noteFile, rendered).pipe(Effect.orDie);
              return yield* Activity.make({
                name:
                  attempt === 0 ? `follow-post-${round}` : `follow-post-${round}-reword-${attempt}`,
                success: Posted,
                execute: host.post({
                  runId: run.id,
                  target: asked.target,
                  cwd: place.cwd,
                  file: noteFile,
                  head,
                  round,
                }),
              });
            }),
          reword: ({ attempt, maxAttempts, value, rendered, refusal }) =>
            rewordReview({
              operation: `follow-reword-${round}-${attempt}`,
              review: value,
              rendered,
              refusal,
              attempt,
              maxAttempts,
            }),
          validate: (candidate, initial) => mergeRewordedReview(initial, candidate),
        });
        const answer = outcome.result;
        yield* fact(`follow-posted-${round}`, answer.message);
        if (!answer.ok) {
          followRefused = outcome.exhausted
            ? `Review ${round} was not posted after ${outcome.attempts} automatic reword attempts: ${answer.message}`
            : `Review ${round} was not posted: ${answer.message}`;
          followRefusal = outcome.exhausted ? "public_text" : refusalOf(answer);
          return review;
        }
        const signature = answer.signature;
        if (signature === undefined) {
          if (outcome.attempts > 0) {
            yield* leaveReview(place.dir, outcome.value);
          }
          return outcome.value;
        }
        const signed = {
          ...outcome.value,
          findings: Arr.map(outcome.value.findings, (one) => ({
            ...one,
            note: one.note || signature,
          })),
        };
        yield* leaveReview(place.dir, signed);
        if (signed.findings.length > 0) {
          yield* slackAt(round, "posted", ["memo"]);
        }
        return signed;
      });
    const cleanAt = (review: SynthesisReport) =>
      head !== "" &&
      Arr.every(
        review.findings,
        (one) =>
          one.status === "fixed" ||
          one.status === "obsolete" ||
          (one.status !== "disputed" && !isBlocking(one)),
      );

    const followThrough = Effect.gen(function* () {
      const label = mrLabel(asked.target);
      const readAt = (round: number) =>
        Activity.make({
          name: `follow-read-${round}`,
          success: MrRead,
          error: WorkflowError,
          execute: host.mrReading({ target: asked.target, cwd: place.cwd, replies: round > 1 }),
        });
      let reading = yield* readAt(1);
      let reviewedAt = earlierHead;
      let forcePush = false;
      let last: SynthesisReport | null = null;
      let commentsOnly = false;
      let changedComments: ReadonlyArray<string> = [];
      const droppedByHuman = new Set<string>();
      for (let round = 1; ; round += 1) {
        if (reading.state !== "open") {
          return { done: `${label} is ${reading.state}` };
        }
        head = reading.head;
        if (head !== reviewedAt) {
          droppedByHuman.clear();
        }
        const replies = reading.replies ?? [];
        const affected = Arr.filter(
          ledger ?? [],
          (one) =>
            !droppedByHuman.has(one.id ?? one.title) &&
            Arr.some(repliesTo(one, replies, run.id, ledger ?? []), (reply) =>
              changedComments.includes(reply.id),
            ),
        );
        const attached = Arr.filter(replies, (reply) =>
          Arr.some(commentsOnly ? affected : (ledger ?? []), (one) =>
            repliesTo(one, replies, run.id, ledger ?? []).includes(reply),
          ),
        );
        const changes = (at: number) =>
          forcePush || reviewedAt === "" ? Effect.succeed("") : changesAt(at, reviewedAt);
        if (round > 1 && !(yield* following(round))) {
          yield* fact(`follow-off-${round}`, `${FOLLOW} is off: back to asking what next`);
          const changesNow = yield* changes(round);
          yield* began(round);
          const review = yield* roundAt(round, changesNow, false);
          yield* ended(round);
          return { menu: review ?? last, at: round };
        }
        yield* slackAt(round, "started", ["eyes"]);
        const watching = {
          name: `follow-${round}`,
          target: asked.target,
          cwd: place.cwd,
          cursor: { head, seen: reading.comments, pipeline: reading.pipeline },
          author: `@${reading.author}`,
        };
        const maintained: ReadonlyArray<Finding> = commentsOnly
          ? Arr.filter(affected, (one) => one.status === "disputed" && Boolean(one.rebuttal))
          : [];
        let woke: Woke;
        if (maintained.length > 0 && last !== null) {
          let settled: SynthesisReport = last;
          let interrupted: Woke | null = null;
          let kept = false;
          for (const [index, finding] of maintained.entries()) {
            const identity = finding.id ?? finding.title;
            const keep = `Keep ${identity} (no approval)`;
            const drop = `Drop it (approve ${head})`;
            const decision: Woke | Answered = yield* askWhileWatching(
              {
                prompt: `${keep} / ${drop}?`,
                options: [{ id: keep, recommended: true }, drop],
              },
              {
                ...watching,
                name: `dispute-${round}-${index + 1}`,
                cursor: { ...watching.cursor, headOnly: true },
              },
            );
            if (decision._tag !== "Answered") {
              interrupted = decision;
              break;
            }
            kept ||= decision.answer === keep;
            if (decision.answer === drop) {
              droppedByHuman.add(identity);
              ledger = Arr.map(ledger ?? [], (one) =>
                (one.id ?? one.title) === identity
                  ? {
                      ...one,
                      status: "obsolete",
                      head,
                      reason: `Dropped by the human at ${head}`,
                    }
                  : one,
              );
              settled = {
                ...settled,
                findings: ledger,
                verdict: Arr.some(
                  ledger,
                  (one) => one.status === "open" || one.status === "disputed",
                )
                  ? "findings"
                  : "clean",
              };
              yield* leaveReview(place.dir, settled);
            }
            yield* fact(`dispute-said-${round}-${index + 1}`, `${identity}: ${decision.answer}`);
          }
          last = settled;
          if (interrupted !== null) {
            woke = interrupted;
          } else {
            const canApprove: boolean = !kept && cleanAt(settled);
            if (canApprove) {
              const approved = yield* Activity.make({
                name: `dispute-approve-${round}`,
                success: Posted,
                execute: host.approveReview({
                  runId: run.id,
                  attempt: `dispute-approve-${round}`,
                  target: asked.target,
                  cwd: place.cwd,
                  head,
                }),
              });
              yield* fact(`dispute-approved-${round}`, approved.message);
              if (!approved.ok) {
                return yield* new WorkflowError({ reason: approved.message });
              }
              yield* slackAt(round, "dispute-approved", ["white_check_mark"]);
            }
            const resumed = { ...watching, cursor: { ...watching.cursor, headOnly: kept } };
            woke = yield* watch(canApprove ? { ...resumed, approved: head } : resumed);
          }
        } else {
          const pinned = yield* Activity.make({
            name: `follow-pin-${round}`,
            success: PinnedHead,
            error: WorkflowError,
            execute: host.pinHead({ runId: run.id, target: asked.target, head }),
          });
          if ("refused" in pinned) {
            return yield* new WorkflowError({
              reason: `no checkout of ${label} at ${head}: ${pinned.refused}`,
            });
          }
          const reused = commentsOnly && affected.length === 0;
          const ran = !("moved" in pinned) && !reused;
          const changesNow =
            "moved" in pinned || commentsOnly
              ? ""
              : `${yield* changes(round)}${attached.length === 0 ? "" : `\n\n${formatReplies(attached)}`}`;
          if (ran) {
            yield* began(round);
          }
          const reviewed: SynthesisReport | null =
            "moved" in pinned
              ? null
              : reused
                ? last
                : yield* roundAt(
                    round,
                    changesNow,
                    true,
                    commentsOnly ? { findings: affected, replies: attached } : undefined,
                  );
          yield* Activity.make({
            name: `follow-close-${round}`,
            execute: Agents.pipe(
              Effect.flatMap((agents) => agents.halt(run.id)),
              Effect.asVoid,
            ),
          });
          if (ran) {
            yield* ended(round);
          }
          if (reviewed === null) {
            // WARNING: a moved pin journals its own discard, from the observation that moved it.
            if (!("moved" in pinned)) {
              yield* discarded(round);
            }
            yield* fact(
              `follow-moved-${round}`,
              `the head of ${label} moved while reviewing ${head}; nothing posted, the findings carry to the next round`,
            );
          } else {
            last = yield* postedAt(reviewed, round);
            ledger = last.findings;
            reviewedAt = head;
            if (followRefused !== "") {
              return { menu: last, at: round, refused: followRefused, refusal: followRefusal };
            }
          }
          if (reviewed === null || !cleanAt(reviewed)) {
            woke = yield* watch(watching);
          } else if (
            yield* Activity.make({
              name: `follow-approved-${round}`,
              success: Schema.Boolean,
              error: WorkflowError,
              execute: host.approvedAt({ target: asked.target, cwd: place.cwd, head }),
            })
          ) {
            yield* slackAt(round, "already-approved", ["white_check_mark"]);
            woke = yield* watch({ ...watching, approved: head });
          } else {
            const said = yield* askWhileWatching(
              {
                prompt: `Approve ${label} at ${head}?`,
                options: [{ id: APPROVE, recommended: true }, NOT_NOW],
              },
              { ...watching, name: `approve-${round}` },
            );
            if (said._tag !== "Answered") {
              woke = said;
            } else {
              const approved =
                said.answer === APPROVE
                  ? yield* Activity.make({
                      name: `follow-approve-${round}`,
                      success: Posted,
                      execute: host.approveReview({
                        runId: run.id,
                        attempt: `follow-approve-${round}`,
                        target: asked.target,
                        cwd: place.cwd,
                        head,
                      }),
                    })
                  : null;
              if (approved !== null) {
                yield* fact(`approve-said-${round}`, approved.message);
                if (!approved.ok) {
                  return yield* new WorkflowError({ reason: approved.message });
                }
                yield* slackAt(round, "approved", ["white_check_mark"]);
              }
              woke = yield* watch(
                approved?.ok === true ? { ...watching, approved: head } : watching,
              );
            }
          }
        }
        if (woke._tag === "Ended") {
          return { done: `${label} was ${woke.state}` };
        }
        forcePush = woke.change.forcePush === true;
        commentsOnly = !woke.change.newHead && woke.change.pipeline === null;
        changedComments = woke.change.comments;
        reading = yield* readAt(round + 1);
      }
    });

    const followed = !improving && (yield* following(1)) ? yield* followThrough : null;
    if (followed?.done !== undefined) {
      return followed.done;
    }
    let synthesis: SynthesisReport = improving
      ? {
          verdict: "findings",
          summary: "Earlier findings to improve",
          findings: [...(ledger ?? [])],
          dropped: [],
          fixed: [],
          disputed: [],
        }
      : (followed?.menu ??
        (yield* reviewRound(
          reviewPass({
            target: asked.target,
            plan: asked.plan ?? "",
            proves: asked.proves ?? "",
            previous: before,
            ledger: kind === "mr" ? (ledger ?? []) : undefined,
            head,
            changes: yield* changesAt(1, earlierHead),
            answered: "",
            risks: place.options.risks ?? "",
            at: 1,
            of: 1,
            disputed: [],
          }),
          { round: 1 },
        )));

    const persistedOf = (report: SynthesisReport) => {
      if (!improving || preserved.length === 0) {
        return report;
      }
      const findings = [...report.findings, ...preserved];
      return {
        ...report,
        findings,
        verdict: Arr.some(findings, (one) => one.status === "open" || one.status === "disputed")
          ? ("findings" as const)
          : ("clean" as const),
      } satisfies SynthesisReport;
    };

    if (improving) {
      yield* leaveReview(place.dir, persistedOf(synthesis));
      yield* fs.writeFileString(`${place.dir}/review-head`, head).pipe(Effect.orDie);
    }

    const inputs = {
      target: asked.target,
      target_kind: kind,
      plan: asked.plan ?? "",
      outcome: asked.proves ?? "",
    };
    const input = {
      run: { dir: place.dir, id: run.id },
      previous: { review: before, fix: "" },
      iteration: "1",
      max_iterations: "1",
      disputed: formatFindings([]),
      risks: riskLine(place.options.risks ?? ""),
      target_repo: Arr.join(repoArgs(parseMrTarget(asked.target)?.project ?? null), " "),
      mr: mrForgeFacts(asked.target) ?? NO_MR,
      base: DEFAULT_BASE,
      obstacle: "",
    };

    const agents = yield* Agents;
    // WARNING: a fix Collie ran is reviewed again at once; one handed to an agent Collie does not watch waits for the human.
    const reviewedAgain = (
      at: number,
      answered: string,
      fixedNow: ReadonlyArray<Pick<Finding, "file" | "title">> = [],
    ) =>
      Effect.gen(function* () {
        ledger = synthesis.findings;
        const earlier = head;
        head = kind === "mr" ? yield* headAt(at) : "";
        const changes = yield* changesAt(at, earlier);
        const earlierLocal = localHead;
        localHead = local ? yield* localHeadAt(at) : "";
        const settled = new Set(Arr.map([...fixedNow, ...disputed], findingKey));
        const delta =
          earlierLocal === "" || localHead === ""
            ? ""
            : yield* followUp({
                name: `review-changes-${at}`,
                target: asked.target,
                cwd: checkout,
                head: earlierLocal,
                now: localHead,
                open: Arr.filter(synthesis.findings, (one) => !settled.has(findingKey(one))),
              });
        const last = yield* fs
          .readFileString(`${place.dir}/${REVIEW_FILE}`)
          .pipe(Effect.orElseSucceed(() => ""));
        return yield* reviewRound(
          reviewPass({
            target: asked.target,
            plan: asked.plan ?? "",
            proves: asked.proves ?? "",
            previous: last,
            reviewers: improving ? `improve-${at}-` : undefined,
            ledger: kind === "mr" ? ledger : undefined,
            taken: improving && preserved.length > 0 ? reservedIds : undefined,
            preserved: improving && preserved.length > 0 ? preserved : undefined,
            head,
            changes,
            delta,
            answered,
            risks: place.options.risks ?? "",
            at,
            of: at + (fixing ? ROUNDS - rallied : 0),
            disputed: [...disputed],
          }),
          { round: at },
        );
      });

    const fixable = yield* Activity.make({
      name: "fixable",
      success: ReviewedBranch,
      execute: (reading !== null && reading.state !== "ok"
        ? Effect.succeed({ refused: `the forge is unavailable: ${reading.detail}` })
        : host.reviewedBranch(run.id)
      ).pipe(
        Effect.tap((answer) =>
          "refused" in answer
            ? host.record(run.id, `no fix can run here: ${answer.refused}`)
            : Effect.void,
        ),
      ),
    });
    const owned = kind !== "mr" || fixContext?.owned === true;
    let unfixable = !owned
      ? "Collie never pushes to someone else's branch"
      : "refused" in fixable
        ? fixable.refused
        : "";
    let handOff = owned && place.lineage.length > 1;

    let handed = false;
    let reviews = followed?.at ?? 1;
    let fixes = 0;
    let asks = 0;
    let fixing = improving;
    let rallied = 0;
    let seen: { readonly at: number; readonly keys: ReadonlyArray<string> } | null = null;
    let settled = "";
    let postRefusal = (followed !== null && "refused" in followed ? followed.refused : "") ?? "";
    let postBlocked: PostRefusal | null =
      followed !== null && "refusal" in followed ? (followed.refusal ?? null) : null;
    let disputed: ReadonlyArray<Finding> = [];
    const conflicts = new Set<string>();
    for (;;) {
      const resolved = Arr.filter(
        synthesis.findings,
        (one) => one.status === "fixed" || one.status === "obsolete",
      );
      disputed = Arr.filter(disputed, (one) => !Arr.some(resolved, (old) => sameFinding(old, one)));
      for (const conflict of conflictingDispositions(synthesis)) {
        const line = `review ${reviews}: ${conflict}`;
        if (conflicts.has(line)) {
          continue;
        }
        conflicts.add(line);
        yield* host.record(run.id, line);
      }
      disputed = remainingDisputes(disputed, synthesis);
      const split = splitDisputed(synthesis.findings, disputed);
      const round = settleRound({
        live: split.live,
        disputed: [...disputed, ...split.settled],
        at: reviews,
        seen,
      });
      const approve =
        Arr.every(
          persistedOf(synthesis).findings,
          (one) => one.status === "fixed" || one.status === "obsolete",
        ) &&
        disputed.length === 0 &&
        head !== "";
      const POST = approve ? `Post and approve ${Str.slice(0, 7)(head)}` : "Post";
      let chosen: string = FIX;
      if (fixing) {
        const firstImprovement = improving && fixes === 0 && round.go === "clean";
        if ((round.go !== "fix" && !firstImprovement) || rallied >= ROUNDS) {
          fixing = false;
          settled =
            round.go === "halt"
              ? `${round.halt}: ${round.reason}`
              : round.go === "clean"
                ? "nothing blocking is left"
                : `the rally ran ${ROUNDS} rounds and findings remain`;
          yield* host.record(run.id, `rally settled after review ${reviews}: ${settled}`);
          if (improving) {
            return settled;
          }
        }
      }
      if (!fixing) {
        const fixOffered = unfixable === "" || handOff;
        const canPost =
          kind === "mr" &&
          postBlocked !== "public_text" &&
          postBlocked !== "superseded" &&
          postBlocked !== "permanent";
        const superseded = postBlocked === "superseded";
        const offered = [
          ...(superseded
            ? [AGAIN]
            : handed
              ? [AGAIN]
              : split.live.length > 0 && fixOffered
                ? [FIX]
                : []),
          ...(superseded && !handed && split.live.length > 0 && fixOffered ? [FIX] : []),
          ...(unfixable === "" ? [IMPLEMENT] : []),
          ...(canPost ? [POST] : []),
          DONE,
        ];
        const [recommended] = Arr.filter(offered, (one) => one !== IMPLEMENT);
        chosen = yield* menu(
          ask({
            name: `post-${(asks += 1)}`,
            prompt: Arr.join(
              [
                "What next?",
                ...(postRefusal === "" ? [] : [postRefusal]),
                ...(settled === "" ? [] : [`The rally stopped: ${settled}.`]),
                ...(unfixable === ""
                  ? []
                  : [
                      fixOffered
                        ? `Only a live implementer can take a fix: ${unfixable}.`
                        : `No fix is offered: ${unfixable}.`,
                    ]),
              ],
              " ",
            ),
            options: Arr.map(offered, (id) => ({ id, recommended: id === recommended })),
          }),
          { round: asks },
        );
        settled = "";
        postRefusal = "";
        if (chosen === FIX) {
          fixing = true;
          rallied = 0;
          seen = null;
        }
      }
      if (chosen === FIX && round.go === "fix") {
        seen = { at: reviews, keys: round.keys };
      }
      if (chosen === DONE) {
        return `${synthesis.findings.length} finding(s), not posted`;
      }

      if (chosen === POST) {
        const note = reviewNote(persistedOf(synthesis), improving ? fullLedger : ledger, head);
        const outcome: {
          readonly value: SynthesisReport;
          readonly result: Schema.Schema.Type<typeof Posted>;
          readonly attempts: number;
          readonly exhausted: boolean;
        } =
          note === ""
            ? {
                value: synthesis,
                result: { ok: true, message: "no findings changed; no review note posted" },
                attempts: 0,
                exhausted: false,
              }
            : yield* withPublicReword({
                initial: synthesis,
                render: (current) =>
                  reviewNote(persistedOf(current), improving ? fullLedger : ledger, head),
                empty: () => ({
                  ok: true,
                  message: "no public findings left to post after rewording",
                }),
                publish: (rendered, attempt) =>
                  Effect.gen(function* () {
                    const noteFile =
                      attempt === 0
                        ? `${place.dir}/review-note.md`
                        : `${place.dir}/review-note-${reviews}-${asks}-reword-${attempt}.md`;
                    yield* fs.writeFileString(noteFile, rendered).pipe(Effect.orDie);
                    return yield* Activity.make({
                      name:
                        attempt === 0
                          ? `post-review-${reviews}-${asks}`
                          : `post-review-${reviews}-${asks}-reword-${attempt}`,
                      success: Posted,
                      execute: host.post({
                        runId: run.id,
                        target: asked.target,
                        cwd: place.cwd,
                        file: noteFile,
                        head,
                        round: reviews,
                      }),
                    });
                  }),
                reword: ({ attempt, maxAttempts, value, rendered, refusal }) =>
                  rewordReview({
                    operation: `post-reword-${reviews}-${asks}-${attempt}`,
                    review: value,
                    rendered,
                    refusal,
                    attempt,
                    maxAttempts,
                  }),
                validate: (candidate, initial) => mergeRewordedReview(initial, candidate),
              });
        const posted = outcome.result;
        if (posted.ok) {
          synthesis = outcome.value;
          if ("signature" in posted && posted.signature !== undefined) {
            const signature = posted.signature;
            synthesis = {
              ...synthesis,
              findings: Arr.map(synthesis.findings, (one) => ({
                ...one,
                note: one.note || signature,
              })),
            };
            yield* leaveReview(place.dir, persistedOf(synthesis));
          } else if (outcome.attempts > 0) {
            yield* leaveReview(place.dir, persistedOf(synthesis));
          }
        }
        yield* host.record(run.id, posted.message);
        if (posted.ok) {
          if (!approve) {
            return posted.message;
          }
          const approved = yield* Activity.make({
            name: `approve-review-${reviews}`,
            success: Posted,
            execute: host.approveReview({
              runId: run.id,
              attempt: `approve-review-${reviews}`,
              target: asked.target,
              cwd: place.cwd,
              head,
            }),
          });
          yield* host.record(run.id, approved.message);
          if (!approved.ok) {
            return yield* new WorkflowError({ reason: approved.message });
          }
          return `${posted.message}; ${approved.message}`;
        }
        postRefusal = outcome.exhausted
          ? `Could not post after ${outcome.attempts} automatic reword attempts: ${posted.message}`
          : posted.message;
        postBlocked = outcome.exhausted ? "public_text" : refusalOf(posted);
        continue;
      }

      if (chosen === IMPLEMENT) {
        const child = yield* children.start({
          invocation: "implement",
          workflow: "implement",
          input: { plan: place.dir },
        });
        yield* children.result(child);
        return `${synthesis.findings.length} finding(s), fixed in ${child.runId}`;
      }

      if (chosen === AGAIN) {
        handed = false;
        postBlocked = null;
        synthesis = yield* reviewedAgain((reviews += 1), "");
        continue;
      }

      fixes += 1;
      rallied += 1;
      const operation = fixes === 1 ? "fix" : `fix-${fixes}`;
      const to = yield* handOffWork({
        operation,
        role: "implementer",
        text: handOffText(place.dir, improving && preserved.length > 0 ? split.live : undefined),
        lineage: improving ? fixContext?.lineage : undefined,
      });
      if (to !== null) {
        yield* host.record(run.id, `${operation}: handed the findings to ${to}`);
        if (improving) {
          const changed = yield* watch({
            name: fixes === 1 ? "improved-head" : `improved-head-${fixes}`,
            target: asked.target,
            cwd: place.cwd,
            cursor: { head, seen: [], pipeline: "none", headOnly: true },
            author: to,
          });
          if (changed._tag === "Ended") {
            return `${mrLabel(asked.target)} was ${changed.state}`;
          }
          if (fixContext?.following) {
            return `findings handed to ${to}; the Follow-through reviews its push`;
          }
          synthesis = yield* reviewedAgain((reviews += 1), "");
          continue;
        }
        handed = true;
        fixing = false;
        continue;
      }
      const reviewed = yield* Activity.make({
        name: `${operation}-checkout`,
        success: ReviewedCheckout,
        execute: host
          .checkoutReviewed(run.id)
          .pipe(
            Effect.tap((answer) =>
              "refused" in answer
                ? host.record(run.id, `${operation}: nothing fixed, ${answer.refused}`)
                : Effect.void,
            ),
          ),
      });
      if ("refused" in reviewed) {
        fixing = false;
        unfixable = reviewed.refused;
        handOff = false;
        continue;
      }
      const forge = yield* host.mr({ cwd: reviewed.cwd });
      const fixWith = (fixOperation: string, findings: string) =>
        agentWork({
          operation: fixOperation,
          role: "implementer",
          pushes: true,
          clears: [
            `pushing new commits to ${reviewed.branch} on origin${forge.url === undefined ? "" : ` (${forge.url})`} with a plain push`,
          ],
          instructions: FIX_PROMPT,
          input: {
            inputs,
            ...input,
            branch: reviewed.branch,
            iteration: String(rallied),
            max_iterations: String(ROUNDS),
            findings,
            disputed: formatFindings(disputed),
          },
          output: FixOutputSchema,
        });
      const fixed = yield* fixingStep(
        // WARNING: a dispute raised again with no rebuttal is not work.
        fixWith(operation, formatFindings(split.live)),
        { round: fixes },
      );
      yield* host.record(
        run.id,
        `${operation}: fixed ${fixed.fixed.length}, disputed ${fixed.disputed.length}`,
      );
      if (improving && fixContext?.following) {
        return `fixed ${fixed.fixed.length}; the Follow-through reviews the pushed head`;
      }
      disputed = [
        ...disputed,
        ...Arr.filter(fixed.disputed, (one) => !Arr.some(disputed, (old) => sameFinding(old, one))),
      ];
      const unopened = yield* checkedBeforeReview({
        name: `${operation}-before-review`,
        cwd: reviewed.cwd,
        fix: fixWith,
      });
      if (unopened !== null) {
        fixing = false;
        settled = unopened.halted;
        yield* host.record(run.id, `rally settled after review ${reviews}: ${settled}`);
        continue;
      }
      postBlocked = null;
      synthesis = yield* reviewedAgain(
        (reviews += 1),
        agents.outputFor(run.id, operation),
        fixed.fixed,
      );
    }
  });

export const ReviewInputFields = {
  target: Schema.String,
  slack: Schema.optionalKey(Schema.String),
  improving: Schema.optionalKey(Schema.Boolean),
  plan: Schema.optionalKey(
    Schema.String.annotate({
      description: "The spec the change is held to; empty where there is none",
    }),
  ),
  proves: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "What kind of result the change has to prove (feature, bug, refactor, investigation, docs, migration), which decides the judgement the reviewer gives; empty for unclassified",
    }),
  ),
};

export default defineWorkflow({
  id: "review",
  connections: {
    uses: {
      slack: {
        with: "Reacts to the merge request's message as you",
        without: "Reviews without Slack reactions",
      },
      gitlab: {
        with: "Reads and answers the merge request",
        without: "Reviews the local diff only",
      },
      github: {
        with: "Reads and answers the pull request",
        without: "Reviews the local diff only",
      },
    },
  },
  title: "review — an MR, a branch diff, or the working tree",
  description:
    "Reviews a change — an MR, a branch diff or the working tree — in one complete review, and what happens next is your call: fix the findings here, hand them to a live implementer, run a full implement, or post the review to somebody else's merge request.",
  input: Schema.Struct(ReviewInputFields),
  output: Schema.String,
  agents: { roles: { implementer: IMPLEMENTER, reviewer: REVIEWER } },
  path: [reviewRound, menu],
  hints: { target: "diff-target", slack: "internal", improving: "internal" },
  follows: FOLLOW,
  outcome: { fixed: "review" },
  actions: [
    IMPROVE_ACTION,
    {
      id: "run-again",
      title: "Review again",
      workflow: "self",
      arguments: {},
      inputs: { target: "diff-target", previous: "run-id" },
      eligible: (facts) => facts.diffTarget !== null,
    },
    ...reviewFindingOffers,
  ],
  run: ({ input }) => runReview(input),
});

const reviewNote = (
  review: SynthesisReport,
  previous: ReadonlyArray<Finding> | undefined,
  head: string,
) => {
  if (previous === undefined) {
    return renderPublicReview(review);
  }
  const published = Arr.filter(previous, (one) => Boolean(one.note));
  if (previous.length > 0 && published.length === 0) {
    return renderPublicReview(review);
  }
  const shown = Arr.filter(review.findings, (one) => one.internal !== true);
  const added = Arr.filter(shown, (one) => !Arr.some(published, (old) => old.id === one.id));
  const changed = Arr.filter(shown, (one) =>
    Arr.some(published, (old) => old.id === one.id && old.status !== one.status),
  );
  if (added.length === 0 && changed.length === 0) {
    return "";
  }
  const stillOpen = Arr.filter(
    shown,
    (one) =>
      one.status === "open" &&
      Arr.some(published, (old) => old.id === one.id && old.status === "open"),
  );
  const allForLabels = [...previous, ...review.findings];
  const labels = publicFindingLabels(allForLabels);
  const labelFor = (finding: Finding) =>
    finding.id === undefined
      ? undefined
      : (labels.get(finding.id) ?? publicFindingLabel(finding.id));
  return (
    Arr.join(
      [
        ...(added.length === 0 ? [] : [formatPublicFindings(added, allForLabels)]),
        ...Arr.map(changed, (one) => {
          const label = labelFor(one);
          const prefix = label ? `${label}: ` : "";
          return `- ${prefix}${one.status}${one.rebuttal || one.reason ? ` — ${one.rebuttal || one.reason}` : ""}`;
        }),
        ...Arr.map(stillOpen, (one) => {
          const label = labelFor(one);
          return `- ${label ? `${label}: ` : ""}still open`;
        }),
        ...(Arr.every(shown, (one) => one.status === "fixed" || one.status === "obsolete")
          ? [`all findings fixed at \`${head}\``]
          : []),
      ],
      "\n\n",
    ) + "\n"
  );
};

const handOffText = (dir: string, selected?: ReadonlyArray<Finding>) =>
  Arr.join(
    selected === undefined
      ? [
          `A review of this work is ready in ${dir}/${REVIEW_FILE}, with its findings as JSON in`,
          `${dir}/${FINDINGS_FILE}. Apply it as a fix round: fix what it found, commit as you go,`,
          "and where you disagree with a finding say so with a reason rather than dropping it.",
        ]
      : [
          `A selected Improve round is ready in ${dir}/${REVIEW_FILE}, with the ledger in`,
          `${dir}/${FINDINGS_FILE}. Fix only these selected findings, commit as you go,`,
          "and leave all other ledger entries untouched:\n\n" + formatFindings(selected),
        ],
    " ",
  );
