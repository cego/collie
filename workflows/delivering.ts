import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import {
  Agents,
  FindingSchema,
  FixOutputSchema,
  Host,
  Run,
  WorkflowError,
  agentWork,
  baseFailuresOf,
  baselinesOwed,
  checkGapsOf,
  checkProof,
  evidenceGapsOf,
  findingKey,
  findingsIn,
  flakesOf,
  formatFindings,
  isBlocking,
  isOutcome,
  leaveOutstanding,
  owedLocally,
  recheckOwed,
  renderApproved,
  renderEvidence,
  rerunsOwed,
  sameTree,
  reviewGapsOf,
  settledChecks,
  settleFinalFix,
  step,
  stepFailed,
  wholeRunsOwed,
} from "collie";
import type {
  Finding,
  Snapshot,
  SynthesisReport,
  Template,
  Verification,
  VerifySpec,
} from "collie";
import { CommandLine } from "effect/process";
import { Result } from "effect";
import { Effect, FileSystem, Schema, Stream } from "effect";
import { connection } from "./connections.ts";
import { PUBLIC_REWORD_TEMPLATE, withPublicReword } from "./public-reword.ts";
import { WorkflowInstance } from "effect/workflow/WorkflowEngine";
import type { WorkflowEngine } from "effect/workflow/WorkflowEngine";
import * as Workflow from "effect/workflow/Workflow";
import * as Activity from "effect/workflow/Activity";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const ROUNDS = 4;

export const Tree = Schema.Struct({ head: Schema.String, fingerprint: Schema.String });

const UnsettledFindings = Schema.Struct({
  findings: Schema.Array(FindingSchema),
});
const UnsettledFindingsJson = Schema.fromJsonString(UnsettledFindings);
const Noted = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.String,
  publicTextRefused: Schema.optionalKey(Schema.Boolean),
});

const renderUnsettled = (findings: ReadonlyArray<Finding>) => {
  const items = Arr.filter(findings, (one) => one.internal !== true);
  if (items.length === 0) {
    return "";
  }
  return `Delivery left these unsettled:\n\n${Arr.join(
    Arr.map(items, (one) => `- ${one.title}${one.detail ? `: ${one.detail}` : ""}`),
    "\n",
  )}`;
};

const CiFailed = Schema.Struct({
  name: Schema.String,
  job: Schema.String,
  url: Schema.NullOr(Schema.String),
  log: Schema.NullOr(Schema.String),
  unproved: Schema.String,
});

export const gate = step({
  id: "checks",
  title: "Checks",
  description: "Collie runs every check on the tree, and the implementer fixes what they lack.",
  kind: "check",
  produces: "evidence",
});
export const mergeRequest = step({
  id: "merge-request",
  title: "Merge request",
  description: "The implementer pushes the branch and opens its merge request, citing the checks.",
  kind: "agent",
  role: "implementer",
  produces: "merge-request",
});
const ciFix = step({
  id: "ci-fix",
  title: "CI fix",
  description: "The implementer fixes what a CI job failed on the merge request's head.",
  kind: "agent",
  role: "implementer",
});

type Needs =
  | Run
  | Agents
  | Host
  | WorkflowEngine
  | WorkflowInstance
  | FileSystem.FileSystem
  | ChildProcessSpawner.ChildProcessSpawner;

export const remoteHead = (cwd: string, branch: string) =>
  Effect.gen(function* () {
    if (branch === "") {
      return { ok: true, head: null } as const;
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make("git", ["ls-remote", "--exit-code", "origin", `refs/heads/${branch}`], {
        cwd,
        extendEnv: true,
      }),
    );
    const text = (stream: typeof handle.stdout) => Stream.mkString(Stream.decodeText(stream));
    const [listed, said, code] = yield* Effect.all(
      [text(handle.stdout), text(handle.stderr), handle.exitCode],
      { concurrency: "unbounded" },
    );
    // WARNING: --exit-code: 2 is no such ref; any other non-zero means origin did not answer.
    if (code === 2) {
      return { ok: true, head: null } as const;
    }
    if (code !== 0) {
      return { ok: false, reason: Str.trim(said) || `git ls-remote exited ${code}` } as const;
    }
    return { ok: true, head: Str.split(Str.trim(listed), "\t")[0] || null } as const;
  }).pipe(
    Effect.scoped,
    Effect.catch((cause) => Effect.succeed({ ok: false, reason: String(cause) } as const)),
  );

type Told = Readonly<Record<string, Schema.Json>> & {
  readonly inputs: Readonly<Record<string, Schema.Json>> & { readonly outcome: string };
  readonly verify: string;
};

interface Fixing {
  readonly iteration: string;
  readonly max_iterations: string;
  readonly findings: string;
}

