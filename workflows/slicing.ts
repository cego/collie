import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Rec from "effect/Record";
import {
  Agents,
  FindingSchema,
  Host,
  IntegrationSchema,
  PrerequisiteStandingSchema,
  Run,
  TRANSIENT,
  WorkflowError,
  MAX_ROUNDS,
  ROUNDS,
  WORK_DOMAINS,
  afterMergeIn,
  agentWork,
  benchmarkFile,
  checkProof,
  claimsNewTestsIn,
  ask as askUser,
  conflictsWithTarget,
  contentOf,
  findingKey,
  formatFindings,
  identityProblem,
  PlanOutputSchema,
  criteriaIn,
  evidenceGapsOf,
  evidenceRoots,
  findingsIn,
  identified,
  isBunTestFile,
  isOutcome,
  isSingleRepo,
  isBlocking,
  noProgress,
  orderedTicketsOf,
  owedLocally,
  planReposOf,
  redBeforeGreenGap,
  renderApproved,
  renderEvidence,
  reviewGapsOf,
  step,
  stackedBranch,
  stepFailed,
} from "collie";
import type {
  BuilderClaims,
  Finding,
  Integration,
  Place,
  Round,
  Slice,
  SynthesisReport,
  WorkDomain,
} from "collie";
import { Effect, FileSystem, Option, Result, Schedule, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner, CommandLine } from "effect/process";
import { WorkflowInstance } from "effect/workflow/WorkflowEngine";
import * as Workflow from "effect/workflow/Workflow";
import * as Activity from "effect/workflow/Activity";
import markdown from "./implement.md" with { type: "text" };
import { gate, mergeRequest, remoteHead } from "./delivering.ts";
import { connection } from "./connections.ts";
import { measuredBy } from "./measuring.ts";
import { reviewPass } from "./reviewing.ts";
import type { PriorFinding } from "./reviewing.ts";

type MutablePriorFinding = {
  round: number;
  status: "settled" | "disputed";
  title: string;
  file?: string;
  reason?: string;
};

const priorEntry = (
  round: number,
  status: "settled" | "disputed",
  title: string,
  file?: string,
  reason?: string,
) => {
  const entry: MutablePriorFinding = { round, status, title };
  if (file !== undefined) {
    entry.file = file;
  }
  if (reason !== undefined) {
    entry.reason = reason;
  }
  return entry satisfies PriorFinding;
};

export const building = step({
  id: "build",
  title: "Build",
  description: "The implementer builds a ticket, or the whole of the work where there is one.",
  kind: "agent",
  role: "implementer",
});

const planning = step({
  id: "plan",
  title: "Plan",
  description: "The implementer writes the work into the Run's plan before any of it is built.",
  kind: "agent",
  role: "implementer",
});

const BUILDER = "build";
const DELIVERER = "deliver";
const text = Schema.String;
const content = contentOf(markdown);
const Given = {
  inputs: Schema.Struct({ plan: text, plan_kind: text, repo: text, outcome: text }),
  run: Schema.Struct({ dir: text, id: text }),
  verify: text,
};
const Told = { ...Given, ticket: Schema.Struct({ file: text, title: text }) };
const prompts = {
  plan: content.template("plan", {
    inputs: Told.inputs,
    run: Told.run,
    verify: text,
    source: text,
    refusal: text,
  }),
  slice: content.template("slice", {
    ...Told,
    criteria: text,
    measure: text,
    conflict: text,
    deciding: text,
    proof: text,
  }),
  recovery: content.template("slice.recovery", {
    ...Told,
    criteria: text,
    measure: text,
    conflict: text,
    deciding: text,
    parent: text,
    proof: text,
  }),
  fix: content.template("slice.fix", { ...Told, round: text, failures: text }),
  gate: content.template("gate", { ...Given, round: text, failures: text, proof: text }),
  mr: content.template("mr", {
    ...Given,
    built: text,
    evidence: text,
    unsettled: text,
    publishing: text,
    mr: Schema.Struct({
      forge: text,
      noun: text,
      assignee: text,
      template: text,
      issues: text,
      existing: text,
    }),
    target_repo: text,
  }),
  deliverFix: content.template("deliver.fix", {
    ...Given,
    round: text,
    failures: text,
    carried: text,
    publish: text,
  }),
};

const sectionOf = (
  section: string,
  input: { readonly inputs: { readonly plan: string }; readonly run: { readonly dir: string } },
) =>
  pipe(
    content.sections.get(section) ?? "",
    Str.replaceAll("{{inputs.plan}}", input.inputs.plan),
    Str.replaceAll("{{run.dir}}", input.run.dir),
  );

const proofOf = (input: {
  readonly inputs: { readonly plan: string; readonly outcome: string };
  readonly run: { readonly dir: string };
}) =>
  sectionOf(
    content.sections.has(`outcome.${input.inputs.outcome}`)
      ? `outcome.${input.inputs.outcome}`
      : "outcome.unspecified",
    input,
  );

const ScopedFinding = Schema.Struct({ id: text, title: text });
const Scope = Schema.Struct({
  chosen: Schema.Array(ScopedFinding),
  excluded: Schema.Array(ScopedFinding),
  instructions: text,
});
const findingScope = (source: { kind: string; value: string }, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const all = identified(source.value, yield* findingsIn(source.value));
    const chosen = Arr.filter(
      all,
      (f) => f.status !== "fixed" && f.status !== "obsolete" && (!ids.length || ids.includes(f.id)),
    );
    if (!chosen.length || (ids.length && chosen.length !== ids.length)) {
      return yield* new WorkflowError({ reason: "The selected findings are unavailable" });
    }
    const report =
      chosen[0]?.report ??
      `${source.value}/${source.kind === "review" ? "review.md" : "findings.json"}`;
    const instructions = Arr.join(
      [
        `Source report: ${report}`,
        "Only these findings are in scope. Use the report for context and leave every other finding alone.",
        ...Arr.map(
          chosen,
          (f) =>
            `- ${f.id} ${f.title} (${f.severity}) ${f.file ?? ""}${f.line ? `:${f.line}` : ""} ${f.detail ?? ""} ${f.evidence ?? ""}`,
        ),
      ],
      "\n",
    );
    return { chosen, excluded: Arr.filter(all, (f) => !chosen.includes(f)), instructions };
  });

const inlinePlanRefusal = (
  plan: string,
  root: string,
  source: { readonly kind: string; readonly value: string },
  scope: typeof Scope.Type | null,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stated = source.kind === "text" ? criteriaIn(source.value) : [];
    const read = yield* planReposOf(plan, root, { requireDomain: true });
    if (read.refusal !== null) {
      return read.refusal.message;
    }
    const tickets = yield* orderedTicketsOf(plan);
    if (tickets.length === 0) {
      return `${plan}/issues/ holds no ticket`;
    }
    if (!isSingleRepo(read)) {
      return "its tickets name more than this checkout: give every ticket **Repo:** .";
    }
    const owned = new Set(Arr.flatMap(tickets, (one) => one.criteria));
    const unowned = Arr.dedupe(
      Arr.filter(
        [...criteriaIn(yield* fs.readFileString(`${plan}/SPEC.md`)), ...stated],
        (one) => !owned.has(one),
      ),
    );
    if (unowned.length > 0) {
      return `these criteria of SPEC.md or the work you were given are no ticket's: ${Arr.join(unowned, "; ")}. Copy each, word for word, into the ticket that answers it`;
    }
    if (!scope) {
      return null;
    }
    const texts = yield* Effect.forEach(tickets, (one) =>
      fs.readFileString(`${plan}/issues/${one.file}`),
    );
    const named = (body: string, id: string) =>
      new RegExp(`(^|[^\\w-])${RegExp.escape(id)}(?![\\w-])`).test(body);
    const missing = Arr.filter(
      scope.chosen,
      (one) => !Arr.some(texts, (body) => named(body, one.id)),
    );
    if (missing.length) {
      return `Missing selected findings in tickets — ${Arr.join(
        Arr.map(missing, (f) => f.id),
        ", ",
      )}`;
    }
    const work = [...texts, yield* fs.readFileString(`${plan}/SPEC.md`)];
    const extra = Arr.filter(scope.excluded, (one) =>
      Arr.some(
        work,
        (body) =>
          named(body, one.id) ||
          (one.title !== "" &&
            !Arr.some(scope.chosen, (chosen) => Str.includes(one.title)(chosen.title)) &&
            Str.includes(one.title)(body)),
      ),
    );
    return extra.length
      ? `Unselected findings in the plan — remove ${Arr.join(
          Arr.map(extra, (f) => f.id),
          ", ",
        )}`
      : null;
  }).pipe(Effect.catch((cause) => Effect.succeed(`${plan} cannot be read: ${cause.message}`)));

const RECOVERY: Slice = {
  file: "recovery",
  number: "",
  title: "the follow-up",
  domain: null,
  blockedBy: [],
  checks: [],
  criteria: [],
  benchmark: null,
  prerequisites: [],
};

const Opened = Schema.Struct({
  verdict: Schema.Literals(["clean", "findings"]),
  findings: Schema.optionalKey(Schema.Array(FindingSchema)),
  mr_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  linear_issues: Schema.optionalKey(Schema.Array(Schema.String)),
  branch: Schema.optionalKey(Schema.String),
  // WARNING: false is a real answer: auto-merge on somebody else's merge request is a reason not to push.
  pushed: Schema.Boolean,
});

const SliceBuilt = Schema.Struct({
  changed: Schema.String.annotate({ description: "what this Slice changed, in one line" }),
  fixed_on_the_way: Schema.Array(Schema.String).annotate({
    description: "what you fixed that the ticket did not ask for, one line each",
  }),
  assumed: Schema.Array(Schema.String).annotate({
    description: "each decision the spec did not settle, and why, one sentence each",
  }),
  head: Schema.String.annotate({ description: "the commit you pushed last" }),
  disputed: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description:
        "each review finding you will not apply, as its label, a colon and why, such as R1-1: why",
    }),
  ),
  reproduced: Schema.optionalKey(
    Schema.String.annotate({ description: "for a bug, the verification that reproduced it" }),
  ),
  conclusion: Schema.optionalKey(
    Schema.String.annotate({ description: "for an investigation, its answer" }),
  ),
  evidence: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description: "for an investigation, the paths inside this Run or its checkout that show it",
    }),
  ),
  patch: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "for an investigation, whether it leaves a change to merge",
    }),
  ),
  documented_commands: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description: "for documentation, the verifications that ran the documented commands",
    }),
  ),
});
type Built = typeof SliceBuilt.Type;
const CLAIMS = ["reproduced", "conclusion", "evidence", "patch", "documented_commands"] as const;
const claimsOf = (built: Built) =>
  Rec.fromEntries(
    Arr.flatMap(CLAIMS, (key) => (built[key] === undefined ? [] : [[key, built[key]] as const])),
  );
const JUDGED = ["scope_met", "behavior_preserved", "supported", "accurate", "compatible"] as const;

const SliceSchema = Schema.Struct({
  file: text,
  number: text,
  title: text,
  domain: Schema.optionalKey(Schema.NullOr(Schema.Literals(WORK_DOMAINS))),
  blockedBy: Schema.Array(text),
  checks: Schema.Array(text),
  criteria: Schema.Array(text),
  benchmark: Schema.NullOr(text),
  prerequisites: Schema.Array(Schema.Struct({ run: text, change: Schema.NullOr(text) })),
});

const Checked = Schema.Struct({
  head: text,
  failures: Schema.Array(
    Schema.Struct({
      key: text,
      files: Schema.NullOr(Schema.Array(text)),
      said: text,
      forge: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  changed: Schema.Array(text),
});
const Delivered = Schema.Struct({
  ...Checked.fields,
  mr: text,
  description: Schema.optionalKey(Schema.NullOr(text)),
  redescribed: Schema.optionalKey(Schema.Boolean),
});

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make("git", [...args], { cwd, extendEnv: true }),
    );
    const read = (stream: typeof handle.stdout) => Stream.mkString(Stream.decodeText(stream));
    const [out, , code] = yield* Effect.all(
      [read(handle.stdout), read(handle.stderr), handle.exitCode],
      { concurrency: "unbounded" },
    );
    return code === 0 ? Str.trim(out) : null;
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => null),
  );

const short = (sha: string) => pipe(sha, Str.slice(0, 12));

type Failed = (typeof Checked.Type.failures)[number];

interface Handed {
  readonly label: string;
  readonly finding: Finding;
}
interface Settling {
  readonly stem: string;
  readonly about: string;
  readonly round: number;
  readonly handed: ReadonlyArray<Handed>;
  readonly disputes: ReadonlyArray<string>;
  readonly overruled: Array<Finding>;
}
interface Settled {
  readonly overruled: boolean;
  readonly again: ReadonlyArray<Handed>;
  readonly failures: ReadonlyArray<Failed>;
}
const REVIEWER_STANDS = "Reviewer stands";
const BUILDER_STANDS = "Builder stands";
const HOLD = "Hold";
const DISPUTE_OPTIONS = [
  {
    id: REVIEWER_STANDS,
    detail: "Hands the finding back to the builder to apply.",
    recommended: true,
  },
  { id: BUILDER_STANDS, detail: "Drops the finding; no later review in this Run blocks on it." },
  { id: HOLD, detail: "Parks the Run; a resume asks again." },
];
const handedBack = (one: Handed, why = "") =>
  ({
    key: `review:${findingKey(one.finding)}`,
    files: one.finding.file === undefined ? null : [one.finding.file],
    said: `${why}${pipe(formatFindings([one.finding]), Str.replace(/^- /, `[${one.label}] `))}`,
  }) satisfies Failed;
const labelOf = (line: string) =>
  pipe(
    line,
    Str.match(/^\W*(R\d+-\d+)\b/),
    Option.flatMap((found) => Option.fromNullishOr(found[1])),
    Option.getOrElse(() => ""),
  );
const noteOf = (built: Built) =>
  Arr.join(
    [
      `- changed: ${built.changed}`,
      ...Arr.map(built.fixed_on_the_way, (one) => `- fixed on the way: ${one}`),
      ...Arr.map(built.assumed, (one) => `- assumed: ${one}`),
      ...Arr.map(built.disputed ?? [], (one) => `- disputed: ${one}`),
      ...Arr.map(Rec.toEntries(claimsOf(built)), ([key, value]) => `- ${key}: ${String(value)}`),
    ],
    "\n",
  );

const carriedTo = (
  runId: string,
  carried: Array<Finding>,
  about: string,
  found: ReadonlyArray<Finding>,
) =>
  Effect.gen(function* () {
    const host = yield* Host;
    for (const one of found) {
      if (!Arr.some(carried, (had) => findingKey(had) === findingKey(one))) {
        carried.push(one);
      }
      yield* host.record(runId, `${about}: carried to delivery: ${one.title}`);
    }
  });
const describing = (one: Finding) => one.forge === true;
const THE_DESCRIPTION = "the merge request description";
interface DeliveryRound {
  readonly head: string;
  readonly failures: ReadonlyArray<Failed>;
  readonly changed: ReadonlyArray<string>;
  readonly redescribed: boolean;
}
// WARNING: Git paths and the description are judged apart, over the last two rounds so a round limit waits for both.
const deliveryStop = (rounds: ReadonlyArray<DeliveryRound>) => {
  const judged = (
    over: ReadonlyArray<DeliveryRound>,
    keep: (one: Failed) => boolean,
    scoped: boolean,
    changed: (round: DeliveryRound) => ReadonlyArray<string>,
  ) =>
    noProgress(
      Arr.map(over, (round) => ({
        head: round.head,
        failures: Arr.map(Arr.filter(round.failures, keep), ({ key, files, forge }) => ({
          key: scoped && forge === true ? `description:${key}` : key,
          files,
        })),
        changedSinceLast: changed(round),
      })),
    );
  const told = (round: DeliveryRound) => (round.redescribed ? [THE_DESCRIPTION] : []);
  const last = rounds.slice(-2);
  const repeated = Arr.filter(
    [
      judged(
        last,
        (one) => one.forge !== true,
        false,
        (round) => round.changed,
      ),
      judged(last, (one) => one.forge === true, false, told),
    ],
    (why) => why !== null,
  );
  return repeated.length > 0
    ? Arr.join(repeated, "; ")
    : judged(
        rounds,
        () => true,
        true,
        (round) => [...round.changed, ...told(round)],
      );
};