interface Opening {
  readonly evidence: string;
  readonly unreviewed: string;
  readonly unsettled: string;
  readonly mr: {
    readonly forge: string;
    readonly noun: string;
    readonly assignee: string;
    readonly template: string;
    readonly issues: string;
    readonly existing: string;
    readonly publish: string;
  };
  readonly target_repo: string;
}

interface Opened {
  readonly verdict: "clean" | "findings";
  readonly findings?: ReadonlyArray<Finding>;
  readonly mr_url?: string | null;
  readonly pushed: boolean;
}

export interface Reviewed {
  readonly unreviewed: string;
  readonly unsettled: ReadonlyArray<string>;
  readonly disputes: ReadonlyArray<Finding>;
  readonly reviewed: SynthesisReport;
  readonly on?: Snapshot;
}

export interface Delivery<I extends Told, O extends Opened> {
  readonly cwd: string;
  readonly source: { readonly value: string; readonly kind: string };
  readonly agent: string;
  readonly role: string;
  readonly input: I;
  readonly checksNow: Effect.Effect<string, never, Needs>;
  readonly prompts: {
    readonly fix: Template<I & Fixing>;
    readonly ciFix: Template<I & Fixing>;
    readonly mr: Template<I & Opening>;
  };
  readonly opened: Schema.Codec<O, unknown, never, never>;
  readonly outcome: Effect.Effect<string, never, Needs>;
  readonly outcomeJournaled: Effect.Effect<string, never, Needs>;
  readonly outputs: () => Parameters<typeof evidenceGapsOf>[0]["outputs"];
  readonly roots: ReadonlyArray<string>;
  readonly rallied: Reviewed;
  readonly integrate: (operation: string) => Effect.Effect<unknown, WorkflowError, Needs>;
  readonly review: Effect.Effect<
    (answered: string) => Effect.Effect<SynthesisReport, WorkflowError, Needs>,
    WorkflowError,
    Needs
  >;
  readonly moved?: (fix: {
    readonly pass: "gate" | "ci";
    readonly round: number;
  }) => Effect.Effect<Pick<Reviewed, "reviewed" | "on">, WorkflowError, Needs>;
}

const stalledFix = (
  before: typeof Tree.Type | undefined,
  after: typeof Tree.Type | undefined,
  findings: ReadonlyArray<Finding>,
  fixed: typeof FixOutputSchema.Type,
) => {
  const disputed = new Set(Arr.map(fixed.disputed ?? [], findingKey));
  return (
    before !== undefined &&
    after !== undefined &&
    sameTree(after, before) &&
    (fixed.fixed ?? []).length === 0 &&
    Arr.every(findings, (one) => disputed.has(findingKey(one)))
  );
};

const spawned = (granted: ReadonlyArray<VerifySpec>, verifications: ReadonlyArray<Verification>) =>
  Arr.map(granted, (spec) => {
    const ran = Option.getOrUndefined(
      Arr.findLast(
        verifications,
        (one) => one.name === spec.name && one.by === "collie" && one.test === undefined,
      ),
    );
    return ran === undefined
      ? spec
      : { ...spec, executable: ran.executable, argv: ran.argv, cwd: ran.cwd };
  });