const suspended = (runId: string, why: string, cause: "forge-unavailable" | "ci-job-absent") =>
  Effect.gen(function* () {
    const host = yield* Host;
    yield* host.record(runId, why);
    yield* host.parked(runId, why, cause);
    return yield* Workflow.suspend(yield* WorkflowInstance);
  });

const originHead = (cwd: string, branch: string, runId: string) =>
  remoteHead(cwd, branch).pipe(
    Effect.flatMap((read) => (read.ok ? Effect.succeed(read.head) : Effect.fail(read.reason))),
    Effect.retry(TRANSIENT),
    Effect.catch((reason) =>
      suspended(
        runId,
        `Cannot read ${branch}'s head on origin: ${reason}. Repair it, then resume ${runId}.`,
        "forge-unavailable",
      ),
    ),
  );

// WARNING: the head the pipeline is read on is Collie's own; a stale green on an older head never counts.
const pipelineOn = (ask: {
  readonly runId: string;
  readonly cwd: string;
  readonly mr: string;
  readonly head: string;
  readonly start: boolean;
}) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const { runId, cwd, mr, head } = ask;
    const at = short(head);
    if (ask.start) {
      const answer = yield* host
        .startPipeline({ runId, cwd })
        .pipe(Effect.repeat({ until: (one) => one._tag !== "Failed", schedule: TRANSIENT }));
      if (answer._tag === "Failed") {
        return yield* suspended(
          runId,
          `Cannot start a pipeline on ${at}: ${answer.reason}. Repair it, then resume ${runId}.`,
          "forge-unavailable",
        );
      }
      if (answer._tag === "NoneByRules") {
        yield* host.record(
          runId,
          `pipeline: none on ${at}: the project's CI gives it none: ${answer.message}`,
        );
        return null;
      }
      yield* host.record(
        runId,
        answer._tag === "Unneeded"
          ? `pipeline: none started on ${at}: ${answer.why}`
          : `pipeline: ${answer._tag === "Started" ? "started" : "already has"} ${answer.url} on ${at}`,
      );
    }
    yield* host.record(runId, `pipeline: waiting on ${mr} at ${at}`);
    const read = host.mrReading({ target: mr, cwd }).pipe(
      Effect.retry(TRANSIENT),
      Effect.catch((failure) =>
        suspended(
          runId,
          `Cannot read ${mr}: ${failure.reason}. Repair it, then resume ${runId}.`,
          "forge-unavailable",
        ),
      ),
    );
    const settled = (one: {
      readonly head: string;
      readonly pipeline: string;
      readonly mergeable?: Parameters<typeof conflictsWithTarget>[0];
    }) =>
      one.head === head &&
      (conflictsWithTarget(one.mergeable) ||
        one.pipeline === "passed" ||
        one.pipeline === "failed");
    const last = yield* read.pipe(
      Effect.repeat({
        until: settled,
        schedule: Schedule.spaced("30 seconds").pipe(Schedule.upTo({ duration: "2 hours" })),
      }),
    );
    if (!settled(last)) {
      return yield* suspended(
        runId,
        `${mr} has no finished pipeline on ${at} after 2 hours: the forge reads its head as ${short(last.head)}, its pipeline as ${last.pipeline}. Resume ${runId} to wait again.`,
        "ci-job-absent",
      );
    }
    // WARNING: GitHub runs no pull request workflow on a conflicting head, so a lone status can pass there.
    if (conflictsWithTarget(last.mergeable)) {
      yield* host.record(runId, `pipeline: ${mr} conflicts with its target at ${at}`);
      return `${mr} conflicts with its target branch at ${at}, so its pipeline proves nothing. Merge the target into your branch and push it.`;
    }
    if (last.pipeline === "passed") {
      yield* host.record(runId, `pipeline: green on ${at}`);
      return null;
    }
    return `The pipeline on ${at} failed${last.pipelineUrl === undefined ? "" : `: ${last.pipelineUrl}`}. Read its failed jobs and fix them, whatever their cause.`;
  });

const deliveryOf = (ask: {
  readonly runId: string;
  readonly cwd: string;
  readonly branch: string;
  readonly opened: typeof Opened.Type;
  readonly before: string | null;
  readonly since: string;
  readonly described: string | null;
}) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const { runId, cwd, branch, opened } = ask;
    const head = (yield* host.evidence(runId, cwd)).final.head_sha;
    const mr = opened.mr_url ?? "";
    const failures: Array<Failed> = Arr.map(
      Arr.filter(opened.findings ?? [], isBlocking),
      (one) => ({
        key: `finding:${one.title}`,
        files: describing(one) ? [THE_DESCRIPTION] : one.file === undefined ? null : [one.file],
        forge: describing(one),
        said: `${one.title}${one.detail === undefined ? "" : `: ${one.detail}`}`,
      }),
    );
    if (mr === "") {
      failures.push({
        key: "no-mr",
        files: null,
        said: "No merge request URL was reported: open it, and report its URL as `mr_url`.",
      });
    }
    const remote = yield* originHead(cwd, branch, runId);
    if (remote !== head) {
      failures.push({
        key: "unpushed",
        files: null,
        said: `Your head ${short(head)} is not what origin has for ${branch || "this checkout's branch"} (${remote === null ? "nothing" : short(remote)}): push it.`,
      });
    }
    if (failures.length === 0) {
      yield* host.mergeRequest(runId, mr);
      const red = yield* pipelineOn({ runId, cwd, mr, head, start: head === ask.before });
      if (red !== null) {
        failures.push({ key: "pipeline", files: null, said: red });
      }
    }
    yield* host.parked(runId, null);
    // WARNING: a diff that cannot be read counts as no change; the park it may cause is resumed with a fresh budget.
    const changed =
      ask.since === "" || ask.since === head
        ? null
        : yield* git(cwd, ["diff", "--name-only", ask.since, head]);
    // WARNING: a description that cannot be read counts as unchanged, as an unreadable diff does.
    const description = mr === "" ? null : yield* host.mrDescription({ target: mr, cwd });
    const redescribed =
      description !== null && ask.described !== null && description !== ask.described;
    return {
      head,
      mr,
      failures,
      description,
      redescribed,
      changed: changed === null || changed === "" ? [] : Str.split(changed, "\n"),
    };
  });

// WARNING: a stacked Change's merge request opens onto its blocker's branch.
const ontoOf = (place: Place) =>
  place.options.stacked === undefined || place.branch === null
    ? null
    : stackedBranch(place.branch, {
        repo: place.options.repo ?? ".",
        change: place.options.change,
        stacked: place.options.stacked,
      });

const GateClaimsSchema = Schema.Struct({
  changed: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  fixed_on_the_way: Schema.optionalKey(Schema.Array(Schema.String)),
});
const decodeGateClaims = Schema.decodeUnknownOption(GateClaimsSchema);

// WARNING: the outcome is proved on the tree the merge request opens with, so a gap goes back before it.
const provenBy = <R, RS, ES>(ask: {
  readonly place: Place;
  readonly told: Omit<Schema.Struct<typeof Given>["Type"], "verify">;
  readonly from: { readonly agent: string; readonly last: string; readonly domain?: WorkDomain };
  readonly tickets: ReadonlyArray<Slice>;
  readonly claimed: Readonly<Record<string, Schema.Json>>;
  readonly judged: Readonly<Record<string, boolean>>;
  readonly base: string;
  readonly overruled: Array<Finding>;
  readonly carried: Array<Finding>;
  readonly settle: (s: Settling) => Effect.Effect<Settled | null, ES, RS>;
  readonly parks: (
    name: string,
    why: string,
    cause: "no-progress",
  ) => Effect.Effect<unknown, never, R>;
}) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const runId = (yield* Run).id;
    const { place, told } = ask;
    const cwd = place.cwd;
    let from = ask.from;
    let claimed = ask.claimed;
    let judged = ask.judged;
    let reviewOwed = false;
    let reviews = 0;
    let handed: ReadonlyArray<Handed> = [];
    let disputes: ReadonlyArray<string> = [];
    let rounds: Array<Round> = [];
    let since = "";
    const agents = yield* Agents;
    const onto = ontoOf(place);
    const defaultMerged = Effect.map(host.evidence(runId, cwd), (got) => got.mergeBase ?? null);
    // WARNING: the default branch is merged in at each Slice; where the blocker lacks those commits, the base holds both, so neither is reviewed as this change.
    const stackedOn = (branch: string) =>
      Effect.gen(function* () {
        yield* git(cwd, ["fetch", "-q", "origin", branch]);
        const blocker =
          (yield* git(cwd, ["merge-base", "HEAD", `origin/${branch}`])) ??
          (yield* git(cwd, ["merge-base", "HEAD", branch]));
        const main = yield* defaultMerged;
        if (
          blocker === null ||
          main === null ||
          (yield* git(cwd, ["merge-base", "--is-ancestor", main, blocker])) !== null
        ) {
          return blocker;
        }
        const tree = yield* git(cwd, ["merge-tree", "--write-tree", blocker, main]);
        const combined =
          tree === null
            ? null
            : yield* git(cwd, [
                "commit-tree",
                Str.split(tree, "\n")[0] ?? tree,
                "-p",
                blocker,
                "-p",
                main,
                "-m",
                `review base: ${branch} and the default branch`,
              ]);
        return combined ?? blocker;
      });
    // WARNING: from the merge base, as the merge request diffs, so a Keep going Run's inherited work is reviewed too.
    const reviewedWhole = (r: {
      readonly n: number;
      readonly kind: string;
      readonly at: number;
      readonly answered: string;
    }) =>
      Effect.gen(function* () {
        const outcome = r.kind || "unspecified";
        const merged = yield* Activity.make({
          name: `gate.review-${r.n}.base`,
          success: Schema.NullOr(text),
          execute: Effect.gen(function* () {
            const found = onto === null ? yield* defaultMerged : yield* stackedOn(onto);
            if (found === null) {
              yield* host.record(
                runId,
                `no merge base with the branch the merge request opens onto, so the whole change is reviewed from the first Slice's base ${ask.base}`,
              );
            }
            return found;
          }),
        });
        const base = merged ?? ask.base;
        const report = yield* reviewPass({
          alone: true,
          target: "",
          plan: told.inputs.plan,
          proves: r.kind,
          previous: "",
          answered: r.answered === "" ? "" : agents.outputFor(runId, r.answered),
          risks: "",
          at: r.at,
          of: MAX_ROUNDS,
          disputed: ask.overruled,
          prefix: `gate.review-${r.n}.`,
          reviewers: `gate.review-${r.n}.r1.`,
          base,
          source: null,
          peerAgent: from.agent,
          criteria: `This review is of the whole change since ${base}, read as \`git diff ${base} HEAD\`, held to the outcome ${outcome}, which the Run was given after its Slices were reviewed.`,
        });
        const unjudged = yield* Activity.make({
          name: `gate.review-${r.n}.unjudged`,
          success: Schema.Array(text),
          execute: Effect.map(host.evidence(runId, cwd), (evidence) =>
            reviewGapsOf({
              kind: isOutcome(r.kind) ? r.kind : "unspecified",
              evidence,
              approved: [],
              outputs: { synthesize: { ...report } },
              reviewed: ["synthesize"],
              roots: [],
              tickets: [],
            }),
          ),
        });
        const ruled = new Set(Arr.map(ask.overruled, findingKey));
        const found = Arr.filter(
          [...report.findings, ...report.disputed],
          (one) => isBlocking(one) && !ruled.has(findingKey(one)),
        );
        const blocking = Arr.filter(found, (one) => !describing(one));
        const described = Arr.filter(found, describing);
        yield* carriedTo(runId, ask.carried, "the whole change", described);
        return {
          report,
          carries: described.length > 0,
          handed: Arr.map(
            blocking,
            (finding, i) => ({ label: `R${r.at}-${i + 1}`, finding }) satisfies Handed,
          ),
          unjudged: Arr.map(
            unjudged,
            (gap) =>
              ({
                key: `judged:${gap}`,
                files: null,
                said: `Its review of the whole change did not find outcome ${outcome} proved: ${gap}`,
              }) satisfies Failed,
          ),
        };
      });
    for (let n = 1; ; n++) {
      const ruled = yield* ask.settle({
        stem: "gate",
        about: "The whole change",
        round: n,
        handed,
        disputes,
        overruled: ask.overruled,
      });
      if (ruled?.overruled === true) {
        // WARNING: dropping a finding is progress no diff shows; one handed back again is not.
        rounds = [];
      }
      handed = ruled?.again ?? [];
      const outputs = {
        build: { ...claimed, tickets_done: Arr.map(ask.tickets, (one) => one.title) },
        synthesize: judged,
      };
      const now = yield* Activity.make({
        name: `gate.round-${n}.checks`,
        success: Schema.Struct({
          kind: text,
          head: text,
          gaps: Schema.Array(text),
          judgedOnly: Schema.Array(text),
          changed: Schema.Array(text),
        }),
        error: WorkflowError,
        execute: Effect.gen(function* () {
          // WARNING: set-outcome may change the kind while the Run is live.
          const kind = (yield* host.place(runId)).options.outcome ?? "";
          const approved = yield* host.approved(runId);
          for (const spec of owedLocally(approved)) {
            const journal = { ...(yield* host.evidence(runId, cwd)), approved };
            if (checkProof(journal, spec.name, "collie").state !== "passed") {
              yield* host.verify({ runId, name: spec.name, cwd, pass: "gate" });
            }
          }
          const evidence = yield* host.evidence(runId, cwd);
          const head = evidence.final.head_sha;
          const changed =
            since === "" || since === head
              ? null
              : yield* git(cwd, ["diff", "--name-only", since, head]);
          const proving = {
            kind: isOutcome(kind) ? kind : "unspecified",
            evidence,
            approved,
            outputs,
            reviewed: ["synthesize"],
            roots: evidenceRoots(place.dir, cwd, told.inputs.plan),
            tickets: Arr.map(ask.tickets, (one) => ({ file: one.file, checks: one.checks })),
          } as const;
          const gaps = [...evidenceGapsOf(proving)];
          const judgedOnly = reviewGapsOf(proving);
          const diffBase = since !== "" && since !== head ? since : ask.base;
          if (since !== "" || reviewOwed || judgedOnly.length > 0) {
            const gateDiff =
              diffBase === "" || diffBase === head
                ? null
                : yield* git(cwd, [
                    "diff",
                    "--name-only",
                    "--no-renames",
                    "--diff-filter=AM",
                    diffBase,
                    "HEAD",
                  ]);
            const gateChanged =
              gateDiff === null || gateDiff === "" ? [] : Str.split(gateDiff, "\n");
            const decodedClaim = decodeGateClaims(claimed);
            const rbg = redBeforeGreenGap({
              changedPaths: gateChanged,
              verifications: evidence.verifications,
              final: evidence.final,
              approved,
              claimsNewTests:
                decodedClaim._tag === "Some" ? claimsNewTestsIn(decodedClaim.value) : false,
            });
            if (rbg !== null) {
              gaps.push(rbg);
            }
          }
          return {
            kind,
            head,
            gaps,
            judgedOnly,
            changed: changed === null || changed === "" ? [] : Str.split(changed, "\n"),
          };
        }),
      });
      const held = { ...told, inputs: { ...told.inputs, outcome: now.kind } };
      // WARNING: no gate agent can give a verdict; one the Slice reviews lack, as after set-outcome, takes a review.
      const fixable = Arr.filter(now.gaps, (gap) => !now.judgedOnly.includes(gap));
      let failures: Array<Failed> = [
        ...Arr.map(fixable, (key) => ({ key, files: null, said: key })),
        ...(ruled?.failures ?? []),
      ];
      let said = "";
      if (failures.length === 0) {
        if (now.judgedOnly.length === 0 && !reviewOwed) {
          return { from, told: held };
        }
        reviews += 1;
        const review = yield* reviewedWhole({
          n,
          kind: now.kind,
          at: reviews,
          answered: reviews === 1 ? "" : from.last,
        });
        judged = Rec.fromEntries(Arr.map(JUDGED, (key) => [key, review.report[key] === true]));
        handed = review.handed;
        failures = [...Arr.map(handed, (one) => handedBack(one)), ...review.unjudged];
        said = review.carries ? "" : review.report.summary;
        // WARNING: findings handed back are confirmed fixed by the next review, never by the agent.
        reviewOwed = failures.length > 0;
        if (!reviewOwed) {
          continue;
        }
      }
      rounds.push({
        head: now.head,
        failures: Arr.map(failures, ({ key, files }) => ({ key, files })),
        changedSinceLast: now.changed,
      });
      const stop = noProgress(rounds);
      if (stop !== null) {
        yield* ask.parks(`gate.round-${n}`, `checks: ${stop}`, "no-progress");
        rounds = [];
      }
      since = now.head;
      const operation = `gate.round-${n + 1}`;
      const built = yield* agentWork({
        agent: from.agent,
        role: "implementer",
        domain: from.domain,
        pushes: true,
        repairs: "until-no-progress",
        output: SliceBuilt,
        operation,
        instructions: prompts.gate,
        input: {
          ...held,
          verify: renderApproved(yield* host.approved(runId)),
          round: String(n + 1),
          failures: Arr.join(
            [
              ...Arr.map(failures, (one) => `- ${one.said}`),
              ...(said === "" ? [] : [`\nThe review of the whole change said: ${said}`]),
            ],
            "\n",
          ),
          proof: proofOf(held),
        },
      });
      claimed = { ...claimed, ...claimsOf(built) };
      from = { ...from, last: operation };
      disputes = built.disputed ?? [];
    }
  });