export const deliver = <I extends Told, O extends Opened>(ask: Delivery<I, O>) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const agents = yield* Agents;
    const runId = (yield* Run).id;
    const { cwd, rallied } = ask;
    let latest: Pick<Reviewed, "reviewed" | "on"> = rallied;
    const { dir } = yield* host.place(runId);
    const treeNow = Effect.map(host.evidence(runId, cwd), ({ final }) => ({
      head: final.head_sha,
      fingerprint: final.fingerprint,
    }));

    // WARNING: an Output saying tests pass is a claim; a journaled pass bound to this tree is evidence.
    let passes = 0;
    let reruns = 0;
    let passed: ReadonlyArray<string> = [];
    const readGaps = Effect.fn("deliver.readGaps")(function* (
      approved: ReadonlyArray<VerifySpec>,
      { reviewed, on }: Pick<Reviewed, "reviewed" | "on">,
    ) {
      const now = yield* ask.outcome;
      const asked = {
        kind: isOutcome(now) ? now : ("unspecified" as const),
        evidence: yield* host.evidence(runId, cwd),
        approved,
        outputs: { ...ask.outputs(), synthesize: { ...reviewed } },
        reviewed: ["synthesize"],
        reviewedOn: on === undefined ? undefined : { synthesize: on },
        roots: ask.roots,
        tickets: [],
      };
      return {
        gaps: evidenceGapsOf(asked),
        fixable: checkGapsOf(asked),
        reviewable: reviewGapsOf(asked),
      };
    });
    const gapsNow = Effect.fn("deliver.gapsNow")(function* (
      why: {
        readonly pass: "gate" | "recheck" | "fix";
        readonly round?: number;
      },
      since?: typeof Tree.Type,
    ) {
      passes += 1;
      const pass = yield* Activity.make({
        name: `gate.${passes}`,
        success: Schema.Struct({
          gaps: Schema.Array(Schema.String),
          // WARNING: a pass journaled before gaps were told apart handed a fix every gap.
          fixable: Schema.optionalKey(Schema.Array(Schema.String)),
          passed: Schema.Array(Schema.String),
          tree: Schema.optionalKey(Tree),
        }),
        execute: Effect.gen(function* () {
          const checks = yield* host.approved(runId);
          const now = [...passed];
          const journal = { ...(yield* host.evidence(runId, cwd)), approved: checks };
          // WARNING: on a tree a fix left as it was, its records stand; only a check with none runs.
          const unmoved = since !== undefined && sameTree(since, journal.final);
          const whole = why.pass === "recheck" ? wholeRunsOwed(journal) : null;
          for (const spec of owedLocally(checks)) {
            if (now.includes(spec.name)) {
              continue;
            }
            if (whole !== null && !whole.includes(spec.name)) {
              continue;
            }
            if (unmoved && checkProof(journal, spec.name, "collie").last !== undefined) {
              continue;
            }
            const ran = yield* host.verify({ runId, name: spec.name, cwd, ...why });
            if (ran.result === "pass") {
              now.push(spec.name);
            }
          }
          const { final } = yield* host.evidence(runId, cwd);
          return {
            ...(yield* readGaps(checks, latest)),
            passed: now,
            tree: { head: final.head_sha, fingerprint: final.fingerprint },
          };
        }).pipe(Effect.orDie),
      });
      passed = pass.passed;
      return { gaps: pass.gaps, fixable: pass.fixable ?? pass.gaps, tree: pass.tree };
    });
    // WARNING: a Flake, or a test failing at the base too, is neither a gap nor a pass.
    const settleTests = Effect.gen(function* () {
      const approved = yield* host.approved(runId);
      for (const { check, test } of rerunsOwed({
        ...(yield* host.evidence(runId, cwd)),
        approved,
      })) {
        yield* host.verify({ runId, name: check, cwd, pass: "rerun", test });
      }
      // WARNING: a base that cannot be reached exempts nothing.
      for (const { check, test } of baselinesOwed({
        ...(yield* host.evidence(runId, cwd)),
        approved,
      })) {
        yield* host
          .verify({ runId, name: check, cwd, at: "default-base", test })
          .pipe(Effect.ignore);
      }
      return approved;
    });
    const settleFailed = Effect.fn("deliver.settleFailed")(function* (gaps: {
      readonly gaps: ReadonlyArray<string>;
      readonly fixable: ReadonlyArray<string>;
      readonly tree?: { readonly head: string; readonly fingerprint: string };
    }) {
      if (gaps.fixable.length === 0) {
        return gaps;
      }
      reruns += 1;
      const reread = yield* Activity.make({
        name: `rerun.${reruns}`,
        success: Schema.Struct({
          gaps: Schema.Array(Schema.String),
          fixable: Schema.Array(Schema.String),
        }),
        execute: settleTests.pipe(
          Effect.flatMap((approved) => readGaps(approved, latest)),
          Effect.orDie,
        ),
      });
      return { ...reread, tree: gaps.tree };
    });
    const { unreviewed, stalled } = yield* gate(
      Effect.gen(function* () {
        let gaps = yield* settleFailed(yield* gapsNow({ pass: "gate" }));
        // WARNING: a check that fails then passes on the same tree is a flake; a Run ending on one proved nothing.
        if (gaps.fixable.length > 0) {
          gaps = yield* settleFailed(yield* gapsNow({ pass: "recheck" }));
        }
        let unreviewed = rallied.unreviewed;
        let fixes = 0;
        let stalled: { readonly at: number; readonly disputed: ReadonlyArray<Finding> } | null =
          null;
        for (; gaps.fixable.length > 0 && fixes < ROUNDS && stalled === null; fixes++) {
          const at = fixes + 1;
          const before = gaps.tree;
          passed = [];
          const atBase = Arr.map(
            baseFailuresOf({
              ...(yield* host.evidence(runId, cwd)),
              approved: yield* host.approved(runId),
            }),
            ({ check, name, file }) => `${check}: ${name} (${file})`,
          );
          const findings = Arr.map(gaps.fixable, (gap) => ({
            severity: "blocker",
            title: gap,
            detail: `Collie read this Run's checks on this tree, and this is what is still unproved.${
              atBase.length === 0
                ? ""
                : ` These also fail where this branch leaves the default branch, so they are not yours to fix: ${Arr.join(atBase, "; ")}.`
            }`,
          }));
          const fixed = yield* agentWork({
            operation: `gate-fix-${at}`,
            agent: ask.agent,
            role: ask.role,
            pushes: true,
            instructions: ask.prompts.fix,
            input: {
              ...ask.input,
              verify: yield* ask.checksNow,
              iteration: String(at),
              max_iterations: String(ROUNDS),
              findings: formatFindings(findings),
            },
            output: FixOutputSchema,
          });
          let reviewedAgain = false;
          if (ask.moved !== undefined) {
            const after = yield* Activity.make({
              name: `gate-tree.${at}`,
              success: Tree,
              execute: treeNow,
            });
            if (before === undefined || !sameTree(after, before)) {
              latest = yield* ask.moved({ pass: "gate", round: at });
              reviewedAgain = true;
            }
          }
          gaps = yield* settleFailed(yield* gapsNow({ pass: "fix", round: at }, before));
          if (stalledFix(before, gaps.tree, findings, fixed)) {
            stalled = { at, disputed: fixed.disputed ?? [] };
          }
          if (reviewedAgain) {
            unreviewed = "";
            continue;
          }
          const settled = settleFinalFix(findings, fixed, yield* host.evidence(runId, cwd));
          unreviewed = Arr.join(
            Arr.filter(
              [
                unreviewed,
                settled.ok
                  ? `gate fix ${at}: ${settled.attestation}`
                  : `gate fix ${at}, not re-reviewed: ${Arr.join(settled.reasons, "; ")}`,
              ],
              (line) => line !== "",
            ),
            "\n",
          );
        }
        const { final } = yield* host.evidence(runId, cwd);
        const review = yield* ask.review;
        const proofKey = yield* Activity.idempotencyKey(
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
            final,
            approved: yield* host.approved(runId),
          }).pipe(Effect.orDie),
        );
        yield* Activity.make({
          name: `proof.${proofKey}`,
          success: Schema.Void,
          error: WorkflowError,
          execute: Effect.gen(function* () {
            const approved = yield* host.approved(runId);
            let reviewed = latest;
            const disputed = new Set(Arr.map(stalled?.disputed ?? [], findingKey));
            const undisputed = (gap: string) => !disputed.has(findingKey({ title: gap }));
            const reading = Effect.suspend(() => readGaps(approved, reviewed)).pipe(
              Effect.map(({ gaps, fixable, reviewable }) => ({
                gaps: Arr.filter(gaps, undisputed),
                fixable: Arr.filter(fixable, undisputed),
                reviewable,
              })),
            );
            const rely = Effect.fn("deliver.rely")(function* (resumed: boolean) {
              const journal = { ...(yield* host.evidence(runId, cwd)), approved };
              const settled = settledChecks(journal);
              const whole = recheckOwed(journal);
              for (const spec of Arr.filter(
                owedLocally(approved),
                (one) => !settled.includes(one.name),
              )) {
                const proof = checkProof(journal, spec.name, "collie");
                const relied =
                  proof.state === "passed" || resumed || whole.includes(spec.name)
                    ? yield* host.verify({ runId, name: spec.name, cwd, pass: "recheck" })
                    : proof.last;
                if (relied !== undefined) {
                  yield* host.record(
                    runId,
                    `proof: ${spec.name} relies on verification ${relied.id}`,
                  );
                }
              }
              yield* settleTests;
            });
            const fs = yield* FileSystem.FileSystem;
            const unprovedPark = `${dir}/proof-parked-unproved`;
            const resumed = yield* fs.exists(unprovedPark).pipe(Effect.orDie);
            yield* rely(resumed);
            if (resumed) {
              yield* fs.remove(unprovedPark).pipe(Effect.orDie);
            }
            if (stalled !== null) {
              const standing = Arr.filter(
                (yield* readGaps(approved, reviewed)).fixable,
                (gap) => !undisputed(gap),
              );
              if (standing.length > 0) {
                yield* host.record(
                  runId,
                  `outcome unproved: ${Arr.join(standing, "; ")}; gate fix ${stalled.at} disputed them and changed nothing`,
                );
              }
            }
            let missing = yield* reading;
            if (missing.fixable.length > 0) {
              yield* fs.writeFileString(unprovedPark, "").pipe(Effect.orDie);
              const why = `Outcome unproved after ${fixes} gate fixes: ${Arr.join(missing.gaps, "; ")}. Repair the checks, then resume ${runId}.`;
              yield* stepFailed(why);
              yield* host.parked(runId, why, "gate-fix-unproved");
              return yield* Workflow.suspend(yield* WorkflowInstance);
            }
            const reviewedAgain = missing.reviewable.length > 0;
            if (reviewedAgain) {
              // WARNING: checks that passed before a merge prove nothing about the tree after it.
              const checked = (yield* host.evidence(runId, cwd)).final;
              yield* ask.integrate("merge-proof");
              const now = (yield* host.evidence(runId, cwd)).final;
              if (!sameTree(now, checked)) {
                yield* rely(false);
              }
              reviewed = {
                on: (yield* host.evidence(runId, cwd)).final,
                reviewed: yield* review(
                  fixes === 0 ? "" : agents.outputFor(runId, `gate-fix-${fixes}`),
                ),
              };
              missing = yield* reading;
            }
            if (missing.gaps.length > 0) {
              return yield* new WorkflowError({
                reason: `Outcome ${reviewedAgain ? "still unproved after a fresh review" : "unproved, and no reviewer can change that"}: ${Arr.join(missing.gaps, "; ")}. Continue with a follow-up Run to repair the work.`,
              });
            }
            yield* host.parked(runId, null);
          }),
        });
        return { unreviewed, stalled };
      }),
    );
    // WARNING: a dispute the human settles stays counted at its own severity, whatever review wrote last.
    if (rallied.disputes.length > 0) {
      const disputedKeys = new Set(Arr.map(rallied.disputes, findingKey));
      const onFile = yield* findingsIn(dir);
      yield* leaveOutstanding(dir, [
        ...Arr.filter(onFile, (one) => !disputedKeys.has(findingKey(one))),
        ...rallied.disputes,
      ]);
    }
    const checks = yield* host.approved(runId);
    const journal = { ...(yield* host.evidence(runId, cwd)), approved: checks };
    const flakes = flakesOf(journal);
    // WARNING: failed before this Run changed anything and still fails: reported, never passed.
    const preexisting = baseFailuresOf(journal);
    const unsettled = [
      ...rallied.unsettled,
      ...Arr.map(
        stalled?.disputed ?? [],
        (one) =>
          `${one.title}: gate fix ${stalled!.at} disputed it and changed nothing${one.reason ? `: ${one.reason}` : ""}`,
      ),
      ...Arr.map(
        flakes,
        ({ check, name, file }) =>
          `${check}: ${name} (${file}) failed, then passed when run again alone on the same tree — a Flake, so this Run has not settled it.`,
      ),
      ...Arr.map(
        preexisting,
        ({ check, name, file, at }) =>
          `${check}: ${name} (${file}) also fails at ${pipe_(at, Str.slice(0, 12))}, where this branch leaves the default branch, so it failed before this Run's changes.`,
      ),
    ];
    if (unsettled.length > 0) {
      yield* Activity.make({
        name: "unsettled",
        execute: host.record(runId, `unsettled: ${Arr.join(unsettled, "; ")}`),
      });
    }
    const nothing = yield* Activity.make({
      name: "nothing-to-land",
      success: Schema.NullOr(Schema.String),
      execute: host.nothingToLand(runId, cwd),
    });
    if (nothing !== null) {
      return { nothing };
    }
    const leftToCi = Arr.filter(checks, (spec) => spec.ci !== undefined);
    const mrUrl = yield* mergeRequest(
      Effect.gen(function* () {
        const ready = yield* host.mr({ cwd, source: ask.source });
        if (!ready.ok) {
          const head = pipe_((yield* host.evidence(runId, cwd)).final.head_sha, Str.slice(0, 12));
          const unproved = Arr.map(
            leftToCi,
            (spec) =>
              ` ${spec.name} is left to CI and unproved: job ${spec.ci} on ${head} cannot be read without one.`,
          );
          const reason = `Cannot open the merge request: ${ready.reason}.${Arr.join(unproved, "")} Repair it, then resume ${runId}.`;
          yield* host.record(runId, reason);
          yield* stepFailed(reason);
          yield* host.parked(runId, reason, ready.cause);
          return yield* Workflow.suspend(yield* WorkflowInstance);
        }

        const settledEvidence = yield* host.evidence(runId, cwd);
        const linear = yield* connection("linear", "connection.mr-linear");
        const fs = yield* FileSystem.FileSystem;
        // WARNING: a park per attempt, so a resume asks again rather than replaying the undone Output.
        const parkedAt = (attempt: number) => `${dir}/mr-parked-${attempt}`;
        let attempt = 1;
        while (yield* fs.exists(parkedAt(attempt)).pipe(Effect.orDie)) {
          attempt += 1;
        }
        const remoteBefore = yield* Activity.make({
          name: attempt === 1 ? "mr-remote-head" : `mr-remote-head-${attempt}`,
          success: Schema.NullOr(Schema.String),
          execute: Effect.gen(function* () {
            const read = yield* remoteHead(cwd, ready.branch ?? "");
            if (read.ok) {
              return read.head;
            }
            const reason = `Cannot read ${ready.branch}'s head on origin: ${read.reason}. Repair it, then resume ${runId}.`;
            yield* host.record(runId, reason);
            yield* stepFailed(reason);
            yield* host.parked(runId, reason, "forge-unavailable");
            return yield* Workflow.suspend(yield* WorkflowInstance);
          }),
        });
        const opened = yield* agentWork({
          operation: attempt === 1 ? "mr" : `mr-${attempt}`,
          agent: ask.agent,
          role: ask.role,
          pushes: true,
          // WARNING: not merging: only a message of its own asks for that.
          clears: !ready.branch
            ? []
            : [
                `pushing ${ready.branch} to origin${ready.url === undefined ? "" : ` (${ready.url})`}`,
                `opening or updating its ${ready.noun ?? "merge request"} there`,
              ],
          instructions: ask.prompts.mr,
          input: {
            ...ask.input,
            inputs: { ...ask.input.inputs, outcome: yield* ask.outcomeJournaled },
            verify: renderApproved(spawned(checks, settledEvidence.verifications)),
            // WARNING: read after the gate settled, so the merge request cites the passing runs.
            evidence: renderEvidence(settledEvidence),
            unreviewed,
            unsettled: Arr.join(
              Arr.map(unsettled, (line) => `- ${line}`),
              "\n",
            ),
            mr: {
              forge: ready.forge ?? "GitLab",
              noun: ready.noun ?? "merge request",
              assignee: ready.assignee,
              template: ready.template,
              issues: linear.state === "ok" ? Arr.join(ready.issues, ", ") : "",
              existing: ready.existing ?? "",
              publish: Result.getOrThrow(CommandLine.join(["collie", "run", "publish", runId])),
            },
            target_repo: ready.repository ? `--repo ${ready.repository}` : "",
          },
          output: ask.opened,
        });
        const blocking = Arr.filter(opened.findings ?? [], isBlocking);
        const minor = Arr.filter(opened.findings ?? [], (one) => !isBlocking(one));
        const undone = [
          ...(!opened.pushed ? ["the branch was not pushed"] : []),
          ...(!opened.mr_url ? ["no merge request URL was reported"] : []),
          ...Arr.map(blocking, (finding) => finding.title),
        ];
        if (undone.length > 0 || !opened.mr_url) {
          const reason = `Merge request delivery is undone: ${Arr.join(undone, "; ")}. Repair it, then resume ${runId}.`;
          yield* fs.writeFileString(parkedAt(attempt), "").pipe(Effect.orDie);
          yield* host.record(runId, reason);
          yield* stepFailed(reason);
          yield* host.parked(runId, reason, "step-failed");
          return yield* Workflow.suspend(yield* WorkflowInstance);
        }
        yield* host.mergeRequest(runId, opened.mr_url);
        if (minor.length > 0) {
          yield* Activity.make({
            name: attempt === 1 ? "mr-unsettled" : `mr-unsettled-${attempt}`,
            execute: Effect.forEach(minor, (one) => host.record(runId, `unsettled: ${one.title}`), {
              discard: true,
            }),
          });
        }
        const publicFindings: ReadonlyArray<Finding> = Arr.filter(
          minor,
          (one) => one.internal !== true,
        );
        if (publicFindings.length > 0) {
          const baseName = attempt === 1 ? "mr-unsettled-note" : `mr-unsettled-note-${attempt}`;
          const rewordBase =
            attempt === 1 ? "mr-unsettled-reword" : `mr-unsettled-${attempt}-reword`;
          const outcome = yield* withPublicReword({
            initial: publicFindings,
            render: renderUnsettled,
            empty: () => ({
              ok: true,
              message: "no public unsettled findings left to post after rewording",
            }),
            publish: (rendered, rewordAttempt) =>
              Activity.make({
                name: rewordAttempt === 0 ? baseName : `${baseName}-reword-${rewordAttempt}`,
                success: Noted,
                execute: Effect.gen(function* () {
                  const posted = yield* host.note({ runId, cwd, body: rendered });
                  if (posted.ok || posted.publicTextRefused === true) {
                    return posted;
                  }
                  const reason = `Cannot note what delivery left unsettled on ${opened.mr_url}: ${posted.message}. Repair it, then resume ${runId}.`;
                  yield* host.record(runId, reason);
                  yield* stepFailed(reason);
                  yield* host.parked(runId, reason, "forge-unavailable");
                  return yield* Workflow.suspend(yield* WorkflowInstance);
                }),
              }),
            reword: ({ attempt: rewordAttempt, maxAttempts, value, rendered, refusal }) =>
              agentWork({
                operation: `${rewordBase}-${rewordAttempt}`,
                agent: ask.agent,
                role: ask.role,
                instructions: PUBLIC_REWORD_TEMPLATE,
                input: {
                  attempt: String(rewordAttempt),
                  max_attempts: String(maxAttempts),
                  refusal,
                  offending: rendered,
                  guidance: Arr.join(
                    [
                      "Return `findings` with the human-facing `title` and `detail` rewritten for the target repository's own readers, or mark purely Collie-process findings `internal: true`.",
                      "",
                      "Current unsettled findings JSON:",
                      Result.getOrThrow(
                        Schema.encodeResult(UnsettledFindingsJson)({ findings: value }),
                      ),
                    ],
                    "\n",
                  ),
                },
                output: UnsettledFindings,
              }).pipe(Effect.map((rewritten) => rewritten.findings)),
          });
          if (outcome.result.ok) {
            yield* host.parked(runId, null);
          } else {
            const reason = outcome.exhausted
              ? `Cannot note what delivery left unsettled on ${opened.mr_url} after ${outcome.attempts} automatic reword attempts: ${outcome.result.message}. Reword the public finding or mark it internal, then resume ${runId}.`
              : `Cannot note what delivery left unsettled on ${opened.mr_url}: ${outcome.result.message}. Repair it, then resume ${runId}.`;
            if (outcome.result.publicTextRefused) {
              yield* fs.writeFileString(parkedAt(attempt), "").pipe(Effect.orDie);
            }
            yield* host.record(runId, reason);
            yield* stepFailed(reason);
            yield* host.parked(
              runId,
              reason,
              outcome.result.publicTextRefused ? "step-failed" : "forge-unavailable",
            );
            return yield* Workflow.suspend(yield* WorkflowInstance);
          }
        }
        yield* Activity.make({
          name: "mr-pipeline",
          execute: Effect.gen(function* () {
            const head = (yield* host.evidence(runId, cwd)).final.head_sha;
            if (head !== remoteBefore) {
              return;
            }
            const at = pipe_(head, Str.slice(0, 12));
            const answer = yield* host.startPipeline({ runId, cwd });
            if (answer._tag === "Failed") {
              const reason = `Cannot start a pipeline on ${at}: ${answer.reason}. Repair it, then resume ${runId}.`;
              yield* host.record(runId, reason);
              yield* stepFailed(reason);
              yield* host.parked(runId, reason, "forge-unavailable");
              return yield* Workflow.suspend(yield* WorkflowInstance);
            }
            yield* host.record(
              runId,
              answer._tag === "Started"
                ? `pipeline: started ${answer.url} on ${at}`
                : answer._tag === "Has"
                  ? `pipeline: ${at} already has ${answer.url}`
                  : answer._tag === "Unneeded"
                    ? `pipeline: none started on ${at}: ${answer.why}`
                    : `pipeline: none on ${at}: the project's CI gives it none: ${answer.message}`,
            );
            yield* host.parked(runId, null);
          }),
        });
        return opened.mr_url;
      }),
    );
    const told = (line: string) =>
      Effect.gen(function* () {
        yield* host.record(runId, line);
        const posted = yield* host.note({ runId, cwd, body: line });
        if (!posted.ok) {
          yield* host.record(runId, `note not posted: ${posted.message}`);
        }
        return posted;
      });
    let ciFixes = 0;
    let blocked: { readonly why: string; readonly unmoved: boolean } | null = null;
    while (leftToCi.length > 0) {
      const read = yield* Activity.make({
        name: `ci-proof.${ciFixes}`,
        success: Schema.Struct({ failed: Schema.Array(CiFailed), tree: Tree }),
        execute: Effect.gen(function* () {
          const unproved: Array<string> = [];
          const failed: Array<typeof CiFailed.Type> = [];
          for (const spec of leftToCi) {
            const job = spec.ci ?? "";
            const read = yield* host.ciJob({
              runId,
              cwd,
              name: spec.name,
              wait: true,
              settle: blocked?.unmoved !== true,
            });
            if ("proved" in read) {
              const flaked = read.proved.job?.flaked ?? [];
              if (read.retried === true) {
                yield* told(
                  `unsettled: ${spec.name}: job ${job} failed on ${pipe_(read.proved.end.head_sha, Str.slice(0, 12))}${
                    flaked.length === 0
                      ? ", naming no failed test"
                      : ` in ${flaked.length === 1 ? "test" : "tests"} ${Arr.join(
                          Arr.map(flaked, (one) => `"${one.name}"`),
                          ", ",
                        )}`
                  }, then passed when retried — a flake, so it is not settled.`,
                );
              }
            } else if (read.before !== undefined) {
              yield* told(
                read.before.branch === undefined
                  ? `unsettled: ${spec.name}: job ${job} also fails at ${pipe_(read.before.at, Str.slice(0, 12))}, where this branch leaves its target branch, so it failed before this branch's changes (failed there too: ${Arr.join(read.before.jobs, ", ")}).`
                  : `unsettled: ${spec.name}: job ${job} also fails on its target branch ${read.before.branch} at ${pipe_(read.before.at, Str.slice(0, 12))}${read.before.url === null ? "" : ` (${read.before.url})`}, so the failure is the target's, not this branch's (failed there too: ${Arr.join(read.before.jobs, ", ")}).`,
              );
            } else if (read.state === "failed") {
              failed.push({
                name: spec.name,
                job,
                url: read.url,
                log: read.log,
                unproved: read.unproved,
              });
            } else {
              unproved.push(read.unproved);
            }
          }
          if (yield* host.stopRequested(runId)) {
            return yield* Workflow.suspend(yield* WorkflowInstance);
          }
          const why =
            unproved.length > 0
              ? `Outcome unproved: ${Arr.join([...unproved, ...Arr.map(failed, (one) => one.unproved)], "; ")}`
              : blocked !== null && failed.length > 0
                ? `${blocked.why}: ${Arr.join(
                    Arr.map(failed, (one) => one.unproved),
                    "; ",
                  )}`
                : null;
          if (why !== null) {
            const reason = `${why}. Repair it, then resume ${runId}.`;
            yield* host.record(runId, reason);
            yield* host.parked(
              runId,
              reason,
              unproved.length > 0 ? "ci-job-absent" : "gate-fix-unproved",
            );
            return yield* Workflow.suspend(yield* WorkflowInstance);
          }
          yield* host.parked(runId, null);
          return { failed, tree: yield* treeNow };
        }),
      });
      if (read.failed.length === 0) {
        break;
      }
      ciFixes += 1;
      const at = ciFixes;
      const findings = Arr.map(read.failed, (one) => ({
        severity: "blocker",
        title: `${one.name}: its CI job ${one.job} failed`,
        detail: `${one.unproved}. On ${pipe_(read.tree.head, Str.slice(0, 12))}, the merge request's head: ${one.url ?? "the forge gave no URL"}. Its log: ${one.log ?? "the forge gave no command for it"}`,
      }));
      const fixed = yield* ciFix(
        agentWork({
          operation: `ci-fix-${at}`,
          agent: ask.agent,
          role: ask.role,
          pushes: true,
          instructions: ask.prompts.ciFix,
          input: {
            ...ask.input,
            verify: yield* ask.checksNow,
            iteration: String(at),
            max_iterations: String(ROUNDS),
            findings: formatFindings(findings),
          },
          output: FixOutputSchema,
        }),
        { round: at, of: ROUNDS },
      );
      const after = yield* Activity.make({
        name: `ci-tree.${at}`,
        success: Tree,
        execute: treeNow,
      });
      if (stalledFix(read.tree, after, findings, fixed)) {
        const lines = Arr.map(
          fixed.disputed ?? [],
          (one) =>
            `${one.title}: ci fix ${at} disputed it and changed nothing${one.reason ? `: ${one.reason}` : ""}`,
        );
        yield* Activity.make({
          name: `ci-disputed.${at}`,
          success: Schema.Void,
          execute: told(`outcome unproved: ${Arr.join(lines, "; ")}`),
        });
        break;
      }
      if (ask.moved !== undefined && after.head !== read.tree.head) {
        latest = yield* ask.moved({ pass: "ci", round: at });
      } else {
        const settled = settleFinalFix(findings, fixed, yield* host.evidence(runId, cwd));
        yield* Activity.make({
          name: `ci-unreviewed.${at}`,
          success: Schema.Void,
          execute: told(
            `ci fix ${at} landed after the last review and was not re-reviewed: ${
              settled.ok ? settled.attestation : Arr.join(settled.reasons, "; ")
            }`,
          ),
        });
      }
      blocked =
        after.head === read.tree.head
          ? {
              why: `Outcome unproved: ci fix ${at} pushed no new commit: the head is still ${pipe_(after.head, Str.slice(0, 12))}`,
              unmoved: true,
            }
          : at >= ROUNDS
            ? { why: `Outcome unproved after ${ROUNDS} CI fixes`, unmoved: false }
            : null;
    }
    return { mr: mrUrl };
  });