const deliverSlices = <R, RS, ES>(ask: {
  readonly place: Place;
  readonly source: { readonly kind: string; readonly value: string };
  readonly told: Omit<Schema.Struct<typeof Given>["Type"], "verify">;
  readonly from: { readonly agent: string; readonly last: string; readonly domain?: WorkDomain };
  readonly accepted: ReadonlyArray<string>;
  readonly tickets: ReadonlyArray<Slice>;
  readonly assumed: ReadonlyArray<string>;
  readonly claimed: Readonly<Record<string, Schema.Json>>;
  readonly judged: Readonly<Record<string, boolean>>;
  readonly base: string;
  readonly overruled: Array<Finding>;
  readonly carried: Array<Finding>;
  readonly settle: (s: Settling) => Effect.Effect<Settled | null, ES, RS>;
  readonly parks: (
    name: string,
    why: string,
    cause: "no-progress",
  ) => Effect.Effect<unknown, never, R>;
}) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const runId = (yield* Run).id;
    const cwd = ask.place.cwd;
    const { from, told } = yield* gate(provenBy(ask));
    const nothing = yield* Activity.make({
      name: "nothing-to-land",
      success: Schema.NullOr(Schema.String),
      execute: host.nothingToLand(runId, cwd).pipe(
        Effect.tap((why) =>
          why === null || ask.carried.length === 0
            ? Effect.void
            : host.record(
                runId,
                `nothing to land, so dropped ${ask.carried.length} carried description finding(s): ${Arr.join(
                  Arr.map(ask.carried, (one) => one.title),
                  "; ",
                )}`,
              ),
        ),
      ),
    });
    if (nothing !== null) {
      return { landed: false, why: nothing } as const;
    }
    const mr = yield* mergeRequest(
      Effect.gen(function* () {
        const ready = yield* host.mr({ cwd, source: ask.source }).pipe(
          Effect.repeat({
            until: (one) => one.ok || one.cause !== "forge-unavailable",
            schedule: TRANSIENT,
          }),
        );
        if (!ready.ok) {
          const why = `Cannot open the merge request: ${ready.reason}. Repair it, then resume ${runId}.`;
          yield* host.record(runId, why);
          yield* stepFailed(why);
          yield* host.parked(runId, why, ready.cause);
          return yield* Workflow.suspend(yield* WorkflowInstance);
        }
        yield* host.parked(runId, null);
        const branch = ready.branch ?? "";
        const linear = yield* connection("linear", "connection.mr-linear");
        const checks = yield* host.approved(runId);
        const input = { ...told, verify: renderApproved(checks) };
        const place = ask.place;
        const afterMerge = Activity.make({
          name: "mr.after-merge",
          success: Schema.Array(text),
          execute: Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const read = yield* Effect.forEach(ask.tickets, (one) =>
              fs.readFileString(`${ask.told.inputs.plan}/issues/${one.file}`).pipe(
                Effect.map(afterMergeIn),
                Effect.orElseSucceed(() => Arr.empty<string>()),
              ),
            );
            return Arr.map(read.flat(), (line) => `after merge: ${line}`);
          }),
        });
        const onto = ontoOf(place);
        const publish = Result.getOrThrow(
          CommandLine.join([
            "collie",
            "run",
            "publish",
            runId,
            ...(onto === null ? [] : ["--onto", onto]),
          ]),
        );
        const carried =
          ask.carried.length === 0
            ? ""
            : `${pipe(
                sectionOf("deliver.carried", told),
                Str.replaceAll(
                  "{{replace}}",
                  `${publish} --title "<title>" --file <file> --replace-description --request-id <request>`,
                ),
              )}\n\n${formatFindings(ask.carried)}`;
        const noun = ready.noun ?? "merge request";
        const doing = {
          agent: DELIVERER,
          role: "implementer",
          pushes: true,
          repairs: "until-no-progress",
          output: Opened,
          // WARNING: not merging: only a message of its own asks for that.
          clears:
            branch === ""
              ? []
              : [
                  `pushing ${branch} to origin${ready.url === undefined ? "" : ` (${ready.url})`}`,
                  `opening or updating its ${ready.noun ?? "merge request"} there`,
                ],
        } as const;
        const remoteNow = (name: string) =>
          Activity.make({
            name,
            success: Schema.NullOr(text),
            execute: originHead(cwd, branch, runId),
          });
        let before = yield* remoteNow("mr.remote-head");
        let opened = yield* agentWork({
          ...doing,
          operation: "mr",
          takesOver: { agent: from.agent, why: `finished ${from.last}` },
          handOver: {
            slice: true,
            accepted: [...ask.accepted],
            checks: Arr.map(checks, (one) => one.name),
          },
          instructions: prompts.mr,
          input: {
            ...input,
            evidence: renderEvidence(yield* host.evidence(runId, cwd)),
            built: Arr.join(
              Arr.map(ask.accepted, (one) => `- ${one}`),
              "\n",
            ),
            unsettled: Arr.join(
              Arr.map([...ask.assumed, ...(yield* afterMerge)], (one) => `- ${one}`),
              "\n",
            ),
            publishing:
              carried ||
              pipe(
                sectionOf("deliver.publish", told),
                Str.replaceAll("{{noun}}", noun),
                Str.replaceAll("{{publish}}", publish),
              ),
            mr: {
              forge: ready.forge ?? "GitLab",
              noun,
              assignee: ready.assignee,
              template: ready.template,
              issues: linear.state === "ok" ? Arr.join(ready.issues, ", ") : "",
              existing: ready.existing ?? "",
            },
            target_repo: ready.repository ? `--repo ${ready.repository}` : "",
          },
        });
        let delivered: Array<DeliveryRound> = [];
        let since = "";
        let described: string | null = null;
        for (let n = 1; ; n++) {
          const now: typeof Delivered.Type = yield* Activity.make({
            name: `mr.round-${n}.checks`,
            success: Delivered,
            execute: deliveryOf({ runId, cwd, branch, opened, before, since, described }),
          });
          described = now.description ?? null;
          if (now.failures.length === 0) {
            return now.mr;
          }
          delivered.push({
            head: now.head,
            failures: now.failures,
            changed: now.changed,
            redescribed: now.redescribed ?? false,
          });
          const stop = deliveryStop(delivered);
          if (stop !== null) {
            yield* ask.parks(`mr.round-${n}`, `delivery: ${stop}`, "no-progress");
            delivered = [];
          }
          since = now.head;
          before = yield* remoteNow(`mr.round-${n + 1}.remote-head`);
          opened = yield* agentWork({
            ...doing,
            operation: `mr.round-${n + 1}`,
            instructions: prompts.deliverFix,
            input: {
              ...input,
              round: String(n + 1),
              failures: Arr.join(
                Arr.map(now.failures, (one) => `- ${one.said}`),
                "\n",
              ),
              carried,
              publish,
            },
          });
        }
      }),
    );
    return { landed: true, mr } as const;
  });

export const slicePath = (ask: {
  readonly findings: ReadonlyArray<string> | undefined;
  readonly place: Place;
  readonly source: { readonly kind: string; readonly value: string };
  readonly recovery: string | undefined;
}) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const agents = yield* Agents;
    const runId = (yield* Run).id;
    const { place } = ask;
    let source = ask.source;
    const cwd = place.cwd;
    // WARNING: an empty Input is one left out, so an empty recovery is new work.
    const recovers = ask.recovery === "" ? undefined : ask.recovery;
    const planned = source.kind !== "plan-dir" && recovers === undefined;
    const scope =
      source.kind === "review" || source.kind === "findings"
        ? yield* Activity.make({
            name: "finding-scope",
            success: Scope,
            error: WorkflowError,
            execute: findingScope(source, ask.findings ?? []),
          })
        : null;
    const parent =
      recovers === undefined
        ? ""
        : (yield* host.place(Str.split(recovers, "/").at(-1) ?? recovers)).dir;
    // WARNING: set-outcome changes the live kind; the Slices replay against the one they were built for.
    const kind = yield* Activity.make({
      name: "slices.outcome",
      success: Schema.String,
      execute: Effect.succeed(place.options.outcome ?? ""),
    });
    let told = {
      inputs: {
        plan: source.value,
        plan_kind: source.kind,
        repo: place.options.repo ?? "",
        outcome: kind,
      },
      run: { dir: place.dir, id: runId },
    };
    const checksNow = Effect.map(host.approved(runId), renderApproved);
    const parks = (name: string, why: string, cause: "no-progress" | "step-failed") =>
      Activity.make({
        name: `${name}.park`,
        execute: Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const marker = `${place.dir}/${name}.parked`;
          if (yield* fs.exists(marker).pipe(Effect.orDie)) {
            return yield* host.parked(runId, null);
          }
          yield* fs.writeFileString(marker, "").pipe(Effect.orDie);
          yield* host.record(runId, why);
          yield* stepFailed(why);
          yield* host.parked(runId, why, cause);
          return yield* Workflow.suspend(yield* WorkflowInstance);
        }),
      });

    const planFirst = Effect.gen(function* () {
      const planDir = `${place.dir}/plan`;
      let refusal = "";
      let last = "";
      let tries = 0;
      for (let n = 1; ; n++) {
        const operation = n === 1 ? "plan" : `plan-${n}`;
        yield* agentWork({
          operation,
          agent: BUILDER,
          role: "implementer",
          repairs: "until-no-progress",
          instructions: prompts.plan,
          input: {
            ...told,
            verify: yield* checksNow,
            source: scope
              ? `${scope.instructions}\nWrite a ticket for each selected finding and include its exact ID and title. Include the report reference in the spec.`
              : sectionOf(`plan.${source.kind}`, told),
            refusal,
          },
          output: PlanOutputSchema,
        });
        const refused = yield* Activity.make({
          name: `${operation}.check`,
          success: Schema.NullOr(Schema.String),
          execute: inlinePlanRefusal(planDir, cwd, source, scope),
        });
        if (refused === null) {
          return { kind: "plan-dir", value: planDir };
        }
        tries += 1;
        if (refused === last || tries >= ROUNDS) {
          yield* parks(
            operation,
            `the plan at ${planDir} cannot be built: ${refused}`,
            "no-progress",
          );
          [last, tries] = ["", 0];
        } else {
          last = refused;
        }
        refusal = `The plan you wrote cannot be built: ${pipe(refused, Str.replace(/\.+$/, ""))}. Correct it in place.`;
      }
    });
    if (planned) {
      source = yield* planning(planFirst);
      told = { ...told, inputs: { ...told.inputs, plan: source.value, plan_kind: source.kind } };
    }

    let readings = 0;
    const ticketsNow = Effect.suspend(() => {
      if (recovers !== undefined) {
        return Effect.succeed([RECOVERY]);
      }
      readings += 1;
      return Activity.make({
        name: `tickets.${readings}`,
        success: Schema.Array(SliceSchema),
        execute: orderedTicketsOf(
          source.value,
          place.options.repo ?? "",
          place.options.change ?? "",
        ),
      }).pipe(
        Effect.map((rows) =>
          Arr.map(rows, (row) => {
            const slice: Slice = {
              ...row,
              domain: row.domain ?? null,
            };
            return slice;
          }),
        ),
      );
    });

    const needing = (one: Slice) => ({ runId, cwd, ticket: `${source.value}/issues/${one.file}` });
    let prerequisiteReads = 0;
    const landed = (one: Slice) =>
      Effect.suspend(() => {
        prerequisiteReads += 1;
        return Activity.make({
          name: `prerequisites.${prerequisiteReads}`,
          success: PrerequisiteStandingSchema,
          error: WorkflowError,
          execute: host.prerequisites(needing(one)),
        });
      }).pipe(Effect.map((standing) => standing._tag === "Landed"));
    let prerequisiteWaits = 0;
    const awaited = (one: Slice) =>
      Effect.gen(function* () {
        prerequisiteWaits += 1;
        const standing = yield* Activity.make({
          name: `prerequisites-wait.${prerequisiteWaits}`,
          success: PrerequisiteStandingSchema,
          error: WorkflowError,
          execute: Effect.gen(function* () {
            const standing = yield* host.awaitPrerequisites(needing(one));
            if (standing._tag === "Held") {
              return yield* Workflow.suspend(yield* WorkflowInstance);
            }
            return standing;
          }),
        });
        if (standing._tag === "Never") {
          yield* parks(
            `${one.file}.prerequisites-${prerequisiteWaits}`,
            `${one.file}: ${standing.why}. Correct it, then resume ${runId}.`,
            "step-failed",
          );
        }
      });
    const pickable = (tickets: ReadonlyArray<Slice>, done: ReadonlySet<string>) =>
      Effect.gen(function* () {
        for (;;) {
          const left = Arr.filter(tickets, (one) => !done.has(one.file));
          if (left.length === 0) {
            return undefined;
          }
          const unblocked = Arr.filter(left, (one) =>
            Arr.every(one.blockedBy, (id) => !Arr.some(left, (other) => other.number === id)),
          );
          for (const one of unblocked) {
            if (one.prerequisites.length === 0 || (yield* landed(one))) {
              return one;
            }
          }
          const waiting = unblocked[0];
          if (waiting === undefined) {
            return yield* new WorkflowError({
              reason: `these tickets block each other, so none of them can be built first: ${Arr.join(
                Arr.map(left, (one) => one.file),
                ", ",
              )}`,
            });
          }
          yield* building(awaited(waiting), {
            item: waiting.file,
            items: Arr.map(tickets, (one) => one.file),
          });
        }
      });

    let integrations = 0;
    const integrateNow = Effect.gen(function* () {
      integrations += 1;
      const done: Integration = yield* Activity.make({
        name: `integrate.${integrations}`,
        success: IntegrationSchema,
        execute: Effect.gen(function* () {
          const done = yield* host.integrate(runId, cwd);
          if (done.status !== "unavailable") {
            return done;
          }
          yield* host.record(runId, `not integrated: ${done.reason}`);
          yield* host.parked(
            runId,
            `not integrated: ${pipe(done.reason, Str.replace(/\.+$/, ""))}. Resume ${runId} once it can be read.`,
            done.cause,
          );
          return yield* Workflow.suspend(yield* WorkflowInstance);
        }),
      });
      yield* host.parked(runId, null);
      if (done.status === "waiting") {
        yield* host.record(runId, `not integrated: ${done.reason}`);
      }
      return done.status === "conflicted"
        ? `Collie merged ${done.ref} (${done.sha}) into this branch, and the merge stopped on conflicts in: ${Arr.join(done.files, ", ")}. Finish that merge first: resolve those files, \`git add\` them and \`git commit --no-edit\`. Never rebase, reset or abort it.`
        : "";
    });

    const checked = (name: string, since: string, base?: string, built?: BuilderClaims) =>
      Activity.make({
        name,
        success: Checked,
        error: WorkflowError,
        execute: Effect.gen(function* () {
          const head = (yield* host.evidence(runId, cwd)).final.head_sha;
          const failures: Array<(typeof Checked.Type.failures)[number]> = [];
          const branch = (yield* git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])) ?? "";
          const remote = yield* originHead(cwd, branch, runId);
          if (remote !== head) {
            failures.push({
              key: "unpushed",
              files: null,
              said: `Your head ${short(head)} is not what origin has for ${branch || "this checkout's branch"} (${remote === null ? "nothing" : short(remote)}): push it with \`collie run publish ${runId} --push-only --skip-ci --request-id <request>\`.`,
            });
          }
          const checks = yield* host.approved(runId);
          if (checks.length === 0) {
            failures.push({
              key: "no-checks",
              files: null,
              said: `This Run names no Check. Name the commands that prove work in this repository, each with \`collie run intent verification ${runId} --name <name> [--cwd <dir>] -- <command>\`.`,
            });
          }
          for (const spec of owedLocally(checks)) {
            const ran = yield* host.verify({ runId, name: spec.name, cwd, pass: "gate" });
            if (ran.result === "pass") {
              continue;
            }
            const tests = ran.failed ?? [];
            failures.push({
              key: `check:${spec.name}`,
              files: tests.length === 0 ? null : Arr.dedupe(Arr.map(tests, (one) => one.file)),
              said: `Check ${spec.name} was ${ran.result} (exit ${ran.exit}) at ${short(head)}${
                tests.length === 0
                  ? ""
                  : `, failing ${Arr.join(
                      Arr.map(tests, (one) => `${one.file}: ${one.name}`),
                      "; ",
                    )}`
              }. Read its output with \`collie run read ${runId} verification:${ran.id}\`.`,
            });
          }
          const claimedNewTests = claimsNewTestsIn(built);
          if ((base !== undefined && base !== "" && base !== head) || claimedNewTests) {
            const sliceDiff =
              base === undefined || base === "" || base === head
                ? null
                : yield* git(cwd, [
                    "diff",
                    "--name-only",
                    "--no-renames",
                    "--diff-filter=AM",
                    base,
                    "HEAD",
                  ]);
            const sliceChanged =
              sliceDiff === null || sliceDiff === "" ? [] : Str.split(sliceDiff, "\n");
            const evidence = yield* host.evidence(runId, cwd);
            const rbg = redBeforeGreenGap({
              changedPaths: sliceChanged,
              verifications: evidence.verifications,
              final: evidence.final,
              approved: checks,
              claimsNewTests: claimedNewTests,
            });
            if (rbg !== null) {
              const testFiles = Arr.filter(sliceChanged, isBunTestFile);
              failures.push({
                key: "red-before-green",
                files: testFiles.length === 0 ? null : testFiles,
                said: rbg,
              });
            }
          }
          // WARNING: a diff that cannot be read counts as no change; the park it may cause is resumed with a fresh budget.
          const changed =
            since === "" || since === head
              ? null
              : yield* git(cwd, ["diff", "--name-only", since, head]);
          return {
            head,
            failures,
            changed: changed === null || changed === "" ? [] : Str.split(changed, "\n"),
          };
        }),
      });

    const reviewed = (r: {
      readonly stem: string;
      readonly ticket: Slice;
      readonly at: number;
      readonly round: number;
      readonly base: string;
      readonly criteria: string;
      readonly notes: ReadonlyArray<string>;
      readonly answered: string;
      readonly overruled: ReadonlyArray<Finding>;
      readonly priorLedger: ReadonlyArray<PriorFinding>;
      readonly peerAgent: string;
    }) =>
      Effect.gen(function* () {
        const report = yield* reviewPass({
          alone: true,
          target: "",
          plan: source.value,
          proves: kind,
          previous: "",
          priorLedger: r.priorLedger,
          answered: r.at === 1 ? "" : agents.outputFor(runId, r.answered),
          risks: "",
          at: r.at,
          of: MAX_ROUNDS,
          disputed: r.overruled,
          prefix: `${r.stem}.`,
          reviewers: `${r.stem}.r${r.round}.`,
          base: r.base,
          source: null,
          peerAgent: r.peerAgent,
          criteria: `This review is of one Slice, ${r.ticket.file} — ${r.ticket.title} (\`${source.value}/issues/${r.ticket.file}\`): what changed since ${r.base}. Its acceptance criteria:\n\n${r.criteria}\n\nIts builder's note:\n\n${Arr.join(r.notes, "\n")}`,
        });
        judged.set(r.ticket.file, report);
        const unjudged = reviewGapsOf({
          kind: isOutcome(told.inputs.outcome) ? told.inputs.outcome : "unspecified",
          evidence: yield* host.evidence(runId, cwd),
          approved: [],
          outputs: { synthesize: { ...report } },
          reviewed: ["synthesize"],
          roots: [],
          tickets: [],
        });
        const ruled = new Set(Arr.map(r.overruled, findingKey));
        const found = Arr.filter(
          [...report.findings, ...report.disputed],
          (one) => !ruled.has(findingKey(one)),
        );
        const blocking = Arr.filter(found, (one) => isBlocking(one) && !describing(one));
        const described = Arr.filter(found, (one) => isBlocking(one) && describing(one));
        yield* carriedTo(runId, carried, r.ticket.file, described);
        const minor = Arr.filter(
          found,
          (one) => !isBlocking(one) && one.status !== "fixed" && one.status !== "obsolete",
        );
        if (minor.length > 0) {
          yield* host.record(
            runId,
            `${r.ticket.file}: carried ${minor.length} non-blocking finding(s) unfixed: ${Arr.join(
              Arr.map(minor, (one) => one.title),
              "; ",
            )}`,
          );
        }
        return {
          report,
          handed: Arr.map(
            blocking,
            (finding, i) => ({ label: `R${r.at}-${i + 1}`, finding }) satisfies Handed,
          ),
          unjudged: Arr.map(
            unjudged,
            (gap) =>
              ({
                key: `judged:${gap}`,
                files: null,
                said: `Its review did not find this Slice's outcome proved: ${gap}.${described.length > 0 ? "" : ` It said: ${report.summary}`}`,
              }) satisfies Failed,
          ),
        };
      });

    // WARNING: the user settles a dispute while no Project Manager runs (D7).
    const settle = (s: Settling) =>
      Effect.gen(function* () {
        if (s.handed.length === 0 || s.disputes.length === 0) {
          return null;
        }
        const named = Arr.map(s.disputes, (line) => ({
          line,
          one: Option.getOrUndefined(Arr.findFirst(s.handed, (h) => h.label === labelOf(line))),
        }));
        const prompt = `${s.about}: its builder disputes review findings it was handed back.\n\nIts disputes:\n${Arr.join(
          Arr.map(s.disputes, (line) => `- ${line}`),
          "\n",
        )}\n\nThe findings it was handed:\n${Arr.join(
          Arr.map(s.handed, (one) => `- ${handedBack(one).said}`),
          "\n",
        )}\n\n${REVIEWER_STANDS} hands the disputed findings back to be applied; ${BUILDER_STANDS} drops them for the rest of the Run.`;
        for (let held = 1; ; held++) {
          const chosen = yield* askUser({
            name: `${s.stem}.dispute-${s.round}${held === 1 ? "" : `-${held}`}`,
            prompt,
            options: DISPUTE_OPTIONS,
          });
          if (chosen === BUILDER_STANDS) {
            for (const { line, one } of named) {
              if (one !== undefined) {
                s.overruled.push({
                  ...one.finding,
                  reason: `the user ruled for the builder: ${line}`,
                });
              }
            }
            yield* host.record(
              runId,
              `${s.about}: the user ruled for the builder: ${Arr.join(s.disputes, "; ")}`,
            );
            return { overruled: true, again: [], failures: [] };
          }
          if (chosen === REVIEWER_STANDS) {
            const again = Arr.flatMap(named, ({ one }) => (one === undefined ? [] : [one]));
            return {
              overruled: false,
              again,
              failures: Arr.map(named, ({ line, one }) =>
                one === undefined
                  ? ({
                      key: `dispute:${line}`,
                      files: null,
                      said: `You disputed "${line}", and the user ruled the reviewer stands: apply the finding it answers.`,
                    } satisfies Failed)
                  : {
                      ...handedBack(
                        one,
                        "You disputed it, and the user ruled the reviewer stands: ",
                      ),
                      // WARNING: its own key, so the ruling round is not the disputed round again; a second dispute of it is.
                      key: `ruled:${findingKey(one.finding)}`,
                    },
              ),
            };
          }
          yield* parks(
            `${s.stem}.dispute-${s.round}-held-${held}`,
            `${s.about}: its builder disputes review findings, and you held the ruling. Resume ${runId} to be asked again.`,
            "step-failed",
          );
        }
      });

    const accepted: Array<string> = [];
    const acceptedTickets: Array<Slice> = [];
    const assumed: Array<string> = [];
    const everyBuild: Array<Built> = [];
    const judged = new Map<string, SynthesisReport>();
    const done = new Set<string>();
    let holder: {
      readonly agent: string;
      readonly last: string;
      readonly domain?: WorkDomain;
    } | null = null;
    let firstBase = "";
    // WARNING: a ruling holds for the whole Run, so a later Slice's or the gate's review cannot raise it again.
    const overruled: Array<Finding> = [];
    const carried: Array<Finding> = [];
    const buildSlice = (ticket: Slice) =>
      Effect.gen(function* () {
        const stem = pipe(ticket.file, Str.replace(/\.md$/, ""));
        // WARNING: leave domain unset when a legacy ticket omits **Domain:** so choose() runs run-option, repo detection, and classifier fallback instead of stamping "general".
        const sliceDomain = ticket.domain ?? undefined;
        const agent = holder === null ? BUILDER : `${BUILDER}-${stem}`;
        const about = { ticket: { file: ticket.file, title: ticket.title } };
        const doing = {
          agent,
          role: "implementer",
          domain: sliceDomain,
          pushes: true,
          repairs: "until-no-progress",
          output: SliceBuilt,
        } as const;
        yield* host.checkpoint(runId, { ticket: ticket.file, status: "started", claims: [] });
        const conflict = yield* integrateNow;
        const base = yield* Activity.make({
          name: `${stem}.base`,
          success: Schema.String,
          error: WorkflowError,
          execute: Effect.map(host.evidence(runId, cwd), ({ final }) => final.head_sha),
        });
        if (firstBase === "") {
          firstBase = base;
        }
        const criteria =
          ticket.criteria.length === 0
            ? "None beyond what the ticket says."
            : Arr.join(
                Arr.map(ticket.criteria, (one) => `- ${one}`),
                "\n",
              );
        const first = {
          ...doing,
          operation: ticket.file,
          instructions: recovers === undefined ? prompts.slice : prompts.recovery,
          input: {
            parent,
            ...told,
            ...about,
            verify: yield* checksNow,
            criteria:
              scope && holder === null && planned
                ? `${criteria}\n\n${scope.instructions}`
                : criteria,
            measure:
              ticket.benchmark === null
                ? ""
                : measuredBy("measure", benchmarkFile(told.inputs.plan, ticket.benchmark)),
            conflict,
            proof: proofOf(told),
            deciding:
              place.task === null
                ? ""
                : ` and on the Task, where the agents that build it read it: \`collie_do\` with \`{"kind":"task_decision","task":"${place.task}","text":"<the assumption>"}\``,
          },
        };
        const handOver = {
          slice: true,
          ...(scope && { selection: scope.instructions }),
          ticket: ticket.file,
          accepted: [...accepted],
          checks: ticket.checks,
        } as const;
        // WARNING: the agent that planned builds Slice 1; a plan written elsewhere goes to a fresh agent with the Hand-over. Each later Slice starts fresh so its domain routes freely without changing a running Harness (ADR-0030).
        let built = yield* holder === null
          ? agentWork(planned ? first : { ...first, handOver })
          : agentWork({
              ...first,
              takesOver: { agent: holder.agent, why: `finished ${holder.last}` },
              handOver,
            });
        let last = ticket.file;
        let rounds: Array<Round> = [];
        let since = "";
        let handed: ReadonlyArray<Handed> = [];
        let reviews = 0;
        const priorLedger: Array<PriorFinding> = [];
        const ledgerKeys = new Set<string>();
        const rememberPrior = (entry: PriorFinding) => {
          const key = `${entry.status}:${entry.file ?? ""}:${entry.title}`;
          if (!ledgerKeys.has(key)) {
            ledgerKeys.add(key);
            priorLedger.push(entry);
          }
        };
        const notes = [noteOf(built)];
        const builds = [built];
        for (let n = 1; ; n++) {
          const ruled = yield* settle({
            stem,
            about: ticket.file,
            round: n,
            handed,
            disputes: built.disputed ?? [],
            overruled,
          });
          if (ruled?.overruled === true) {
            // WARNING: dropping a finding is progress no diff shows; one handed back again is not.
            rounds = [];
          }
          const previousHanded = handed;
          handed = ruled?.again ?? [];
          const now = yield* checked(`${stem}.round-${n}.checks`, since, base, built);
          let failures = [...now.failures, ...(ruled?.failures ?? [])];
          // WARNING: review only a head whose Checks pass (D3).
          if (failures.length === 0) {
            reviews += 1;
            const review = yield* reviewed({
              stem,
              ticket,
              at: reviews,
              round: n,
              base,
              criteria,
              notes,
              answered: last,
              overruled,
              priorLedger: reviews > 1 ? [...priorLedger] : [],
              peerAgent: agent,
            });
            const overruledKeys = new Set(Arr.map(overruled, findingKey));
            for (const one of review.report.fixed) {
              rememberPrior(priorEntry(reviews, "settled", one.title, one.file));
            }
            for (const one of review.report.dropped) {
              rememberPrior(priorEntry(reviews, "settled", one.title, one.file, one.reason));
            }
            for (const one of review.report.disputed) {
              if (!overruledKeys.has(findingKey(one))) {
                rememberPrior(priorEntry(reviews, "disputed", one.title, one.file, one.reason));
              }
            }
            const raisedKeys = new Set(Arr.map(review.handed, (h) => findingKey(h.finding)));
            for (const prev of previousHanded) {
              const key = findingKey(prev.finding);
              if (!raisedKeys.has(key) && !overruledKeys.has(key)) {
                rememberPrior(
                  priorEntry(reviews, "settled", prev.finding.title, prev.finding.file),
                );
              }
            }
            handed = review.handed;
            failures = [...Arr.map(handed, (one) => handedBack(one)), ...review.unjudged];
          }
          if (failures.length === 0) {
            break;
          }
          rounds.push({
            head: now.head,
            failures: Arr.map(failures, ({ key, files }) => ({ key, files })),
            changedSinceLast: now.changed,
          });
          const stop = noProgress(rounds);
          if (stop !== null) {
            yield* parks(`${stem}.round-${n}`, `${ticket.file}: ${stop}`, "no-progress");
            rounds = [];
          }
          since = now.head;
          last = `${stem}.round-${n + 1}`;
          built = yield* agentWork({
            ...doing,
            operation: last,
            instructions: prompts.fix,
            input: {
              ...told,
              ...about,
              verify: yield* checksNow,
              round: String(n + 1),
              failures: Arr.join(
                Arr.map(failures, (one) => `- ${one.said}`),
                "\n",
              ),
            },
          });
          notes.push(noteOf(built));
          builds.push(built);
        }
        holder = sliceDomain === undefined ? { agent, last } : { agent, last, domain: sliceDomain };
        accepted.push(`${ticket.file} — ${built.changed}`);
        acceptedTickets.push(ticket);
        for (const one of builds) {
          everyBuild.push(one);
          assumed.push(...one.assumed);
        }
        done.add(ticket.file);
        yield* host.checkpoint(runId, {
          ticket: ticket.file,
          status: "done",
          claims: [ticket.title],
        });
      });

    let tickets: ReadonlyArray<Slice> = yield* ticketsNow;
    for (;;) {
      const clash = identityProblem(Arr.map(tickets, (one) => one.file));
      if (clash !== null) {
        return yield* new WorkflowError({ reason: clash });
      }
      const ticket = yield* pickable(tickets, done);
      if (ticket === undefined) {
        break;
      }
      yield* building(buildSlice(ticket), {
        item: ticket.file,
        items: Arr.map(tickets, (one) => one.file),
      });
      tickets = yield* ticketsNow;
    }
    if (accepted.length === 0) {
      return yield* new WorkflowError({ reason: `${source.value}/issues/ holds no ticket` });
    }
    return yield* deliverSlices({
      place,
      // WARNING: the work as given, not the plan written from it, so a Linear issue is still linked.
      source: ask.source,
      told,
      from: holder ?? { agent: BUILDER, last: "" },
      accepted,
      tickets: acceptedTickets,
      assumed: Arr.dedupe(assumed),
      claimed: Rec.fromEntries(Arr.flatMap(everyBuild, (one) => Rec.toEntries(claimsOf(one)))),
      judged: Rec.fromEntries(
        Arr.map(JUDGED, (key) => [
          key,
          judged.size > 0 && Arr.every([...judged.values()], (one) => one[key] === true),
        ]),
      ),
      base: firstBase,
      overruled,
      carried,
      settle,
      parks,
    });
  });
