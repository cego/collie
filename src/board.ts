// WARNING: read-only and derived: nothing infers what the files do not say; a finished Run with a merge request has not been merged by anyone.
import { readStageProof } from "./shipping";
import type { ShippingAction } from "./shipping";
import {
  fallbacksOf,
  lastOrdered,
  launchDir,
  Launches,
  launchesAhead,
  launchesOf,
} from "./launches";
import { readQueue } from "./delivery-queue";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Rec from "effect/Record";
import { Clock, Context, Effect, FileSystem, Option, Result, Schema, flow } from "effect";
import { lastAudit, readAudit } from "./audit";
import { resumesIn } from "./outcomes";
import { planDirOf } from "./run-detail";
import { MERGE_REQUEST, readAhead, RunRecords } from "./run-records";
import { derived, timedBuild } from "./costs";
import type { RunRecordsApi } from "./run-records";
import { openReports, readDrift } from "./drift";
import { describeAction } from "./lines";
import type { PickItem } from "./inputs";
import type { AgentInfo } from "./herdr";
import { latest, readDispositions, refRuns } from "./disposition";
import { readSeen, seenSince } from "./seen";
import { runTitle } from "./naming";
import { changeKey, planIssuesIn, planReposOf } from "./plan";
import { escalationOf, escalationsFor, everyProposal, pendingFor } from "./proposals";
import type { ProposalLine, ProposalRecord } from "./proposals";
import { registeredForRuns } from "./registry";
import type { AgentEntry } from "./registry";
import { listRuns, newestFirst, settled as ended } from "./runs";
import type { RunFacts, RunState } from "./runs";
import { hostInstallation, listProjects } from "./project";
import type { ProjectRecord } from "./project";
import { Store } from "./store";
import { sharedNamed } from "./project-model";
import { diffTargetOf, ontoOf } from "./strategies";
import type { PluginEnv } from "./env";
import { isFollowing, isQueued, listLiveTasks, membershipOf } from "./task";
import { contextMark, contextMarks } from "./task-context";
import type { TaskRecord } from "./task";
import { agoShort, spanned, epochMs } from "./time";
import {
  commandOf,
  ranOneTest,
  ranCommand,
  passed,
  readLatestProofs,
  readVerifications,
} from "./verify";
import type { CheckCommand, Verification } from "./verify";
import { approvedFor, approvedIn } from "./verify-spec";
import { readIntent } from "./intent";
import { BLOCKING_FINDINGS, OPEN_FINDINGS } from "./finding-status";
import { checkFace, checkSaid, marksCheck, markersOf } from "./checks";
import { timedFlow, turnsLong } from "./flow-timing";
import { runningChecks } from "./check-processes";
import { waitLine } from "./memory-wait";
import { runWaits } from "./run-waits";
import { awaitingLine } from "./awaiting";
import { MERGE_POLL_MS, mrOf, mrsOfRun, readBoardMergeFacts } from "./merges";
import { filed, NOTHING_TO_LAND, settlementOf, standingOf } from "./standing";
import type { Recorded } from "./standing";
import { offersOf } from "./lifecycle";
import { mrIdWith, needsProject } from "./mr";
import { Branches, branchKey } from "./branches";
import { named, withHeldBatch } from "./store-writes";
import type { Moved } from "./store-writes";
import type { Branch, BranchesApi } from "./branches";
import type {
  Disposition,
  Flow,
  ForgeChecks,
  Mergeability,
  OfferView,
  RunningCheck,
} from "./board-model";
import { laneWaitOf, stripOf } from "./flow";
import { Foreground } from "./foreground";
import { flowInputsFor, taskFlowFor } from "./flow-read";
import { machineName, peersOf } from "./peers";
import { Deliveries, deliveriesAhead, deliveriesOf, SENT_STATES, toldIn } from "./steering";
import { finishedOnRecord } from "./cards";
import { CardRows } from "./card-rows";
import { owedLocally } from "./check-proof";
import {
  Answered,
  flowActions,
  mrId,
  mrIdProject,
  waitsOnOf,
  mrLabel,
  mrWords,
  parseMrTarget,
  readMrRef,
  forgeOfRef,
  readyToRelease,
  ENDED_AGENT,
  LANDED_STATES,
  said,
  phased,
  saidAt,
  sortBoard,
} from "./board-model";
import type {
  AgentFallback,
  BoardAgent,
  BoardOffer,
  Checks,
  Decision,
  MrState,
  Proposal,
  ReadyToRelease,
  Reopened,
  Said,
  StepState,
  TaskState,
  TaskView,
  Text,
} from "./board-model";

export interface PendingChoice {
  id: string;
  kind: "menu" | "ask";
  run: string;
  step: string;
  header: string;
  footer: string;
  items: ReadonlyArray<PickItem>;
}

const DEPLOYED = { "on-stage": " On stage.", "in-prod": " In production." } as const;

const finishedAt = Effect.fn("Board.finishedAt")(function* (run: RunFacts) {
  if (run.finished !== null) {
    return epochMs(run.finished);
  }
  const at = yield* finishedOnRecord(run.dir);
  return at === null ? null : epochMs(at);
});

const toldBy = Effect.fn("Board.toldBy")(function* (
  stateDir: string,
  runId: string,
  agent: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const log = yield* fs
    .readFileString(`${stateDir}/agents/${runId}/agents.log`)
    .pipe(Effect.orElseSucceed(() => ""));
  return toldIn(log, agent);
});

const reopenedOf = Effect.fn("Board.reopenedOf")(function* (
  stateDir: string,
  run: RunFacts,
  live: ReadonlyMap<string, AgentInfo>,
) {
  const ended = yield* finishedAt(run);
  if (ended === null) {
    return null;
  }
  const steer = Arr.filter(
    yield* deliveriesOf(run.id),
    (one) => one.cause.kind === "steer" && SENT_STATES.has(one.state) && epochMs(one.at) > ended,
  )
    .sort((a, b) => pipe(a.at, Str.localeCompare(b.at)))
    .at(-1);
  if (steer === undefined) {
    return null;
  }
  return {
    delivery: steer.id,
    agent: steer.agent,
    told: yield* toldBy(stateDir, run.id, steer.agent),
    status: live.get(steer.agent)?.status ?? "gone",
  } satisfies Reopened;
});

const supersedingOf = Effect.fn("Board.supersedingOf")(function* (
  stateDir: string,
  run: RunFacts,
  live: ReadonlyMap<string, AgentInfo>,
) {
  const messaged = run.superseding ?? [];
  const agent =
    Arr.findFirst(messaged, (one) => {
      const status = live.get(one)?.status;
      return status === "working" || status === "blocked";
    }).pipe(Option.getOrUndefined) ?? messaged.at(-1);
  if (agent === undefined) {
    return null;
  }
  return {
    agent,
    told: yield* toldBy(stateDir, run.id, agent),
    status: live.get(agent)?.status ?? "gone",
  };
});

export type { ForgeChecks } from "./board-model";

export interface ForgeFacts {
  readonly fork?: boolean;
  readonly checks: ForgeChecks;
  readonly head: string | null;
  readonly draft?: boolean;
  readonly mergeable?: Mergeability;
  readonly source?: string;
  readonly target?: string;
  readonly author?: string;
  readonly approvals?: string;
  readonly unresolved?: boolean;
  readonly read?: string;
  readonly asked?: string;
}

export function withForge(collie: Checks, forge: ForgeFacts | null) {
  const said = forge?.checks ?? { state: "unknown" };
  const at = forge?.head ?? ("at" in collie ? collie.at : "");
  if (said.state === "failed") {
    const returned: Checks = { state: "failed", name: said.name, at };
    return returned;
  }
  if (collie.state === "failed") {
    const returned: Checks = collie;
    return returned;
  }
  if (said.state === "running" || collie.state === "running") {
    const returned: Checks = { state: "running" };
    return returned;
  }
  if (said.state === "passed" && collie.state === "passed") {
    const returned: Checks = { state: "passed", at };
    return returned;
  }
  const returned: Checks = collie;
  return returned;
}

export interface Sentence {
  state: TaskState;
  decision: Decision | null;
  step: { id: string; round: { at: number; of: number | null } | null } | null;
  verb: string | null;
  checking: Text | null;
  memory?: string | null;
  awaiting?: string | null;
  reopened: Pick<Reopened, "agent" | "told"> | null;
  silent: Text | null;
  abandoned: Text | null;
  planReady: boolean;
  mrState: MrState | null;
  wave: {
    at: number;
    of: number;
    landed: ReadonlyArray<string>;
    building: ReadonlyArray<string>;
    stopped: ReadonlyArray<string>;
    next: ReadonlyArray<string>;
  } | null;
  failure: { name: string; times: number } | null;
  note: string | null;
  resumed: string | null;
  disposition: { kind: string; ref: string; ago: Text; by: string } | null;
  mr: string | null;
  mrs?: ReadonlyArray<SaidMr> | undefined;
  summary: string | null;
  checks: Checks | null;
  forge?: { readonly checks: ForgeChecks; readonly head: string | null } | null;
  readiness?: ReadyToRelease | null;
  agent: string | null;
  answered?: {
    readonly forge: string;
    readonly ago: Text | null;
    readonly failed: boolean;
  } | null;
  stalled: string | null;
}

const VERBS = new Map<string, string>(
  Rec.toEntries({
    grill: "Working out what you want",
    spec: "Writing the spec",
    tickets: "Cutting the plan into tickets",
    build: "Building",
    fix: "Fixing the review findings",
    "gate-fix": "Fixing what the checks found",
    "second-opinion": "Getting a second opinion on the plan",
    revise: "Revising the plan",
    refine: "Refining the plan",
    review: "Reviewing",
    synthesize: "Reconciling the reviews",
    post: "Posting the review",
    mr: "Opening the merge request",
    next: "Deciding what happens next",
    architecture: "Reading the architecture",
    track: "Tracking the update branches",
    assess: "Assessing the updates",
    merge: "Merging what passed",
    release: "Cutting the release",
    record: "Recording what happened",
  }),
);

export interface SaidMr {
  readonly short: string;
  readonly state: MrState | null;
  readonly merged: boolean;
  readonly disposed: Disposition["kind"] | null;
  readonly ready: boolean;
  readonly waitsOn: ReadonlyArray<string>;
}

function severalSentence(mrs: ReadonlyArray<SaidMr>, historical = false) {
  const each = Arr.flatMap(mrs, (one) =>
    one.merged
      ? []
      : one.disposed !== null
        ? [`${one.short} ${one.disposed}`]
        : one.state === "closed"
          ? [`${one.short} closed without merging`]
          : one.waitsOn.length > 0
            ? [`${one.short} waits on ${Arr.join(one.waitsOn, ", ")}`]
            : [
                `${one.short} ${historical ? (one.state === null ? "has not been read" : "was last read as open") : one.ready ? "ready to release" : "is open"}`,
              ],
  );
  const merged = `${Arr.filter(mrs, (one) => one.merged).length} of ${mrs.length} merged`;
  return `${Arr.join([merged, ...each], "; ")}.`;
}

function verbOf(facts: Sentence) {
  if (facts.verb !== null) {
    return facts.verb;
  }
  if (facts.step === null) {
    return "Starting";
  }
  const id = facts.step.id;
  const kind = pipe(id, Str.slice(Option.getOrElse(pipe(id, Str.lastIndexOf(".")), () => -1) + 1));
  return VERBS.get(kind) ?? VERBS.get(Str.split(kind, "-")[0]) ?? "Working on it";
}

function roundOf(step: Sentence["step"]) {
  if (!step?.round) {
    return "";
  }
  const { at, of } = step.round;
  return of === null ? `, round ${at}` : `, round ${at} of ${of}`;
}

export function stepOfOperation(operation: string) {
  const ticket = /^(\d+)-.*\.md$/.exec(operation);
  if (ticket) {
    return { step: { id: "build", round: null }, verb: `Building ticket ${ticket[1]}` };
  }
  const seat = /^review-(?:(\d+)-.)?/.exec(operation);
  if (seat) {
    return {
      step: { id: "review", round: { at: seat[1] ? Number(seat[1]) : 1, of: null } },
      verb: null,
    };
  }
  const counted = /^(.+?)-(\d+)$/.exec(operation);
  if (counted === null) {
    return { step: { id: operation, round: null }, verb: null };
  }
  return {
    step: { id: counted[1]!, round: { at: Number(counted[2]), of: null } },
    verb: null,
  };
}

function times(n: number) {
  return n === 1 ? "once" : n === 2 ? "twice" : `${n} times`;
}

function clause(repos: ReadonlyArray<string>, singular: string, plural: string) {
  if (repos.length === 0) {
    return [];
  }
  return [`${Arr.join(repos, ", ")} ${repos.length === 1 ? singular : plural}`];
}

function waveSentence(wave: NonNullable<Sentence["wave"]>) {
  const parts = [
    ...clause(wave.landed, "landed", "landed"),
    ...clause(wave.building, "is building", "are building"),
    ...clause(wave.stopped, "stopped", "stopped"),
    ...clause(wave.next, "is next", "are next"),
  ];
  const where = `Wave ${wave.at} of ${wave.of}.`;
  return parts.length === 0 ? where : `${where} ${Arr.join(parts, ", ")}.`;
}

function decisionSentence(decision: Decision) {
  switch (decision.kind) {
    case "question":
      return `Waiting on your answer about ${decision.topic}.`;
    case "proposal":
      return "Collie proposes a correction and waits for your yes.";
  }
}

const short = (sha: string) => pipe(sha, Str.slice(0, 7));

function openSentence(
  mr: string,
  checks: Checks | null,
  agent: string | null,
  readiness: ReadyToRelease | null,
  forge: Sentence["forge"] = null,
) {
  const label = mrLabel(mr);
  const ref = readMrRef(mr);
  const running =
    ref !== null && mrWords(ref).checks === "checks"
      ? "its checks are still running"
      : "its pipeline is still running";
  const handed = agent === null ? "" : `, or tell ${agent} to`;
  const seen: Checks = checks ?? { state: "unchecked" };
  switch (seen.state) {
    case "passed": {
      const lacking = readiness?.missing[0];
      return lacking === undefined
        ? `Ready to release: ${label} is open and its checks passed at ${short(seen.at)}. Next: Release${handed}.`
        : `${label} is open and its checks passed at ${short(seen.at)}, but ${lacking.said}.`;
    }
    case "failed":
      return `${label} is open, but ${seen.name} failed at ${short(seen.at)}. Next: fix ${seen.name}${handed}.`;
    case "running":
      return `${label} is open; ${running}.`;
    case "unchecked": {
      if (forge == null || forge.head === null || forge.checks.state === "unknown") {
        return `${label} is open; its checks have not been read.`;
      }
      if (forge.checks.state === "passed") {
        return `${label} is open; its checks passed at ${short(forge.head)}, but Collie has not checked it there.`;
      }
      return `${label} is open; nothing has checked it.`;
    }
  }
}

function doneSentence(
  disposition: Sentence["disposition"],
  mr: string | null = null,
  mrState: MrState | null = null,
  planReady = false,
  checks: Checks | null = null,
  agent: string | null = null,
  summary: string | null = null,
  readiness: ReadyToRelease | null = null,
  answered: Sentence["answered"] = null,
  forge: Sentence["forge"] = null,
) {
  if (disposition === null) {
    if (planReady) {
      return "Plan ready to implement.";
    }
    if (mr === null) {
      return summary === null || Str.trim(summary) === ""
        ? "Finished; nothing merged yet."
        : `Completed. It reported: “${pipe(Str.trim(summary), Str.replaceAll(/\s+/g, " "))}”`;
    }
    if (mrState !== null && LANDED_STATES.has(mrState)) {
      return `Merged as ${mrLabel(mr)}.${mrState === "on-stage" || mrState === "in-prod" ? DEPLOYED[mrState] : ""}`;
    }
    if (mrState === "closed") {
      const ref = readMrRef(mr);
      const noun = ref === null ? "merge request" : mrWords(ref).noun;
      return `${Str.toUpperCase(noun[0]!)}${pipe(noun, Str.slice(1))} ${mrLabel(mr)} closed without merging.`;
    }
    if (answered == null) {
      return openSentence(mr, checks, agent, readiness, forge);
    }
    if (answered.ago === null) {
      return `${mrLabel(mr)} has not been read.`;
    }
    const lacking = readiness?.missing[0];
    return `${mrLabel(mr)} was last read as open${lacking === undefined ? "" : `, but ${lacking.said}`}.`;
  }
  switch (disposition.kind) {
    case "merged": {
      const deployed = mrState === "on-stage" || mrState === "in-prod" ? DEPLOYED[mrState] : "";
      if (disposition.by === "gitlab" || disposition.by === "github") {
        return (disposition.ref === "" ? "Merged." : `Merged as ${disposition.ref}.`) + deployed;
      }
      return disposition.ref === ""
        ? said`Merged ${disposition.ago}.${deployed}`
        : said`Merged as ${disposition.ref} ${disposition.ago}.${deployed}`;
    }
    case "abandoned":
      return "Abandoned.";
    default:
      return disposition.ref === "" ? "Superseded." : `Superseded by ${disposition.ref}.`;
  }
}

function failedSentence(facts: Sentence) {
  if (facts.failure !== null) {
    return `Stopped after ${facts.failure.name} failed ${times(facts.failure.times)} in a row.`;
  }
  return facts.note === null ? "Stopped without finishing." : `Stopped: ${facts.note}.`;
}

function stalledSentence(facts: Sentence) {
  return `Waiting for you in ${facts.stalled ?? "its pane"}.`;
}

function workingSentence(facts: Sentence) {
  if (facts.checking !== null) {
    return facts.checking;
  }
  if (facts.awaiting != null) {
    return facts.awaiting;
  }
  if (facts.reopened !== null) {
    return facts.reopened.told === null
      ? `Working on what you told ${facts.reopened.agent}.`
      : `Working on what you told ${facts.reopened.agent}: “${facts.reopened.told}”.`;
  }
  if (facts.resumed !== null) {
    return `Resumed with “${facts.resumed}”.`;
  }
  if (facts.wave !== null) {
    const wave = waveSentence(facts.wave);
    return facts.silent === null ? wave : said`${wave} Silent for ${facts.silent}.`;
  }
  const doing = `${verbOf(facts)}${roundOf(facts.step)}`;
  return facts.silent === null ? `${doing}.` : said`${doing}, but silent for ${facts.silent}.`;
}

export function sentenceFor(facts: Sentence) {
  return said`${sentenceOf(facts)}`;
}

function sentenceOf(facts: Sentence) {
  if (
    (facts.state === "failed" || facts.state === "stopped" || facts.state === "abandoned") &&
    facts.disposition === null &&
    facts.mr !== null
  ) {
    return said`${facts.state === "failed" ? failedSentence(facts) : facts.state === "stopped" ? "Stopped by you." : "Its Driver died."} ${doneSentence(null, facts.mr, facts.mrState, false, facts.checks, facts.agent, facts.summary, facts.readiness ?? null, facts.answered, facts.forge)}${answeredLine(facts.answered)}`;
  }
  if (facts.decision !== null) {
    return decisionSentence(facts.decision);
  }
  if (facts.memory != null) {
    return facts.memory;
  }
  switch (facts.state) {
    case "done":
      return said`${
        facts.mrs !== undefined && facts.mrs.length > 1
          ? severalSentence(facts.mrs, facts.answered != null)
          : doneSentence(
              facts.disposition,
              facts.mr,
              facts.mrState,
              facts.planReady,
              facts.checks,
              facts.agent,
              facts.summary,
              facts.readiness ?? null,
              facts.answered,
              facts.forge,
            )
      }${answeredLine(facts.answered)}`;
    case "failed":
      return alsoBecame(failedSentence(facts), facts.disposition);
    case "stopped":
      return alsoBecame("Stopped by you.", facts.disposition);
    case "abandoned":
      return alsoBecame(
        said`Its Driver died ${facts.abandoned ?? "a while ago"}${facts.note === null ? "" : `: ${facts.note}`}.`,
        facts.disposition,
      );
    case "blocked":
      return stalledSentence(facts);
    default:
      return workingSentence(facts);
  }
}

function answeredLine(answered: Sentence["answered"]) {
  if (answered == null) {
    return "";
  }
  if (answered.ago === null) {
    return ` ${answered.forge} could not be read; it has not answered yet.`;
  }
  return answered.failed
    ? said` ${answered.forge} could not be read; it last answered ${answered.ago}.`
    : said` ${answered.forge} last answered ${answered.ago}.`;
}

function alsoBecame(sentence: Text, disposition: Sentence["disposition"]) {
  return disposition === null ? sentence : said`${sentence} ${doneSentence(disposition)}`;
}

export function heldLine(until: string | null) {
  return until === null ? "⏸ Held." : `⏸ Held until ${until}.`;
}

const STEP_STATE: Readonly<Record<RunState, StepState>> = {
  running: "active",
  waiting: "blocked",
  succeeded: "done",
  ended: "done",
  failed: "failed",
  stopped: "failed",
};

function glyphsOf(runs: ReadonlyArray<RunFacts>) {
  return Arr.map([...runs].reverse(), (run) => ({
    name: run.workflow,
    state: STEP_STATE[run.state],
  }));
}

function stateOf(
  status: RunState,
  silent: boolean,
  decision: Decision | null,
  stalled: boolean,
  checking: boolean,
) {
  if (decision !== null) {
    return "blocked";
  }
  if (checking) {
    return "active";
  }
  if (status === "stopped") {
    return "stopped";
  }
  if (status === "failed") {
    return "failed";
  }
  if (status === "succeeded" || status === "ended") {
    return "done";
  }
  // WARNING: checked after the ending statuses, because a finished Run cannot be waiting on anyone.
  if (stalled) {
    return "blocked";
  }
  return silent ? "quiet" : "active";
}

export function lastFailure(records: ReadonlyArray<Pick<Verification, "name" | "result">>) {
  const last = records.at(-1);
  if (last === undefined || last.result !== "fail") {
    return null;
  }
  let times = 0;
  for (const record of [...records].reverse()) {
    if (record.name !== last.name) {
      continue;
    }
    if (record.result !== "fail") {
      break;
    }
    times += 1;
  }
  return { name: last.name, times };
}

export function checksAt(
  records: ReadonlyArray<Verification>,
  head: string | null,
  granted: ReadonlyArray<CheckCommand> = [],
) {
  const approved = owedLocally(granted);
  const checksOf = (record: Verification) =>
    ranOneTest(record)
      ? []
      : approved.length === 0
        ? record.by === "collie"
          ? [record.name]
          : []
        : Arr.map(
            Arr.filter(approved, (spec) => ranCommand(record, spec)),
            (spec) => spec.name,
          );
  const counted = Arr.flatMap(records, (record) =>
    Arr.map(checksOf(record), (name) => ({ name, record })),
  );
  const at = head ?? counted.at(-1)?.record.end.head_sha ?? "";
  const newest = new Map<string, Verification>();
  for (const { name, record } of counted) {
    if (at !== "" && record.end.head_sha === at) {
      newest.set(name, record);
    }
  }
  const red = Option.getOrUndefined(
    Arr.findFirst([...newest.entries()], ([, record]) => !passed(record)),
  );
  if (red !== undefined) {
    const returned: Checks = { state: "failed", name: red[0], at };
    return returned;
  }
  const unrun =
    approved.length === 0
      ? newest.size === 0
      : Arr.some(approved, (spec) => !newest.has(spec.name));
  const returned: Checks = unrun ? { state: "unchecked" } : { state: "passed", at };
  return returned;
}

const headOf = (run: RunFacts) => Effect.map(syncedBranch(run, true), (row) => row?.head ?? null);

function withoutPaths(text: string) {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- This replacement depends on each match; Effect String accepts only string replacements.
  return text.replaceAll(/(?:^|\s)\/(?:[^\s/]+\/)+([^\s/]+)/g, (whole, last: string) =>
    pipe(whole, Str.startsWith(" ")) ? ` ${last}` : last,
  );
}

const LEADING_GLYPH = /^[^\p{L}\p{N}\s]+\s+/u;

function namesOf(label: string, run: RunFacts) {
  const clean = withoutPaths(Str.trim(pipe(label, Str.replace(LEADING_GLYPH, ""))));
  const at = Option.getOrElse(pipe(clean, Str.indexOf(" | ")), () => -1);
  if (at >= 0) {
    return { project: pipe(clean, Str.slice(0, at)), name: pipe(clean, Str.slice(at + 3)) };
  }
  const name = runTitle(run);
  const named = clean === "" || clean === name;
  const project = named ? basename(run.project) : pipe(name, Str.includes(clean)) ? "" : clean;
  return { project, name };
}

function basename(path: string) {
  return Str.split(pipe(path, Str.replace(/\/+$/, "")), "/").at(-1) ?? path;
}

const linearOf = (view: TaskView, task: TaskRecord) => {
  const linked: TaskView =
    task.linear === undefined
      ? view
      : { ...view, linear: { identifier: task.linear.identifier, url: task.linear.url } };
  return linked;
};

const queuedNames = (task: TaskRecord) => {
  const clean = withoutPaths(Str.trim(task.label));
  const at = Option.getOrElse(pipe(clean, Str.indexOf(" | ")), () => -1);
  return at < 0
    ? { project: basename(task.cwd), name: clean }
    : { project: pipe(clean, Str.slice(0, at)), name: pipe(clean, Str.slice(at + 3)) };
};

// WARNING: a queued Task has no Run, so nothing of a live card is invented for it.
const queuedView = (
  task: TaskRecord,
  now: number,
  context: number,
  escalated: ProposalRecord | undefined,
) => {
  const created = epochMs(task.created_at);
  const { project, name } = queuedNames(task);
  const decision = escalated === undefined ? null : asProposal(escalated);
  const view: TaskView = {
    id: task.id,
    name,
    project,
    state: decision === null ? "quiet" : "blocked",
    steps: [],
    sentence: decision === null ? (task.instruction ?? task.label) : decisionSentence(decision),
    age: agoShort(Number.isNaN(created) ? 0 : created, now),
    drift: null,
    held: null,
    heldBy: null,
    decision,
    agents: [],
    children: [],
    mr: null,
    branch: null,
    disposition: null,
    landed: false,
    ended: null,
    mrState: null,
    planReady: false,
    offer: null,
    run: "",
    runs: [],
    at: Number.isNaN(created) ? now : created,
    queued: true,
    projectId: task.project ?? null,
    membershipSeq: membershipOf(task).seq,
  };
  const dated: TaskView = Number.isNaN(created) ? view : { ...view, started: created };
  const followed: TaskView = isFollowing(task) ? { ...dated, following: true } : dated;
  const marked: TaskView = context > 0 ? { ...followed, contextSeq: context } : followed;
  const herded: TaskView = task.herd ? { ...marked, herd: task.herd } : marked;
  return phased(linearOf(herded, task), "");
};

const BUILDER_ROLE = "implementer";

const groupedRegistered = new WeakMap<ReadonlyArray<AgentEntry>, Map<string, Array<AgentEntry>>>();
const registeredByRun = (registered: ReadonlyArray<AgentEntry>) => {
  const kept = groupedRegistered.get(registered);
  if (kept !== undefined) {
    return kept;
  }
  const byRun = new Map<string, Array<AgentEntry>>();
  for (const entry of registered) {
    const known = byRun.get(entry.runId);
    if (known === undefined) {
      byRun.set(entry.runId, [entry]);
    } else {
      known.push(entry);
    }
  }
  groupedRegistered.set(registered, byRun);
  return byRun;
};

// WARNING: one entry per live agent however many Runs it worked for: a card counts agents, not work.
function agentsOf(
  runs: ReadonlyArray<RunFacts>,
  registered: ReadonlyArray<AgentEntry>,
  live: ReadonlyMap<string, AgentInfo>,
  fallbacks: ReadonlyArray<AgentFallback>,
) {
  const byRun = registeredByRun(registered);
  const found = new Map<string, BoardAgent>();
  for (const run of runs) {
    const own = byRun.get(run.id) ?? [];
    const building = Arr.some(own, (entry) => entry.role === BUILDER_ROLE && live.has(entry.agent));
    for (const entry of own) {
      const agent = live.get(entry.agent);
      if (
        agent === undefined &&
        building &&
        entry.role === BUILDER_ROLE &&
        !found.has(entry.agent)
      ) {
        found.set(entry.agent, {
          name: entry.agent,
          role: entry.role,
          status: ENDED_AGENT,
          now: null,
          run: run.id,
        });
      }
      if (agent === undefined || found.has(agent.name)) {
        continue;
      }
      const fallback = Arr.findFirst(fallbacks, (one) => one.agent === agent.name);
      found.set(agent.name, {
        name: agent.name,
        role: entry.role,
        status: agent.status,
        now: null,
        run: run.id,
        ...(Option.isSome(fallback) && { fallback: fallback.value.next }),
      });
    }
  }
  return [...found.values()];
}

const holderOf = Effect.fn("Board.holderOf")(function* (run: RunFacts) {
  const last = Option.getOrUndefined(
    yield* lastAudit(run.dir, ["hold", "unhold"]).pipe(Effect.orElseSucceed(() => Option.none())),
  );
  return last?.operation === "hold" ? { by: last.actor.origin, reason: last.reason ?? "" } : null;
});

const resumedWith = Effect.fn("Board.resumedWith")(function* (run: RunFacts) {
  const last = Option.getOrUndefined(
    yield* lastAudit(run.dir, null).pipe(Effect.orElseSucceed(() => Option.none())),
  );
  if (last?.operation !== "answer") {
    return null;
  }
  if (((yield* lastOrdered(run.id))?.at ?? 0) > epochMs(last.at)) {
    return null;
  }
  const answered = Schema.decodeUnknownOption(Answered)(last.result);
  return Option.isSome(answered) ? answered.value.value : null;
});

const fanOf = Effect.fn("Board.fanOf")(function* (
  parent: RunFacts,
  children: ReadonlyArray<RunFacts>,
) {
  const planDir = yield* planDirOf(parent).pipe(Effect.orElseSucceed(() => null));
  const plan =
    planDir === null
      ? null
      : yield* planReposOf(planDir, parent.cwd).pipe(Effect.orElseSucceed(() => null));
  const started = new Map<string, RunFacts>();
  for (const child of children) {
    const key = changeKey({ path: child.repo ?? "", change: child.change ?? undefined });
    if (!started.has(key)) {
      started.set(key, child);
    }
  }
  const planned = plan === null || plan.refusal !== null ? [] : plan.waves;
  const unplanned = Arr.filter([...started.keys()], (repo) => !planned.flat().includes(repo));
  const waves = unplanned.length === 0 ? planned : [...planned, unplanned];
  const placed = Arr.flatMap(waves, (wave, at) =>
    Arr.map(wave, (repo) => ({
      parent: parent.id,
      repo,
      wave: at + 1,
      run: started.get(repo)?.id ?? null,
    })),
  );
  const rows = Arr.map(waves.flat(), (repo) => {
    const run = started.get(repo);
    return {
      repo,
      run: run?.id ?? null,
      state: run === undefined ? "todo" : STEP_STATE[run.state],
      mr: run === undefined ? null : mrOf(run),
    };
  });
  const reached = Option.getOrElse(
    Arr.findLastIndex(waves, (wave) => Arr.some(wave, (repo) => started.has(repo))),
    () => -1,
  );
  const where = (state: StepState) =>
    Arr.map(
      Arr.filter(rows, (row) => row.state === state),
      (row) => row.repo,
    );
  return {
    children: rows,
    waves: placed,
    wave: {
      at: reached + 1,
      of: waves.length,
      landed: where("done"),
      building: [...where("active"), ...where("blocked")],
      stopped: where("failed"),
      next: where("todo"),
    },
  };
});

// WARNING: a stop suspends a Run, so its parent waits on it forever; a finished child hands back its own work.
const over: (run: RunFacts, runs: ReadonlyArray<RunFacts>) => boolean = (run, runs) => {
  if (ended(run)) {
    return true;
  }
  if (run.asking.length > 0 || run.parked !== null) {
    return false;
  }
  const children = Arr.filter(runs, (one) => one.parent === run.id);
  return (
    Arr.some(children, (child) => child.state === "stopped" || !ended(child)) &&
    Arr.every(children, (child) => over(child, runs))
  );
};

const lastStopBy = (run: RunFacts) =>
  lastAudit(run.dir, ["stop"]).pipe(
    Effect.map((last) => Option.getOrUndefined(last)?.actor.origin),
    Effect.orElseSucceed(() => undefined),
  );

function leaderOf(runs: ReadonlyArray<RunFacts>) {
  return Option.getOrUndefined(Arr.findFirst(runs, (run) => !over(run, runs))) ?? runs[0]!;
}

const dispositionOf = Effect.fn("Board.dispositionOf")(function* (runs: ReadonlyArray<RunFacts>) {
  let newest: Disposition | null = null;
  for (const run of runs) {
    const seen = latest(yield* readDispositions(run.dir).pipe(Effect.orElseSucceed(() => [])));
    if (seen !== null && (newest === null || epochMs(seen.at) > epochMs(newest.at))) {
      newest = seen;
    }
  }
  return newest;
});

const DAY_MS = 24 * 60 * 60 * 1000;

type TargetRun = Pick<
  RunFacts,
  "id" | "task" | "cwd" | "project" | "branch" | "mr" | "settled" | "dir" | "state"
>;

const ArchivedCheckout = Schema.fromJsonString(
  Schema.Struct({
    cwd: Schema.optional(Schema.String),
    branch: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const ArchivedInput = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const isText = Schema.is(Schema.String);

const targetMrOf = (run: Pick<RunFacts, "mr" | "settled">) => {
  if (run.mr !== null) {
    return run.mr;
  }
  const target = diffTargetOf(run.settled)?.value ?? null;
  return target !== null && parseMrTarget(target) !== null ? target : null;
};

const mrIdOf = (run: TargetRun) => {
  const mr = targetMrOf(run);
  return mr === null ? Effect.succeed(null) : mrIdAt(mr, run);
};

// WARNING: a build never asks git; it reads what the git syncer last read.
class SyncedBranches extends Context.Service<
  SyncedBranches,
  { readonly rows: ReadonlyMap<string, Branch>; readonly want: BranchesApi["want"] }
>()("collie/SyncedBranches") {}

const withSyncedBranches = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const branches = yield* Branches;
    return yield* Effect.provideService(effect, SyncedBranches, {
      rows: yield* branches.all,
      want: branches.want,
    });
  });

const syncedBranch = (run: Pick<RunFacts, "cwd" | "dir" | "branch" | "state">, wanted = false) =>
  Effect.gen(function* () {
    const synced = yield* SyncedBranches;
    const row = synced.rows.get(branchKey(run.cwd, run.branch));
    if (row === undefined && wanted) {
      yield* synced.want(run);
    }
    return row ?? null;
  });

const mrIdAt = (mr: string, run: Pick<RunFacts, "cwd" | "dir" | "branch" | "state">) =>
  Effect.map(syncedBranch(run, needsProject(mr)), (row) => mrIdWith(mr, row?.project ?? null));

const normalizeRepo = (repo: string | null) =>
  repo === null || repo === "" ? null : Str.toLowerCase(repo);

const repoOf = Effect.fnUntraced(function* (run: TargetRun, id: string | null = null) {
  const row = yield* syncedBranch(run, run.branch !== null);
  if (row?.project) {
    return normalizeRepo(row.project);
  }
  if (id !== null) {
    return normalizeRepo(mrIdProject(id));
  }
  const carried = yield* mrIdOf(run);
  return carried === null ? null : normalizeRepo(mrIdProject(carried));
});

const sameRepo = (
  a: Pick<RunFacts, "cwd" | "project">,
  aRepo: string | null,
  b: Pick<RunFacts, "cwd" | "project">,
  bRepo: string | null,
) => {
  const left = normalizeRepo(aRepo);
  const right = normalizeRepo(bRepo);
  return left !== null && right !== null
    ? left === right
    : (a.cwd !== "" && a.cwd === b.cwd) || (a.project !== "" && a.project === b.project);
};

type CarriedMr = { run: RunFacts; id: string | null; mr: string | null };

// WARNING: one entry per merge request a Run opened or targeted, so none it recorded is dropped.
const carriedOf = (run: RunFacts) => {
  const mrs = mrsOfRun(run);
  return mrs.length === 0
    ? Effect.succeed<ReadonlyArray<CarriedMr>>([{ run, id: null, mr: null }])
    : Effect.forEach(mrs, (mr) => Effect.map(mrIdAt(mr, run), (id) => ({ run, id, mr })));
};

interface Carried {
  readonly id: string | null;
  readonly mr: string;
  readonly owner: RunFacts;
}

const openedRevert = (run: RunFacts) => {
  const pointed = diffTargetOf(run.settled)?.value ?? null;
  if (pointed === null || run.mr === null) {
    return false;
  }
  const target = mrId(pointed);
  const opened = mrId(run.mr);
  return target !== null && opened !== null && target !== opened;
};

// WARNING: a target only the forge names is shown only when shared, since the board cannot tell the default branch without git.
const targetOf = (
  projects: ReadonlyArray<ProjectRecord>,
  runs: ReadonlyArray<RunFacts>,
  lead: Carried | undefined,
  forge: ReadonlyMap<string, ForgeFacts>,
  project: string | null,
  reverted?: { readonly mr: string },
  merge?: {
    readonly by: "manager";
    readonly entry: string;
    readonly at: string;
    readonly sha: string;
  },
) => {
  const onto = Option.getOrNull(
    Arr.findFirst(
      Arr.map(runs, (run) => ontoOf(run.settled)),
      (one) => one !== null,
    ),
  );
  const branch = onto ?? (lead?.id == null ? undefined : forge.get(lead.id)?.target);
  if (!branch) {
    return undefined;
  }
  const repository =
    (lead === undefined ? null : (readMrRef(lead.mr)?.project ?? null)) ??
    Option.getOrUndefined(Arr.findFirst(projects, (one) => one.id === project))?.repository ??
    null;
  const shared = sharedNamed(projects, repository, branch);
  const base =
    shared !== null ? { branch, shared: shared.name } : onto === null ? undefined : { branch };
  if (base === undefined) {
    return undefined;
  }
  const target: NonNullable<TaskView["target"]> = {
    ...base,
    ...(reverted !== undefined && { reverted }),
    ...(merge !== undefined && { merge }),
  };
  return target;
};

function mrsOf(
  carried: ReadonlyArray<{ readonly run: RunFacts; readonly mr: string; readonly id: string }>,
  waves: ReadonlyArray<{ readonly run: string | null; readonly wave: number }>,
) {
  const waveOf = new Map(Arr.map(waves, (one) => [one.run, one.wave]));
  const byId = new Map<
    string,
    { id: string; mr: string; runs: Array<RunFacts>; said: Array<string> }
  >();
  for (const { run, mr, id } of carried) {
    const known = byId.get(id);
    if (known === undefined) {
      byId.set(id, { id, mr, runs: [run], said: [mr] });
    } else if (!known.runs.includes(run)) {
      known.runs.push(run);
      known.said.push(mr);
    }
  }
  const least = (entry: { runs: Array<RunFacts> }, of: (run: RunFacts) => number) =>
    Math.min(...Arr.map(entry.runs, of));
  const wave = (entry: { runs: Array<RunFacts> }) =>
    least(entry, (run) => waveOf.get(run.id) ?? Infinity);
  const seen = (entry: { runs: Array<RunFacts> }) => least(entry, (run) => epochMs(run.created));
  return Arr.map(
    [...byId.values()].sort((a, b) => wave(a) - wave(b) || seen(a) - seen(b)),
    (entry) => ({
      ...entry,
      owner: Option.getOrElse(
        Arr.findFirst(entry.runs, (run, at) => run.mr !== null && entry.said[at] === run.mr),
        () => entry.runs[0]!,
      ),
    }),
  );
}

const revivedOf = Effect.fn("Board.revivedOf")(function* (runs: ReadonlyArray<RunFacts>) {
  const revived: Array<string> = [];
  for (const run of runs) {
    if (run.held || run.state === "stopped") {
      continue;
    }
    const resumed = Arr.map(
      resumesIn(yield* readAudit(run.dir).pipe(Effect.orElseSucceed(() => []))),
      (one) => epochMs(one.at),
    ).sort((a, b) => a - b);
    const last = resumed.at(-1);
    if (last === undefined) {
      continue;
    }
    const abandoned = Arr.filter(
      yield* readDispositions(run.dir).pipe(Effect.orElseSucceed(() => [])),
      (line) => line.kind === "abandoned",
    );
    if (abandoned.length > 0 && last > epochMs(abandoned.at(-1)!.at)) {
      revived.push(run.id);
    }
  }
  return revived;
});

// WARNING: the board's cards resolve with these same reads, so a Task's index and its card agree.
const mrsCarried = Effect.fnUntraced(function* (runs: ReadonlyArray<RunFacts>) {
  const carried = Arr.flatten(yield* Effect.forEach(newestFirst(runs), carriedOf));
  const entries = mrsOf(
    Arr.flatMap(carried, ({ run, id, mr }) =>
      id === null || mr === null ? [] : [{ run, id, mr }],
    ),
    [],
  );
  return {
    entries: Arr.map(entries, (one) => ({
      ...wordsOf(one.id, one.mr),
      id: one.id,
      owner: one.owner.id,
      runs: one.runs,
      said: one.said,
    })),
    unresolved: Arr.flatMap(carried, ({ run, id, mr }) =>
      id === null && mr !== null ? [{ run, mr }] : [],
    ),
  };
});

export const taskMrs = Effect.fn("Board.taskMrs")(function* (runs: ReadonlyArray<RunFacts>) {
  return yield* withSyncedBranches(mrsCarried(runs));
});

export const tasksMrs = Effect.fn("Board.tasksMrs")(function* (
  tasks: ReadonlyArray<ReadonlyArray<RunFacts>>,
) {
  return yield* withSyncedBranches(Effect.forEach(tasks, mrsCarried));
});

export const ownedMrs = Effect.fn("Board.ownedMrs")(function* (runs: ReadonlyArray<RunFacts>) {
  return (yield* taskMrs(runs)).entries;
});

const ledgerOf = Effect.fn("Board.ledgerOf")(function* (
  run: RunFacts,
  card: string,
  cardOf: Pick<ReadonlyMap<string, string>, "get">,
  machine: string,
  trusted: ReadonlySet<string>,
  localInstallation: string | null,
  resolveTarget: (word: string) => Effect.Effect<TargetRun | undefined>,
) {
  const lines = yield* readDispositions(run.dir).pipe(Effect.orElseSucceed(() => []));
  const carried = yield* mrIdOf(run);
  return yield* Effect.forEach(
    lines,
    Effect.fnUntraced(function* (line) {
      const mr =
        line.successor?.work.mr !== undefined
          ? line.successor.work.mr
          : line.ref === ""
            ? null
            : (mrId(line.ref, { project: carried === null ? null : mrIdProject(carried) }) ??
              (yield* mrIdAt(line.ref, run)));
      const local = yield* Effect.forEach(
        refRuns(line.ref, machine),
        Effect.fnUntraced(function* (word) {
          const target = yield* resolveTarget(word);
          if (target === undefined || target.id === run.id) {
            return false;
          }
          const other = yield* mrIdOf(target);
          const targetCard = cardOf.get(word) ?? target.task ?? target.id;
          if (targetCard === card) {
            // WARNING: within one Task, only a branch-only Run hands its obligation on to a Run that carries a merge request; an MR stays owed by the Task.
            return mrOf(run) === null && other !== null;
          }
          if (carried !== null && other !== null) {
            return carried === other;
          }
          if (other === null) {
            return (
              run.branch !== null &&
              run.branch === target.branch &&
              sameRepo(run, yield* repoOf(run, carried), target, yield* repoOf(target, null))
            );
          }
          // WARNING: `carried` is null for a branch-only Run and for one whose merge request has no id; mrOf tells them apart.
          return mrOf(run) === null;
        }),
      );
      return {
        run: run.id,
        line,
        mr,
        elsewhere:
          (line.kind === "superseded" &&
            line.successor !== undefined &&
            trusted.has(line.successor.machine.installation) &&
            (localInstallation !== null &&
            line.successor.machine.installation === localInstallation &&
            line.successor.task === card
              ? mrOf(run) === null && line.successor.work.mr !== null
              : line.successor.work.mr !== null
                ? line.successor.work.mr === carried || mrOf(run) === null
                : carried === null &&
                  run.branch !== null &&
                  line.successor.work.branch === run.branch)) ||
          Arr.some(local, Boolean),
      };
    }),
  );
});

function dispositionFor(
  entry: Carried & { readonly id: string },
  ledgers: ReadonlyMap<string, ReadonlyArray<Recorded>>,
) {
  const named = Arr.flatMap([...ledgers], ([run, lines]) =>
    Arr.flatMap(lines, ({ line, mr }) =>
      (line.ref === "" ? run === entry.owner.id : mr === entry.id) ? [line] : [],
    ),
  );
  return named.sort((a, b) => epochMs(a.at) - epochMs(b.at)).at(-1) ?? null;
}

export function wordsOf(id: string, said: string) {
  const own = readMrRef(said);
  return mrWords(own !== null && mrId(mrWords(own).target) === id ? own : readMrRef(`mr:${id}`)!);
}

const dispositionLine = (line: Disposition) =>
  line.ref === "" ? line.kind : `${line.kind} ${mrLabel(line.ref)}`;

const branchOwed = Effect.fn("Board.branchOwed")(function* (run: RunFacts) {
  if (run.branch === null) {
    return null;
  }
  const nothing = yield* RunRecords.use((records) => records.fact(run.id, NOTHING_TO_LAND));
  return nothing !== null ? null : run.branch;
});

const nothingToFile = Effect.fn("Board.nothingToFile")(function* (
  runs: ReadonlyArray<RunFacts>,
  planIssuesOf: (run: RunFacts) => ReturnType<typeof planIssuesIn> = (run) => planIssuesIn(run.dir),
) {
  for (const run of runs) {
    if (
      filed({
        branch: yield* branchOwed(run),
        mr: mrOf(run),
        planIssues: yield* planIssuesOf(run),
      })
    ) {
      return false;
    }
  }
  return true;
});

function asProposal(line: Extract<ProposalLine, { kind: "proposal" }>) {
  const returned: Proposal = {
    kind: "proposal",
    id: line.id,
    hash: line.content_hash,
    text: line.escalation?.question ?? line.interpretation,
    ...(line.escalation?.question !== undefined && { escalation: escalationOf(line) }),
    actions: Arr.map(line.actions, (action, at) => ({
      text: describeAction(action),
      allowed: line.allowed_now.includes(at),
    })),
  };
  return returned;
}

const READS_AT_ONCE = 8;

const DEFAULT_QUIET_MS = 5 * 60_000;

export interface KeptCard {
  readonly key: string;
  readonly digest: string;
  readonly due: number;
  readonly view: TaskView | null;
  readonly unconfirmed?: true;
  readonly reads?: ReadonlyArray<string>;
  readonly revived?: number;
}

interface KeptMemo {
  readonly planIssues: Map<string, { readonly revision: number; readonly issues: number }>;
  readonly flows: Map<string, { readonly key: string; readonly flow: Flow }>;
}

const keptMemos = new WeakMap<KeptCards, KeptMemo>();
const memoOf = (cards: KeptCards | undefined) => {
  if (cards === undefined) {
    return undefined;
  }
  let memo = keptMemos.get(cards);
  if (memo === undefined) {
    memo = { planIssues: new Map(), flows: new Map() };
    keptMemos.set(cards, memo);
  }
  return memo;
};

export const keptMemoSizes = (cards: KeptCards) => {
  const memo = keptMemos.get(cards);
  return {
    flows: memo?.flows.size ?? 0,
    planIssues: memo?.planIssues.size ?? 0,
    offers: cards.offers?.size ?? 0,
  };
};

export interface KeptCards {
  readonly revision: (runs: ReadonlyArray<string>) => number;
  // WARNING: must give the same answer across a host restart.
  readonly content?: (runs: ReadonlyArray<string>) => string;
  modules?: ReadonlyMap<string, string>;
  connections?: ReadonlyMap<string, string>;
  steady?: string;
  flagged?: ReadonlyMap<string, string>;
  checking?: string;
  readonly kept: Map<string, KeptCard>;
  offers?: Map<string, { readonly key: string; readonly offers: ReadonlyArray<OfferView> }>;
  members?: Map<string, ReadonlyArray<string>>;
  cardOfRun?: Map<string, string>;
  byName?: Map<string, Set<string>>;
  namesOf?: Map<string, ReadonlyArray<string>>;
  dues?: Array<readonly [number, string]>;
  taking?: Map<string, KeptCard>;
  // WARNING: given, a build routes the names that moved to their cards and reads only those cards' Runs.
  readonly runs?: RunLookup;
}

export interface RunLookup {
  readonly run: (id: string) => RunFacts | undefined;
  readonly children: (id: string) => Iterable<string>;
  readonly requested: (id: string) => Iterable<string>;
  readonly tasked: (task: string) => Iterable<string>;
  readonly live: () => ReadonlyArray<RunFacts>;
}

type RunsById = Pick<ReadonlyMap<string, RunFacts>, "get" | "has">;

export const earliestDue = (cards: KeptCards) => {
  const heap = cards.dues ?? [];
  while (heap.length > 0 && cards.kept.get(heap[0]![1])?.due !== heap[0]![0]) {
    popDue(heap);
  }
  return heap[0]?.[0] ?? Infinity;
};

const PROJECT_MODULES = "/.collie/workflows";

const within = (cwd: string, root: string) => cwd === root || Str.startsWith(`${root}/`)(cwd);

const modulesFor = (modules: ReadonlyMap<string, string>, runs: ReadonlyArray<RunFacts>) =>
  Arr.join(
    Arr.flatMap(
      [...modules].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      ([dir, revision]) =>
        !Str.endsWith(PROJECT_MODULES)(dir) ||
        Arr.some(runs, (run) => within(run.cwd, Str.slice(0, -PROJECT_MODULES.length)(dir)))
          ? [`${dir}@${revision}`]
          : [],
    ),
    "\n",
  );

const unmovedBy = (
  opts: BoardOptions,
  now: {
    readonly markers: ReadonlyMap<string, unknown>;
    readonly checked: ReadonlySet<string>;
    readonly watching: ReadonlySet<string>;
    readonly steady: string;
  },
) => {
  const cards = opts.cards;
  const moved = opts.only === undefined ? opts.moved : undefined;
  if (cards === undefined || moved === undefined) {
    const everything: MovedNow = {
      everything: true,
      names: new Set(),
      roots: [],
      unmoved: () => false,
    };
    return everything;
  }
  const names = new Set(moved.names);
  const flagged = new Map<string, string>();
  for (const run of new Set([...now.markers.keys(), ...now.checked, ...now.watching])) {
    flagged.set(
      run,
      cardKey([now.markers.get(run) ?? null, now.checked.has(run), now.watching.has(run)]),
    );
  }
  for (const run of new Set([...flagged.keys(), ...(cards.flagged?.keys() ?? [])])) {
    if (flagged.get(run) !== cards.flagged?.get(run)) {
      names.add(named.run(run));
    }
  }
  const checking = cardKey([...now.markers.keys()].sort());
  if (checking !== cards.checking) {
    for (const run of now.markers.keys()) {
      names.add(named.run(run));
    }
  }
  cards.checking = checking;
  const roots: Array<string> = [];
  let everything = moved.all || cards.steady !== now.steady;
  for (const name of names) {
    if (Str.startsWith("module:")(name)) {
      const dir = Str.slice("module:".length)(name);
      if (Str.endsWith(PROJECT_MODULES)(dir)) {
        roots.push(Str.slice(0, -PROJECT_MODULES.length)(dir));
      } else {
        everything = true;
      }
    }
  }
  cards.flagged = flagged;
  cards.steady = now.steady;
  const returned: MovedNow = {
    everything,
    names,
    roots,
    unmoved: (card, runs) =>
      !everything &&
      card.unconfirmed !== true &&
      card.reads !== undefined &&
      !Arr.some(card.reads, (name) => names.has(name)) &&
      !Arr.some(
        runs,
        (run) =>
          Arr.some(namesOfRun(run), (name) => names.has(name)) ||
          Arr.some(roots, (root) => within(run.cwd, root)),
      ),
  };
  return returned;
};

interface MovedNow {
  readonly everything: boolean;
  readonly names: ReadonlySet<string>;
  readonly roots: ReadonlyArray<string>;
  readonly unmoved: (card: KeptCard, runs: ReadonlyArray<RunFacts>) => boolean;
}

const namesOfRun = (run: RunFacts) => [
  named.run(run.id),
  named.cwd(run.cwd),
  named.branch(branchKey(run.cwd, run.branch)),
];

const queueDue = (cards: KeptCards, id: string, due: number) => {
  if (!Number.isFinite(due)) {
    return;
  }
  const heap = (cards.dues ??= []);
  heap.push([due, id]);
  for (let at = heap.length - 1; at > 0;) {
    const up = Math.floor((at - 1) / 2);
    if (heap[up]![0] <= due) {
      break;
    }
    [heap[up], heap[at]] = [heap[at]!, heap[up]!];
    at = up;
  }
};

const popDue = (heap: Array<readonly [number, string]>) => {
  const top = heap[0]!;
  const tail = heap.pop()!;
  let here = 0;
  while (here < heap.length) {
    let least = here;
    for (const child of [here * 2 + 1, here * 2 + 2]) {
      if (child < heap.length && heap[child]![0] < (least === here ? tail : heap[least]!)[0]) {
        least = child;
      }
    }
    if (least === here) {
      heap[here] = tail;
      break;
    }
    heap[here] = heap[least]!;
    here = least;
  }
  return top;
};

const takeDue = (cards: KeptCards, now: number) => {
  const heap = cards.dues ?? [];
  const taking = (cards.taking ??= new Map());
  for (const [id, card] of taking) {
    if (cards.kept.get(id) !== card) {
      taking.delete(id);
    }
  }
  while (heap.length > 0 && heap[0]![0] <= now) {
    const [at, id] = popDue(heap);
    const card = cards.kept.get(id);
    if (card?.due === at) {
      taking.set(id, card);
    }
  }
  return taking.keys();
};

const routeCards = (cards: KeptCards | undefined, moved: MovedNow, now: number) => {
  if (
    cards?.runs === undefined ||
    cards.members === undefined ||
    cards.cardOfRun === undefined ||
    cards.byName === undefined ||
    moved.everything
  ) {
    return undefined;
  }
  const touched = new Set(takeDue(cards, now));
  for (const name of moved.names) {
    for (const id of cards.byName.get(name) ?? []) {
      touched.add(id);
    }
    if (Str.startsWith("task:")(name)) {
      touched.add(Str.slice("task:".length)(name));
    }
    if (Str.startsWith("run:")(name)) {
      const id = Str.slice("run:".length)(name);
      touched.add(cards.cardOfRun.get(id) ?? "");
      const run = cards.runs.run(id);
      if (run !== undefined) {
        touched.add(run.task ?? run.id);
        touched.add(cards.cardOfRun.get(run.parent ?? "") ?? "");
      }
    }
  }
  if (moved.roots.length > 0) {
    for (const [name, ids] of cards.byName) {
      const cwd = Str.slice("cwd:".length)(name);
      if (Str.startsWith("cwd:")(name) && Arr.some(moved.roots, (root) => within(cwd, root))) {
        for (const id of ids) {
          touched.add(id);
        }
      }
    }
  }
  touched.delete("");
  return touched;
};

const runsOfCards = (
  cards: KeptCards,
  lookup: RunLookup,
  touched: ReadonlySet<string>,
  names: ReadonlySet<string>,
) => {
  const ids = new Set<string>();
  for (const id of touched) {
    for (const run of [...(cards.members?.get(id) ?? []), ...lookup.tasked(id)]) {
      ids.add(run);
    }
  }
  for (const name of names) {
    if (Str.startsWith("run:")(name)) {
      ids.add(Str.slice("run:".length)(name));
    }
  }
  return Arr.flatMap([...ids], (id) => {
    const run = lookup.run(id);
    return run === undefined ? [] : [run];
  });
};

const withRelations = (runs: ReadonlyArray<RunFacts>, lookup: RunLookup) => {
  const ids = new Set(Arr.map(runs, (run) => run.id));
  const related = [...runs];
  for (const run of runs) {
    for (const id of [...lookup.children(run.id), ...lookup.requested(run.id)]) {
      const found = ids.has(id) ? undefined : lookup.run(id);
      if (found !== undefined) {
        ids.add(id);
        related.push(found);
      }
    }
  }
  return related;
};

const indexCard = (cards: KeptCards, id: string, names: ReadonlyArray<string>) => {
  const byName = (cards.byName ??= new Map());
  const namesOf = (cards.namesOf ??= new Map());
  for (const name of namesOf.get(id) ?? []) {
    const ids = byName.get(name);
    ids?.delete(id);
    if (ids?.size === 0) {
      byName.delete(name);
    }
  }
  if (names.length === 0) {
    namesOf.delete(id);
    return;
  }
  namesOf.set(id, names);
  for (const name of names) {
    const ids = byName.get(name);
    if (ids === undefined) {
      byName.set(name, new Set([id]));
    } else {
      ids.add(id);
    }
  }
};

const cardKey = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);
const digestOf = flow(cardKey, (key) => Bun.hash(key).toString(36));

// WARNING: Herd-wide on purpose: one board per Herd, and a workspace is a filter over it.
export const buildBoard = Effect.fn("Board.build")(
  function* (opts: BoardOptions) {
    const records = yield* RunRecords;
    const listed =
      opts.runs !== undefined || (opts.only === undefined && opts.cards?.runs !== undefined);
    return yield* drawBoard(
      listed ? opts : { ...opts, runs: yield* listRuns(opts.env, { _tag: "live" }) },
      records,
    ).pipe(withSyncedBranches, withHeldBatch);
  },
  (build, opts) => (opts.only === undefined ? timedBuild(build) : build),
);

interface BoardOptions {
  env: PluginEnv;
  alive?: ReadonlyArray<AgentInfo>;
  runs?: ReadonlyArray<RunFacts> | undefined;
  tasks?: ReadonlyArray<TaskRecord>;
  registered?: ReadonlyArray<AgentEntry>;
  proposals?: ReadonlyArray<ProposalLine>;
  now?: number;
  quietMs?: number;
  doneDays?: number;
  mrStates?: ReadonlyMap<string, MrState>;
  forge?: ReadonlyMap<string, ForgeFacts>;
  offers?: (runId: string) => Effect.Effect<ReadonlyArray<OfferView>>;
  only?: string;
  includeHistory?: boolean;
  flows?: Map<string, Flow>;
  head?: (run: RunFacts) => Effect.Effect<string | null>;
  watching?: Effect.Effect<ReadonlySet<string>>;
  cards?: KeptCards;
  // WARNING: absent, every card's sources are read; given, a card none of whose names moved stands until due.
  moved?: Moved;
  dueAt?: (due: number) => void;
  // WARNING: absent where nothing can prove a check live; an empty set is a host collecting none.
  collecting?: ReadonlySet<string>;
}

const drawBoard = Effect.fn("Board.draw")(function* (opts: BoardOptions, whole: RunRecordsApi) {
  const { stateDir } = opts.env;
  const fs = yield* FileSystem.FileSystem;
  const { boundary } = yield* Foreground;
  const wall = yield* Clock.currentTimeMillis;
  const now = opts.now ?? wall;
  const quietMs = opts.quietMs ?? DEFAULT_QUIET_MS;
  const finishedForMs = (opts.doneDays ?? 1) * DAY_MS;
  const machine = opts.env.machine ?? machineName();
  const lookup = opts.only === undefined ? opts.cards?.runs : undefined;
  const listing = () => opts.runs ?? lookup?.live() ?? [];
  const listed =
    lookup === undefined ? new Map(Arr.map(listing(), (run) => [run.id, run])) : undefined;
  const runsById: RunsById = listed ?? {
    get: (id) => lookup!.run(id),
    has: (id) => lookup!.run(id) !== undefined,
  };
  const tasks = new Map(Arr.map(opts.tasks ?? (yield* listLiveTasks), (task) => [task.id, task]));
  const projects = yield* listProjects;
  const proposals = opts.proposals ?? (yield* everyProposal);
  const mergeFacts =
    opts.mrStates === undefined || opts.forge === undefined
      ? yield* readBoardMergeFacts(stateDir)
      : { states: opts.mrStates, forge: opts.forge };
  const mrStates = opts.mrStates ?? mergeFacts.states;
  const localInstallation = yield* hostInstallation(stateDir).pipe(
    Effect.orElseSucceed(() => null),
  );
  const paired = new Set(
    Arr.map(
      yield* peersOf(stateDir).pipe(Effect.orElseSucceed(() => [])),
      (peer) => peer.installation,
    ),
  );
  const trusted = new Set([...paired, ...(localInstallation === null ? [] : [localInstallation])]);
  const storeOpt = yield* Effect.serviceOption(Store);
  const archivedTargets = new Map<string, TargetRun | null>();
  const resolveTarget = Effect.fnUntraced(function* (word: string) {
    const liveTarget = runsById.get(word);
    if (liveTarget !== undefined) {
      return liveTarget;
    }
    if (archivedTargets.has(word)) {
      return archivedTargets.get(word) ?? undefined;
    }
    if (Option.isNone(storeOpt)) {
      return undefined;
    }
    const row = yield* storeOpt.value.run(word).pipe(Effect.orElseSucceed(() => null));
    if (row === null) {
      archivedTargets.set(word, null);
      return undefined;
    }
    const checkout =
      row.checkout === null
        ? null
        : Option.getOrNull(Schema.decodeOption(ArchivedCheckout)(row.checkout));
    const rawInput = Option.getOrElse(Schema.decodeOption(ArchivedInput)(row.input), () => ({}));
    const inputs = Rec.fromEntries(
      Arr.flatMap(Rec.toEntries(rawInput), ([k, v]) => (isText(v) ? [[k, v] as const] : [])),
    );
    const mrFact = yield* whole.fact(word, MERGE_REQUEST).pipe(Effect.orElseSucceed(() => null));
    const mr = mrFact === null ? null : Str.trim(mrFact) || null;
    const found: TargetRun = {
      id: row.run,
      task: row.task,
      cwd: checkout?.cwd ?? row.project,
      project: row.project,
      branch: checkout?.branch ?? null,
      mr,
      settled: { inputs, strategies: {}, sources: {} },
      dir: `${stateDir}/runs/${row.run}`,
      state: "ended",
    };
    archivedTargets.set(word, found);
    return found;
  });
  const forge = opts.forge ?? mergeFacts.forge;
  const watching = opts.watching === undefined ? new Set<string>() : yield* opts.watching;
  const since = yield* seenSince(stateDir);
  const live = new Map(Arr.map(opts.alive ?? [], (agent) => [agent.name, agent]));
  const settled = (id: string) => {
    const run = runsById.get(id);
    return run !== undefined && ended(run);
  };
  const records = Arr.filter(
    yield* runningChecks,
    (record) =>
      opts.collecting === undefined || !settled(record.run) || opts.collecting.has(record.id),
  );
  const markers = yield* markersOf(
    records,
    (run, marker) =>
      opts.collecting === undefined ||
      !settled(run) ||
      marker.pass === "ci" ||
      Arr.some(records, (record) => record.run === run && marksCheck(marker, record)),
  );
  const checked = new Set(Arr.map(records, (record) => record.run));
  const projectDigest = Arr.map(projects, (one) => [
    one.id,
    one.repository ?? null,
    one.archived_at ?? null,
    one.shared_branches ?? [],
  ]);
  const moved = unmovedBy(opts, {
    markers,
    checked,
    watching,
    steady: cardKey([since, [...trusted], quietMs, finishedForMs, projectDigest]),
  });
  const offersOfRun =
    opts.offers ??
    ((runId: string) =>
      offersOf(opts.env, runId).pipe(
        Effect.map((listed) => ("ok" in listed ? [] : listed)),
        Effect.orElseSucceed(() => []),
      ));

  const keptCards = opts.only === undefined ? opts.cards : undefined;
  const touched = routeCards(keptCards, moved, now);
  const standing = (id: string) =>
    touched !== undefined && !touched.has(id) && keptCards!.kept.has(id);
  const all = newestFirst(
    touched === undefined ? listing() : runsOfCards(keptCards!, lookup!, touched, moved.names),
  );
  const present = new Map(Arr.map(all, (run) => [run.id, run.task]));
  const repoRunsOf = new Map<string, Array<RunFacts>>();
  for (const run of all) {
    if (run.repo !== null && run.parent !== null && present.get(run.parent) === run.task) {
      repoRunsOf.set(run.parent, [...(repoRunsOf.get(run.parent) ?? []), run]);
    }
  }
  const groups = new Map<string, Array<RunFacts>>();
  for (const run of all) {
    if (run.parent !== null && repoRunsOf.get(run.parent)?.includes(run)) {
      continue;
    }
    const key = run.task ?? run.id;
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }

  const archive = yield* CardRows.use((rows) => rows.archiveOf([...groups.keys()]));
  const archived = (id: string) =>
    opts.only === undefined && opts.includeHistory !== true && archive.get(id)?.archived != null;

  const grouping = new Map<string, string>();
  const cardOf = {
    get: (run: string) => grouping.get(run) ?? opts.cards?.cardOfRun?.get(run),
  };
  const grouped = Arr.map([...groups], ([id, runs]) => {
    const children = Arr.flatMap(runs, (run) => repoRunsOf.get(run.id) ?? []);
    for (let index = 0; index < children.length; index += 1) {
      children.push(...(repoRunsOf.get(children[index]!.id) ?? []));
    }
    const everyRun = [...runs, ...children];
    for (const run of everyRun) {
      grouping.set(run.id, id);
    }
    return { id, runs, children, everyRun, leader: leaderOf(everyRun) };
  });
  const unarchived = Arr.filter(grouped, ({ id }) => !archived(id));
  const registered =
    opts.registered ??
    (yield* registeredForRuns(
      Arr.flatMap(unarchived, ({ everyRun }) => Arr.map(everyRun, (run) => run.id)),
    ));
  const stands = new Set(
    Arr.flatMap(unarchived, ({ id, everyRun }) => {
      const card = opts.only === undefined ? opts.cards?.kept.get(id) : undefined;
      const members = opts.cards?.members?.get(id);
      return card !== undefined &&
        members !== undefined &&
        members.length === everyRun.length &&
        Arr.every(everyRun, (run, at) => members[at] === run.id) &&
        now < card.due &&
        (archive.get(id)?.revived ?? 0) === card.revived &&
        moved.unmoved(card, everyRun)
        ? [id]
        : [];
    }),
  );
  const deriving = Arr.filter(unarchived, ({ id }) => !stands.has(id));
  const derivingRuns = Arr.flatMap(deriving, ({ everyRun }) => Arr.map(everyRun, (run) => run.id));

  const flowInputs = yield* flowInputsFor(
    opts.env,
    touched === undefined ? all : withRelations(all, lookup!),
    localInstallation,
  );
  const synced = yield* SyncedBranches;
  const leaders = Arr.map(deriving, ({ leader }) => leader);
  const launches = yield* launchesAhead(
    yield* Launches,
    derivingRuns,
    Arr.map(leaders, (run) => run.id),
  );
  const deliveries = yield* deliveriesAhead(
    yield* Deliveries,
    Arr.flatMap(leaders, (run) => (ended(run) ? [run.id] : [])),
  );
  const views = yield* Effect.forEach(
    unarchived,
    ({ id, runs, children, everyRun, leader }) =>
      Effect.gen(function* () {
        if (opts.only !== undefined && !Arr.some(everyRun, (run) => run.id === opts.only)) {
          return null;
        }
        const cards = opts.only === undefined ? opts.cards : undefined;
        if (stands.has(id)) {
          return opts.cards!.kept.get(id)!.view;
        }
        derived(id);
        const missingCheckouts = new Map<string, boolean>();
        for (const run of everyRun) {
          missingCheckouts.set(
            run.id,
            run.worktree !== null &&
              !(yield* fs.exists(run.worktree.path).pipe(Effect.orElseSucceed(() => true))),
          );
        }
        const pending = Arr.flatMap(everyRun, (run) => pendingFor(proposals, run.id, now));
        const escalations = escalationsFor(proposals, id, now);
        const taskRecord = leader.task === null ? null : (tasks.get(leader.task) ?? null);
        const context = taskRecord === null ? 0 : yield* contextMark(taskRecord.id);
        const fallbacks = fallbacksOf(
          Arr.flatten([...(yield* launchesOf(Arr.map(everyRun, (run) => run.id))).values()]),
          new Set(live.keys()),
        );
        const modules = cards?.modules === undefined ? "" : modulesFor(cards.modules, everyRun);
        const carried: Array<CarriedMr> = [];
        for (const run of everyRun) {
          carried.push(...(yield* carriedOf(run)));
        }
        const revived = yield* revivedOf(everyRun);
        const read = Arr.flatMap(everyRun, (run) => [
          run.id,
          ...(run.parent === null ? [] : [run.parent]),
          ...Arr.map(flowInputs.children.get(run.id) ?? [], (child) => child.id),
        ]);
        // WARNING: a card reads the merge request and branch metadata of the Run its superseded line names, which is no Run of its own.
        let handedTo: ReadonlyArray<
          readonly [string, string | null, string | null, string | null, string]
        > = [];
        const handoffs = Effect.fnUntraced(function* () {
          const refs = yield* Effect.forEach(everyRun, (run) =>
            Effect.map(readDispositions(run.dir).pipe(Effect.orElseSucceed(() => [])), (lines) =>
              Arr.flatMap(lines, (line) => refRuns(line.ref, machine)),
            ),
          );
          const targets = Arr.filter(
            yield* Effect.forEach(Arr.flatten(refs), resolveTarget),
            (target) => target !== undefined,
          );
          handedTo = yield* Effect.forEach(
            targets,
            Effect.fnUntraced(function* (target) {
              const id = yield* mrIdOf(target);
              const repo = yield* repoOf(target, id);
              return [target.id, id, target.branch, repo, target.cwd] as const;
            }),
          );
          return handedTo;
        });
        const inputs =
          cards === undefined
            ? []
            : [
                Arr.map(everyRun, (run) => [
                  run.id,
                  markers.get(run.id) ?? null,
                  checked.has(run.id),
                ]),
                Arr.some(everyRun, (run) => markers.has(run.id)) ? markers.size : 0,
                revived,
                tasks.get(runs[0]!.task ?? "") ?? null,
                context,
                agentsOf(everyRun, registered, live, fallbacks),
                pending,
                escalations,
                projectDigest,
                Arr.flatMap(carried, ({ id }) =>
                  id === null ? [] : [[mrStates.get(id) ?? null, forge.get(id) ?? null]],
                ),
                yield* handoffs(),
                since,
                [...trusted],
                quietMs,
                finishedForMs,
                [...missingCheckouts],
                modules,
                Arr.map(everyRun, (run) => cards.connections?.get(run.cwd) ?? ""),
                yield* Effect.forEach(everyRun, (run) => syncedBranch(run)),
              ];
        const key = cards === undefined ? "" : cardKey([cards.revision(read), inputs]);
        const touched = yield* RunRecords.use((records) =>
          records.activity(Arr.map(everyRun, (run) => run.id)),
        );
        let digested: string | undefined;
        // WARNING: facts and last activity, not revisions, which a restart renumbers.
        const digest = () =>
          (digested ??= digestOf([
            cards?.content?.(read) ?? "",
            Arr.map(everyRun, (run) => touched.get(run.id) ?? 0),
            inputs,
          ]));
        const mrsRead: ReadonlyArray<string | null> = [
          ...Arr.map(carried, ({ id }) => id),
          ...Arr.map(handedTo, ([, mr]) => mr),
        ];
        const reads = [
          ...Arr.map([...read, ...Arr.map(handedTo, ([target]) => target)], named.run),
          named.task(runs[0]!.task ?? ""),
          ...Arr.flatMap(mrsRead, (mr) => (mr === null ? [] : [named.mr(mr)])),
          ...Arr.map(handedTo, ([, , branch, , cwd]) => named.branch(branchKey(cwd, branch))),
        ];
        const revivedAt = archive.get(id)?.revived ?? 0;
        const kept = cards?.kept.get(id);
        if (kept?.unconfirmed === true && now < kept.due && kept.digest === digest()) {
          const confirmed: KeptCard = {
            key,
            digest: kept.digest,
            due: kept.due,
            view: kept.view,
            reads,
            revived: revivedAt,
          };
          cards!.kept.set(id, confirmed);
          queueDue(cards!, id, confirmed.due);
          return confirmed.view;
        }
        if (kept !== undefined && kept.key === key && now < kept.due) {
          cards!.kept.set(id, { ...kept, reads, revived: revivedAt });
          return kept.view;
        }
        const memo = memoOf(cards);
        const planIssuesOf = (run: RunFacts) =>
          Effect.gen(function* () {
            if (memo !== undefined && cards !== undefined) {
              const rev = cards.revision([run.id]);
              const hit = memo.planIssues.get(run.id);
              if (hit !== undefined && hit.revision === rev) {
                return hit.issues;
              }
              const found = yield* planIssuesIn(run.dir);
              memo.planIssues.set(run.id, { revision: rev, issues: found });
              return found;
            }
            return yield* planIssuesIn(run.dir);
          });
        const offersFor = Effect.fnUntraced(function* (runId: string) {
          const run = runsById.get(runId);
          if (cards === undefined || run === undefined) {
            return yield* offersOfRun(runId);
          }
          const id =
            Option.getOrUndefined(Arr.findFirst(carried, (one) => one.run.id === runId))?.id ??
            null;
          const forged = id === null ? undefined : forge.get(id);
          // WARNING: the forge reading again what it said is no move, so `read` and `asked` stay out of the key.
          const { read, asked: _, ...said } = forged ?? { read: undefined };
          const key = cardKey([
            cards.content?.([runId]) ?? cards.revision([runId]),
            touched.get(runId) ?? 0,
            yield* planIssuesOf(run),
            yield* RunRecords.use((records) => records.fact(run.id, OPEN_FINDINGS)),
            latest(yield* readDispositions(run.dir).pipe(Effect.orElseSucceed(() => []))),
            modulesFor(cards.modules ?? new Map(), [run]),
            id === null ? null : (mrStates.get(id) ?? null),
            forged === undefined ? null : [said, read !== undefined],
            cards.connections?.get(run.cwd) ?? "",
          ]);
          cards.offers ??= new Map();
          const was = cards.offers.get(runId);
          if (was?.key === key) {
            return was.offers;
          }
          const offers = yield* offersOfRun(runId);
          cards.offers.set(runId, { key, offers });
          return offers;
        });
        const keep = (view: TaskView | null, due: number) => {
          opts.dueAt?.(due);
          if (cards !== undefined) {
            cards.kept.set(id, { key, digest: digest(), due, view, reads, revived: revivedAt });
            queueDue(cards, id, due);
          }
          return view;
        };
        yield* boundary;
        // WARNING: a Run records no end of its own; one that wrote nothing ended no later than it began.
        const endedAt = (run: RunFacts) =>
          run.finished === null
            ? touched.get(run.id) || epochMs(run.created)
            : epochMs(run.finished);
        const last = Math.max(
          archive.get(id)?.revived ?? 0,
          ...Arr.filter(Arr.map(everyRun, endedAt), Number.isFinite),
        );
        const fanned = Option.getOrUndefined(Arr.findFirst(runs, (run) => repoRunsOf.has(run.id)));
        const fan = fanned === undefined ? null : yield* fanOf(fanned, repoRunsOf.get(fanned.id)!);
        const entries = mrsOf(
          Arr.flatMap(carried, ({ run, id, mr }) =>
            id === null || mr === null ? [] : [{ run, id, mr }],
          ),
          fan?.waves ?? [],
        );
        const several = entries.length > 1;
        const lead: Carried | undefined =
          entries[0] ??
          Option.getOrUndefined(
            Option.map(
              Arr.findFirst(carried, (one) => one.mr !== null),
              ({ run, mr }) => ({ id: null, mr: mr!, owner: run }),
            ),
          );
        const repoRun =
          !several && lead !== undefined && children.includes(lead.owner) ? lead.owner : undefined;
        // WARNING: read whatever the state: a merge GitLab reported lands the work even while the Run is still going.
        const disposition = yield* dispositionOf(repoRun === undefined ? runs : [...runs, repoRun]);
        const checking = Arr.filter(everyRun, (run) => checked.has(run.id));
        let issues = 0;
        for (const run of runs) {
          issues = Math.max(issues, yield* planIssuesOf(run));
        }
        let owed: string | null = null;
        for (const run of everyRun) {
          owed ??= yield* branchOwed(run);
        }
        const ledgers = new Map(
          yield* Effect.forEach(everyRun, (run) =>
            Effect.map(
              ledgerOf(run, id, cardOf, machine, trusted, localInstallation, resolveTarget),
              (lines) => [run.id, lines] as const,
            ),
          ),
        );
        const recorded = Arr.flatten([...ledgers.values()]);
        const revivedFor = (itemRuns: ReadonlyArray<RunFacts>) => {
          const out = new Set(revived);
          for (const run of itemRuns) {
            const abandoned = Arr.filter(
              ledgers.get(run.id) ?? [],
              (one) => one.line.kind === "abandoned",
            ).at(-1);
            if (abandoned === undefined) {
              continue;
            }
            const abandonedAt = epochMs(abandoned.line.at);
            if (
              Arr.some(
                itemRuns,
                (other) => other.id !== run.id && epochMs(other.created) > abandonedAt,
              )
            ) {
              out.add(run.id);
            }
          }
          return [...out];
        };
        const forgeReads = (state: MrState | null) =>
          state === null || state === "open" || state === "closed" ? state : ("merged" as const);
        const fates = Arr.map(entries, (entry) => {
          const state = mrStates.get(entry.id) ?? null;
          const read = forge.get(entry.id)?.read;
          const settlement = settlementOf(
            {
              id: entry.id,
              runs: Arr.map(entry.runs, (run) => run.id),
              forge: forgeReads(state),
              read: read === undefined ? null : epochMs(read),
              revived: revivedFor(entry.runs),
            },
            recorded,
            leader.id,
          );
          return {
            ...entry,
            state:
              settlement.by === "merged" && (state === null || !LANDED_STATES.has(state))
                ? ("merged" as const)
                : state,
            settlement,
            disposed: dispositionFor(entry, ledgers),
            merged: settlement.by === "merged",
          };
        });
        const effectiveStates = new Map(mrStates);
        for (const one of fates) {
          if (one.state !== null) {
            effectiveStates.set(one.id, one.state);
          }
        }
        const carriedWithRepo = yield* Effect.forEach(
          carried,
          Effect.fnUntraced(function* (one) {
            return { ...one, repo: yield* repoOf(one.run, one.id) };
          }),
        );
        const withMr = Arr.filter(carriedWithRepo, (one) => one.mr !== null);
        const hasMr = (entry: (typeof carriedWithRepo)[number]) =>
          entry.run.branch !== null &&
          Arr.some(
            withMr,
            (other) =>
              other.run.branch === entry.run.branch &&
              sameRepo(entry.run, entry.repo, other.run, other.repo),
          );
        const branchGroups: Array<{
          readonly members: Array<(typeof carriedWithRepo)[number]>;
          readonly runs: Array<string>;
        }> = [];
        for (const one of carriedWithRepo) {
          if (
            ((yield* branchOwed(one.run)) === null || hasMr(one)) &&
            (one.mr === null || one.id !== null)
          ) {
            continue;
          }
          const group = Arr.findFirst(
            branchGroups,
            (existing) =>
              existing.members[0]!.run.branch === one.run.branch &&
              Arr.some(existing.members, (member) =>
                sameRepo(member.run, member.repo, one.run, one.repo),
              ),
          );
          if (Option.isSome(group)) {
            group.value.members.push(one);
            if (!group.value.runs.includes(one.run.id)) {
              group.value.runs.push(one.run.id);
            }
          } else {
            branchGroups.push({ members: [one], runs: [one.run.id] });
          }
        }
        const unnamed = Arr.map(branchGroups, ({ members, runs }) =>
          settlementOf(
            {
              id: null,
              runs,
              forge: null,
              read: null,
              revived: revivedFor(Arr.map(members, (member) => member.run)),
            },
            recorded,
            leader.id,
          ),
        );
        const settlements = [...Arr.map(fates, (one) => one.settlement), ...unnamed];
        const selections: Array<BoardOffer> = [];
        for (const candidate of everyRun) {
          const open = yield* RunRecords.use((records) =>
            records.fact(candidate.id, OPEN_FINDINGS),
          );
          if (Number(open) === 0) {
            continue;
          }
          for (const offer of yield* offersFor(candidate.id)) {
            if (offer.selects === "many" && (offer.unavailable === null || offer.unread)) {
              selections.push({
                ...boardOffer(offer),
                run: candidate.id,
                ...(offer.unavailable !== null && { unavailable: offer.unavailable }),
              });
            }
          }
        }
        const choosing = selections.length > 0;
        const owing =
          Arr.some(settlements, (one) => one.by === null) ||
          !Arr.every(everyRun, (run) => over(run, everyRun));
        const mergedSettlements = Arr.filter(settlements, (one) => one.by === "merged");
        const toldFrom = mergedSettlements.length > 0 ? mergedSettlements : settlements;
        const told =
          settlements.length === 0
            ? disposition
            : (Arr.filter(
                Arr.map(toldFrom, (one) => one.line),
                (line) => line !== null,
              )
                .sort((a, b) => epochMs(a.at) - epochMs(b.at))
                .at(-1) ?? null);
        const unseenReport = (run: RunFacts) =>
          told === null &&
          run.state === "succeeded" &&
          (run.summary ?? "") !== "" &&
          since !== null &&
          endedAt(run) > since
            ? Effect.map(
                readSeen(run.dir).pipe(Effect.orElseSucceed(() => [])),
                (lines) => lines.length === 0,
              )
            : Effect.succeed(false);
        const agents = agentsOf(everyRun, registered, live, fallbacks);
        const waits = new Map(
          yield* Effect.forEach(everyRun, (run) =>
            Effect.map(runWaits(run, proposals, agents, now), (read) => [run.id, read] as const),
          ),
        );
        const waitsOf = (run: RunFacts) => waits.get(run.id)!;
        const proposed =
          escalations[0] ?? Arr.flatMap(everyRun, (run) => waitsOf(run).proposals)[0];
        const questions = Arr.flatMap(everyRun, (run) => waitsOf(run).questions);
        const decision: Decision | null = proposed ? asProposal(proposed) : (questions[0] ?? null);

        const status = leader.state;
        // WARNING: a fan-out waiting on its Repo runs writes nothing itself; their work is its work.
        const working = [leader, ...children];
        const ownsAgent = (agent: { readonly run: string }) =>
          Arr.some(working, (run) => run.id === agent.run);
        const at = Math.max(...Arr.map(working, (run) => touched.get(run.id) ?? 0));
        const checkOf = markers.has(leader.id) ? leader : (checking[0] ?? leader);
        const check = yield* checkFace(checkOf, listing(), markers, now);
        const heldMessages =
          check === null
            ? 0
            : Arr.filter(
                yield* readQueue(launchDir(stateDir, checkOf.id)).pipe(
                  Effect.orElseSucceed(() => []),
                ),
                (one) => one.result === null,
              ).length;
        const memory =
          Arr.filter(
            Arr.map(everyRun, (run) => waitsOf(run).memory),
            (wait) => wait !== null,
          ).sort((a, b) => a.since - b.since)[0] ?? null;
        const awaiting =
          Option.getOrUndefined(
            Arr.findFirst(
              Arr.map(working, (run) => waitsOf(run).awaiting),
              (one) => one !== null,
            ),
          ) ?? null;
        const busy =
          check !== null ||
          memory !== null ||
          awaiting !== null ||
          Arr.some(agents, (agent) => ownsAgent(agent) && agent.status === "working");
        const going = !ended(leader);
        const silentFor = going && !busy && at > 0 ? now - at : 0;
        const timeOf = (time: { readonly ago: number } | { readonly since: number }) => {
          const slot: Said = [{ ...time, text: "" }];
          return slot;
        };
        const checkSaidOf = (running: NonNullable<typeof check>) =>
          running.elapsedMs === null
            ? running.sentence
            : checkSaid(running, timeOf({ since: now - running.elapsedMs }));
        const silent =
          silentFor > quietMs && spanned(silentFor) !== "" ? timeOf({ since: at }) : null;
        const operation = (yield* lastOrdered(leader.id))?.stem ?? null;
        const doing = operation === null ? null : stepOfOperation(operation);
        const blocked = Option.getOrUndefined(
          Arr.findFirst(
            Arr.map(everyRun, (run) => waitsOf(run).blocked),
            (one) => one !== null,
          ),
        );
        const stalled =
          (blocked ? `${blocked.name}'s pane` : null) ??
          (waitsOf(leader).parked !== null ? "its pane" : null);
        const abandoned =
          decision === null && going && leader.undriven && !Arr.some(agents, ownsAgent);
        const reopened = ended(leader) ? yield* reopenedOf(stateDir, leader, live) : null;
        const toldNow = reopened ?? (going ? yield* supersedingOf(stateDir, leader, live) : null);
        const state = abandoned
          ? "abandoned"
          : decision === null && toldNow?.status === "working"
            ? "active"
            : decision === null && toldNow?.status === "blocked"
              ? "blocked"
              : stateOf(status, silent !== null, decision, stalled !== null, checking.length > 0);

        const held = Option.getOrUndefined(Arr.findFirst(runs, (run) => waitsOf(run).held));
        const settledNow =
          state === "done" || state === "failed" || state === "stopped" || state === "abandoned";
        const failure =
          state === "failed" ? lastFailure(yield* readLatestProofs(leader.evidence)) : null;
        const open = openReports(yield* readDrift(leader.dir).pipe(Effect.orElseSucceed(() => [])));
        const task = taskRecord;
        const membership = task === null ? null : membershipOf(task);
        const { name, project } = namesOf(task?.label ?? "", leader);
        const started = Arr.filter(
          Arr.map(runs, (run) => epochMs(run.created)),
          Number.isFinite,
        );
        const first = started.length === 0 ? 0 : Math.min(...started);

        const mr = lead?.mr ?? null;
        const merging = repoRun ?? leader;
        const mrIdent = lead?.id ?? null;
        const mrState = mrIdent === null ? null : (effectiveStates.get(mrIdent) ?? null);
        const branch =
          Option.getOrUndefined(
            Arr.findFirst(
              Arr.map(runs, (run) => run.branch),
              (b) => b !== null,
            ),
          ) ?? null;
        const { planReady, landed: settledWork } = standingOf({
          settled: settledNow,
          succeeded: status === "succeeded",
          branch: owed,
          mr,
          owing,
          planIssues: issues,
          disposed: disposition !== null,
          asking: decision !== null,
        });
        const landed = settledWork && !choosing;
        const approvals = Arr.filter(
          Arr.map(everyRun, (run) => waitsOf(run).awaiting?.approval),
          (one) => one !== undefined,
        );
        const approval = Option.getOrUndefined(
          Arr.findFirst(approvals, (one) => one.mine === true).pipe(
            Option.orElse(() => Arr.head(approvals)),
          ),
        );
        if (
          opts.only === undefined &&
          !opts.includeHistory &&
          checking.length === 0 &&
          Arr.every(everyRun, (run) => over(run, everyRun)) &&
          last < now - finishedForMs &&
          pending.length === 0 &&
          escalations.length === 0 &&
          decision === null &&
          approval?.mine !== true &&
          settledNow &&
          !choosing &&
          ((yield* nothingToFile(everyRun, planIssuesOf)) || landed) &&
          !(yield* unseenReport(leader))
        ) {
          return keep(null, Infinity);
        }
        const movement = landed
          ? null
          : ((yield* syncedBranch(leader, true))?.movement?.said ?? null);
        const judged = Effect.fnUntraced(function* (
          id: string | null,
          mr: string | null,
          merging: RunFacts,
          running: RunningCheck | null,
          awaiting: boolean,
        ) {
          const forged = id === null ? null : (forge.get(id) ?? null);
          const verified = awaiting
            ? {
                records: yield* readVerifications(merging.evidence).pipe(
                  Effect.provideService(RunRecords, whole),
                  Effect.orElseSucceed(() => []),
                ),
                head: forged?.head ?? (yield* opts.head?.(merging) ?? headOf(merging)),
                approved: yield* Effect.forEach(
                  approvedFor(
                    yield* approvedIn(merging.evidence),
                    yield* readIntent(merging.dir).pipe(Effect.orElseSucceed(() => null)),
                  ),
                  (spec) =>
                    commandOf(
                      {
                        id: merging.id,
                        cwd: merging.cwd,
                        worktree: merging.worktree?.path ?? null,
                      },
                      spec,
                    ),
                ),
              }
            : null;
          const checks =
            verified === null
              ? null
              : withForge(checksAt(verified.records, verified.head, verified.approved), forged);
          const mrState = id === null ? null : (effectiveStates.get(id) ?? null);
          const readiness = readyToRelease({
            now,
            read: forged?.read === undefined ? null : epochMs(forged.read),
            head: verified?.head ?? null,
            readHead: forged?.head ?? null,
            unreadable:
              forged?.read !== undefined &&
              epochMs(forged.asked ?? forged.read) > epochMs(forged.read),
            succeeded:
              merging.state === "succeeded" ||
              (decision?.kind === "question" &&
                decision.run === merging.id &&
                decision.shipping !== undefined),
            mr,
            mrState,
            draft: forged?.draft ?? false,
            checks: running !== null && checks?.state !== "failed" ? { state: "running" } : checks,
            ci: forged?.checks ?? null,
            blocking:
              mr === null
                ? 0
                : Number(
                    yield* RunRecords.use((records) => records.fact(merging.id, BLOCKING_FINDINGS)),
                  ),
            mergeable: forged?.mergeable ?? null,
          });
          return {
            forged,
            head: verified?.head ?? forged?.head ?? null,
            checks,
            forge:
              verified === null || forged === null
                ? null
                : { checks: forged.checks, head: forged.head },
            readiness,
          };
        });
        const alone = yield* judged(
          mrIdent,
          mr,
          merging,
          check,
          (settledNow || (decision?.kind === "question" && decision.shipping !== undefined)) &&
            mr !== null &&
            !landed &&
            (mrState === null || mrState === "open"),
        );
        const each = several
          ? yield* Effect.forEach(fates, (one) =>
              Effect.gen(function* () {
                return {
                  ...one,
                  ...(yield* judged(
                    one.id,
                    one.mr,
                    one.owner,
                    yield* checkFace(one.owner, listing(), markers, now),
                    one.settlement.by === null && (one.state === null || one.state === "open"),
                  )),
                };
              }),
            )
          : Arr.map(fates, (one) => ({ ...one, ...alone }));
        const forged = alone.forged;
        const checks = several ? each[0]!.checks : alone.checks;
        const forgeSaid = several ? each[0]!.forge : alone.forge;
        const readiness: ReadyToRelease = several
          ? Option.match(
              Arr.findFirst(each, (one) => one.readiness.ready),
              { onNone: () => each[0]!.readiness, onSome: (one) => one.readiness },
            )
          : alone.readiness;
        const ids = Arr.map(entries, (one) => one.id);
        const mrs = Arr.map(each, (one) => {
          const words = wordsOf(one.id, one.mr);
          return {
            id: one.id,
            mr: one.mr,
            label: words.label,
            short: words.short,
            url: words.url,
            run: one.owner.id,
            state: one.state,
            checks: one.checks,
            head: one.head,
            ready: one.readiness.ready,
            disposition: one.disposed === null ? null : dispositionLine(one.disposed),
            settled: one.settlement.by,
            waitsOn: waitsOnOf(one.id, ids, forge),
          };
        });
        const shortOf = new Map(Arr.map(mrs, (one) => [one.id, one.short]));
        const finishedAt = settledNow ? endedAt(leader) : 0;
        const unseen = landed && state === "done" && (yield* unseenReport(leader));
        const go =
          decision?.kind === "question" && questions.length === 1 ? decision.shipping : undefined;
        let shipping: ShippingAction | null = null;
        let shippingMr: string | null = null;
        let shippingFailure: string | null = null;
        if (go !== undefined) {
          const owner = Option.getOrThrow(
            Arr.findFirst(
              everyRun,
              (run) => decision?.kind === "question" && run.id === decision.run,
            ),
          );
          const proof = go.action === "deploy" ? yield* readStageProof(owner.dir) : null;
          const matches =
            proof !== null && ("tag" in go ? proof.tag === go.tag : proof.head === go.head);
          const gate = Option.getOrElse(
            Arr.findFirst(each, (one) => Arr.some(one.runs, (run) => run.id === owner.id)),
            () => alone,
          );
          const current = gate.forged;
          const fresh =
            current?.read !== undefined &&
            epochMs(current.read) <= now &&
            now - epochMs(current.read) <= 2 * MERGE_POLL_MS &&
            epochMs(current.asked ?? current.read) <= epochMs(current.read);
          if ("head" in go && (!fresh || current?.head !== go.head)) {
            shippingFailure = `This Go no longer holds for ${short(go.head)}: the head moved or the forge answer is stale.`;
          } else if (go.action === "deploy" && (!matches || !proof?.proved)) {
            shippingFailure = `Stage proof does not hold: ${proof?.why ?? "no stage proof for this head or tag"}.`;
          } else if (go.action !== "deploy" && !gate.readiness.ready) {
            shippingFailure = gate.readiness.missing[0]?.said ?? "the shipping gates do not hold";
          } else if (held !== undefined || check !== null || stalled !== null) {
            shippingFailure = "The Run is held, checking or waiting in an agent's pane.";
          } else {
            shipping = go.action;
            shippingMr = mrOf(owner);
          }
        } else if (decision === null && state === "done" && !landed && readiness.ready) {
          shipping = "merge";
          shippingMr =
            Arr.findFirst(each, (one) => one.readiness.ready).pipe(Option.getOrUndefined)?.mr ?? mr;
        }
        const shippingOwner =
          Option.getOrUndefined(Arr.findFirst(each, (one) => one.mr === shippingMr))?.owner ??
          leader;
        const ownedOffers = yield* Effect.forEach(mrs, (one) =>
          Effect.map(offersFor(one.run), (offers) => ({
            run: one.run,
            named: one.short,
            ready: one.ready ? one.url : null,
            head: one.head,
            offers: one.ready
              ? offers
              : Arr.filter(
                  offers,
                  (offer) => offer.ships === undefined || offer.unavailable !== null,
                ),
          })),
        );
        const releaseCandidates =
          several && shipping === "merge" && go === undefined
            ? Arr.flatMap(ownedOffers, (one) => {
                const release = Option.getOrUndefined(
                  Arr.findFirst(one.offers, (o) => o.releaseSet === true && o.unavailable === null),
                );
                return one.ready !== null && one.head !== null && release !== undefined
                  ? [
                      {
                        workflow: release.workflow,
                        member: { run: one.run, mr: one.ready, head: one.head, offer: release.id },
                      },
                    ]
                  : [];
              })
            : [];
        const releaseSet =
          releaseCandidates.length > 1 &&
          Arr.every(releaseCandidates, (one) => one.workflow === releaseCandidates[0]!.workflow)
            ? {
                workflow: releaseCandidates[0]!.workflow,
                members: Arr.map(releaseCandidates, (one) => one.member),
              }
            : undefined;
        const offers = Arr.flatMap(ownedOffers, (one) =>
          Arr.map(one.offers, (offer) => {
            const listed = {
              id: offer.id,
              title: several ? `${offer.title} ${one.named}` : offer.title,
              run: one.run,
              ...(offer.selects && { selects: offer.selects }),
              ...(offer.takesOver && { takesOver: offer.takesOver }),
            };
            const returned: BoardOffer =
              offer.unavailable === null ? listed : { ...listed, unavailable: offer.unavailable };
            return returned;
          }),
        );
        for (const selected of selections) {
          if (!Arr.some(offers, (o) => o.id === selected.id && o.run === selected.run)) {
            offers.push(selected);
          }
        }
        offers.sort(
          (one, other) =>
            Number(one.unavailable !== undefined) - Number(other.unavailable !== undefined),
        );
        const offered = planReady
          ? offerOf(yield* offersFor(leader.id))
          : shippingMr !== null && go === undefined
            ? shippingOffer(
                Option.getOrUndefined(
                  Arr.findFirst(ownedOffers, (one) => one.run === shippingOwner.id),
                )?.offers ?? [],
              )
            : null;
        const offer =
          offered === null || planReady ? offered : { ...offered, run: shippingOwner.id };
        const holders = new Map<string, string | null>();
        for (const run of everyRun) {
          if (waitsOf(run).held) {
            holders.set(run.id, (yield* holderOf(run))?.by ?? null);
          }
        }
        const checksOf = new Map<string, RunningCheck | null>();
        for (const run of runs) {
          checksOf.set(
            run.id,
            run === checkOf ? check : yield* checkFace(run, listing(), markers, now),
          );
        }
        const waitOf = (run: RunFacts) => {
          const runWaits = waits.get(run.id);
          if (runWaits === undefined) {
            return null;
          }
          const running = checksOf.get(run.id) ?? null;
          return laneWaitOf({
            proposals: runWaits.proposals.length,
            blocked: runWaits.blocked !== null,
            parked: runWaits.parked,
            heldBy: runWaits.held ? (holders.get(run.id) ?? "someone") : null,
            memory: runWaits.memory,
            usage: runWaits.usage,
            check: running,
            awaiting: runWaits.awaiting !== null,
            machine,
            now: wall,
            sleeping:
              (run.engine?.wakes ?? null) !== null ||
              Arr.some(flowInputs.children.get(run.id) ?? [], (one) => !ended(one)),
          });
        };
        const releases = several
          ? Arr.map(each, (one, at) => ({
              id: one.id,
              short: mrs[at]!.short,
              mrState: one.state,
              ci: one.forged?.checks ?? null,
              url: mrs[at]!.url,
            }))
          : undefined;
        const readinessText =
          mr !== null && (mrState === null || mrState === "open")
            ? readiness.ready
              ? "Ready to release"
              : (readiness.missing[0]?.said ?? null)
            : null;
        const flowRunKey = (run: RunFacts) => [
          run.id,
          run.workflow,
          runTitle(run),
          run.state,
          run.branch,
          run.created,
          run.finished,
          run.parked,
          run.undriven,
          run.note,
          run.repo,
          run.change,
          run.requestedBy ?? null,
          run.engine?.execution ?? null,
          run.engine?.questions ?? null,
          run.engine?.wakes ?? null,
          mrOf(run),
        ];
        const flowKey =
          memo === undefined || cards === undefined
            ? ""
            : yield* Effect.gen(function* () {
                const offerOwner =
                  offer?.run === undefined
                    ? undefined
                    : Option.getOrUndefined(Arr.findFirst(all, (run) => run.id === offer.run));
                const flowRuns =
                  offerOwner === undefined || Arr.some(everyRun, (run) => run.id === offerOwner.id)
                    ? everyRun
                    : [...everyRun, offerOwner];
                const relatedById = new Map<string, RunFacts>();
                for (const run of flowRuns) {
                  for (const child of flowInputs.children.get(run.id) ?? []) {
                    relatedById.set(child.id, child);
                  }
                  for (const req of flowInputs.requested.get(run.id) ?? []) {
                    relatedById.set(req.id, req);
                  }
                }
                const relatedRuns = [...relatedById.values()];
                const relatedMrStates = yield* Effect.forEach(relatedRuns, (rel) =>
                  Effect.provideService(mrIdOf(rel), SyncedBranches, synced).pipe(
                    Effect.map((mrId) =>
                      mrId === null ? null : (effectiveStates.get(mrId) ?? null),
                    ),
                  ),
                );
                const workflows = [
                  ...new Set(Arr.map([...flowRuns, ...relatedRuns], (run) => run.workflow)),
                ].sort();
                return cardKey([
                  key,
                  flowInputs.installation,
                  cards.revision([
                    ...Arr.flatMap(flowRuns, (run) => [
                      run.id,
                      ...(run.parent === null ? [] : [run.parent]),
                    ]),
                    ...Arr.map(relatedRuns, (rel) => rel.id),
                    ...(offer?.run === undefined ? [] : [offer.run]),
                  ]),
                  Arr.map(flowRuns, flowRunKey),
                  Arr.map(relatedRuns, (rel, at) => [flowRunKey(rel), relatedMrStates[at] ?? null]),
                  Arr.map(workflows, (wf) => [
                    wf,
                    [...(flowInputs.usual.get(wf) ?? [])].sort(([a], [b]) =>
                      a < b ? -1 : a > b ? 1 : 0,
                    ),
                  ]),
                  leader.id,
                  settledNow,
                  opts.flows === undefined,
                  fan?.waves ?? [],
                  Arr.map(flowRuns, waitOf),
                  offer,
                  mr,
                  merging.id,
                  mrState,
                  forged?.checks ?? null,
                  releases ?? null,
                  readinessText,
                  Arr.flatMap(carried, ({ id }) =>
                    id === null ? [] : [effectiveStates.get(id) ?? null],
                  ),
                ]);
              });
        const cachedFlow = memo?.flows.get(id);
        const flow =
          cachedFlow !== undefined && cachedFlow.key === flowKey
            ? settledNow
              ? cachedFlow.flow
              : timedFlow(cachedFlow.flow, now)
            : yield* taskFlowFor(
                opts.env,
                {
                  rows: runs,
                  all,
                  repoRunsOf,
                  waves: fan?.waves ?? [],
                  leader,
                  settled: settledNow,
                  leaderOnly: opts.flows === undefined,
                  waitOf,
                  offer,
                  mr,
                  merging: merging.id,
                  mrState,
                  mrStates: effectiveStates,
                  ci: forged?.checks ?? null,
                  releases,
                  readiness: readinessText,
                  mrOf,
                  mrIdOf: (run) => Effect.provideService(mrIdOf(run), SyncedBranches, synced),
                },
                flowInputs,
              ).pipe(
                Effect.tap((built) =>
                  Effect.sync(() => {
                    if (memo !== undefined) {
                      memo.flows.set(id, { key: flowKey, flow: built });
                    }
                  }),
                ),
              );
        const sentenceState =
          state === "stopped" &&
          disposition?.kind === "merged" &&
          (yield* lastStopBy(leader)) === "host"
            ? ("done" as const)
            : state;
        const resumed = going ? yield* resumedWith(leader) : null;
        const spoken = landed ? told : null;
        const dated = Arr.flatMap(fates, (one) => {
          const facts = forge.get(one.id);
          const ref = readMrRef(one.mr);
          if (
            one.settlement.by !== null ||
            facts === undefined ||
            ref === null ||
            (facts.read === undefined && facts.asked === undefined)
          ) {
            return [];
          }
          const read = facts.read === undefined ? null : epochMs(facts.read);
          return [
            {
              forge: forgeOfRef(ref) === "github" ? "GitHub" : "GitLab",
              read,
              failed: read === null || (facts.asked !== undefined && epochMs(facts.asked) > read),
            },
          ];
        }).sort((a, b) => Number(b.failed) - Number(a.failed) || (a.read ?? 0) - (b.read ?? 0))[0];
        const answered =
          dated === undefined ||
          (!dated.failed && dated.read !== null && now - dated.read <= 2 * MERGE_POLL_MS)
            ? null
            : {
                forge: dated.forge,
                ago: dated.read === null ? null : timeOf({ ago: dated.read }),
                failed: dated.failed,
              };
        const missingCheckout =
          !landed &&
          (missingCheckouts.get(leader.id) === true ||
            Arr.some(
              each,
              (one) => one.settlement.by === null && missingCheckouts.get(one.owner.id) === true,
            ));
        const saidNow =
          go !== undefined
            ? (shippingFailure ??
              `${shipping === "merge" ? "Merge" : shipping === "stage" ? "Stage" : "Deploy"} ${"tag" in go ? go.tag : short(go.head)}: ready for your go.`)
            : sentenceFor({
                answered,
                mr,
                mrs: several
                  ? Arr.map(each, (one, at) => ({
                      short: mrs[at]!.short,
                      state: one.state,
                      merged: one.merged,
                      disposed: one.merged ? null : one.settlement.by,
                      ready: one.readiness.ready,
                      waitsOn: Arr.map(mrs[at]!.waitsOn, (id) => shortOf.get(id) ?? id),
                    }))
                  : undefined,
                mrState,
                state: sentenceState,
                checks,
                forge: forgeSaid,
                readiness,
                summary: leader.summary,
                agent:
                  Option.getOrUndefined(
                    Arr.findFirst(
                      agents,
                      (one) => one.run === leader.id && one.status !== ENDED_AGENT,
                    ),
                  )?.name ?? null,
                planReady,
                abandoned: abandoned && at > 0 ? timeOf({ ago: at }) : null,
                decision,
                step: doing?.step ?? null,
                verb: doing?.verb ?? null,
                checking:
                  check === null
                    ? null
                    : heldMessages === 0
                      ? checkSaidOf(check)
                      : said`${checkSaidOf(check)} ${heldMessages === 1 ? "A message is" : `${heldMessages} messages are`} held behind it.`,
                memory: memory === null ? null : waitLine(memory),
                awaiting: awaiting === null ? null : awaitingLine(awaiting),
                reopened: state === "active" ? toldNow : null,
                silent,
                wave: fan !== null && fanned === leader ? fan.wave : null,
                failure,
                note: leader.note,
                resumed,
                stalled,
                disposition:
                  spoken === null
                    ? null
                    : {
                        kind: spoken.kind,
                        ref: spoken.ref === "" ? "" : mrLabel(spoken.ref),
                        ago: Number.isNaN(epochMs(spoken.at))
                          ? spoken.at
                          : timeOf({ ago: epochMs(spoken.at) }),
                        by: spoken.by,
                      },
              });
        const marked = said`${saidNow}${
          missingCheckout
            ? " This work has no checkout; a follow-up recreates it from the pushed branch."
            : ""
        }`;
        const timed = Arr.some(
          marked,
          (part) => part.ago !== undefined || part.since !== undefined,
        );
        const parts = Arr.map(marked, (part) =>
          part.ago === undefined && part.since === undefined
            ? part
            : { ...part, text: saidAt([part], now) },
        );
        const bare: TaskView = {
          narratives: Arr.flatMap([...runs].reverse(), (run) => run.narratives ?? []),
          id,
          name,
          project,
          state,
          steps: glyphsOf(runs),
          sentence: saidAt(parts, now),
          age: agoShort(first, now),
          drift:
            movement ??
            (open.length === 0
              ? null
              : `${open[0]!.constraint}${open.length > 1 ? ` (and ${open.length - 1} more)` : ""}`),
          held: held === undefined ? null : heldLine(null),
          park: leader.park ?? null,
          recovery: leader.recovery ?? [],
          heldBy: held === undefined ? null : yield* holderOf(held),
          decision,
          questions,
          agents,
          children: fan?.children ?? [],
          mr,
          branch,
          disposition: disposition === null ? null : dispositionLine(disposition),
          landed,
          unseen,
          ended: finishedAt > 0 ? finishedAt : null,
          mrState,
          checks,
          ready: readiness.ready,
          shipping,
          shippingMr,
          ...(releaseSet !== undefined && { releaseSet }),
          readiness,
          check,
          reopened,
          planReady,
          offer,
          run: leader.id,
          runs: Arr.map(runs, (run) => run.id),
          at: at === 0 ? first : at,
          flow: stripOf(flow, leader.id, planReady ? null : offer),
          projectId: membership === null ? null : membership.project,
          membershipSeq: membership?.seq ?? 0,
        };
        const latestMerged = Option.getOrUndefined(
          Arr.findLast(fates, (one) => one.state !== null && LANDED_STATES.has(one.state)),
        );
        const reverted =
          latestMerged !== undefined && openedRevert(latestMerged.owner)
            ? { mr: latestMerged.mr }
            : undefined;
        const managerLanded = Option.getOrUndefined(
          Arr.findLast(
            everyRun,
            (run) =>
              run.landing?.state === "landed" &&
              run.landing.sha !== undefined &&
              run.landing.manager !== undefined,
          ),
        );
        const merge =
          managerLanded?.landing?.manager !== undefined && managerLanded.landing.sha !== undefined
            ? {
                by: "manager" as const,
                entry: managerLanded.landing.manager.entry,
                at: managerLanded.landing.manager.at,
                sha: managerLanded.landing.sha,
              }
            : undefined;
        const target = targetOf(
          projects,
          runs,
          lead,
          forge,
          membership?.project?.id ?? null,
          reverted,
          merge,
        );
        const approving: TaskView = approval === undefined ? bare : { ...bare, approval };
        const targeted: TaskView = target === undefined ? approving : { ...approving, target };
        const withSaid: TaskView = timed ? { ...targeted, said: parts } : targeted;
        const withStart: TaskView = first > 0 ? { ...withSaid, started: first } : withSaid;
        const followed: TaskView =
          task !== null && isFollowing(task) ? { ...withStart, following: true } : withStart;
        const withContext: TaskView = context > 0 ? { ...followed, contextSeq: context } : followed;
        const linked = task === null ? withContext : linearOf(withContext, task);
        const view = phased(
          mrs.length ? { ...linked, mrs, offers } : choosing ? { ...linked, offers } : linked,
          leader.outcome,
        );
        opts.flows?.set(
          id,
          flowActions(
            flow,
            view,
            new Map(
              Arr.map(runs, (run) => [
                run.id,
                {
                  canResume:
                    run.engine?.execution !== "failed" &&
                    run.engine?.execution !== "completed" &&
                    (run.state === "stopped" || run.parked !== null || run.undriven),
                  held: waitsOf(run).held,
                  proposal:
                    waitsOf(run).proposals[0] === undefined
                      ? null
                      : asProposal(waitsOf(run).proposals[0]!),
                },
              ]),
            ),
          ),
        );
        const shown = task?.herd ? { ...view, herd: task.herd } : view;
        const quiet =
          settledNow &&
          check === null &&
          decision === null &&
          approval?.mine !== true &&
          !busy &&
          pending.length === 0 &&
          escalations.length === 0;
        // WARNING: only what changes the card at a known time; an age is its client's to render.
        const changes = [
          ...Arr.map(each, (one) =>
            one.forged?.read === undefined ? 0 : epochMs(one.forged.read) + 2 * MERGE_POLL_MS + 1,
          ),
          going && !busy && at > 0 && silent === null ? at + quietMs + 1 : 0,
          ...Arr.map([...pending, ...escalations], (one) => epochMs(one.expires_at) + 1),
          check === null || check.elapsedMs === null || check.usualMs === null
            ? 0
            : now - check.elapsedMs + check.usualMs + 1,
          quiet ? last + finishedForMs + 1 : 0,
          ...turnsLong(flow),
        ];
        return keep(shown, Math.min(...Arr.filter(changes, (change) => change > now)));
      }),
    { concurrency: opts.cards === undefined ? READS_AT_ONCE : 1 },
  ).pipe(
    Effect.provideService(Launches, launches),
    Effect.provideService(Deliveries, deliveries),
    Effect.provideService(RunRecords, readAhead(whole, derivingRuns)),
  );
  if (keptCards !== undefined) {
    const members: Map<string, ReadonlyArray<string>> = touched === undefined
      ? new Map()
      : keptCards.members!;
    const cardOfRun: Map<string, string> = touched === undefined ? new Map() : keptCards.cardOfRun!;
    const redrawn = new Set([...(touched ?? keptCards.kept.keys()), ...groups.keys()]);
    const memo = keptMemos.get(keptCards);
    for (const id of redrawn) {
      if (!groups.has(id) || archived(id)) {
        keptCards.kept.delete(id);
        memo?.flows.delete(id);
      }
      for (const run of members.get(id) ?? []) {
        if (cardOfRun.get(run) === id) {
          cardOfRun.delete(run);
        }
        if (!runsById.has(run)) {
          memo?.planIssues.delete(run);
          keptCards.offers?.delete(run);
        }
      }
      members.delete(id);
    }
    for (const { id, everyRun } of unarchived) {
      members.set(
        id,
        Arr.map(everyRun, (run) => run.id),
      );
      for (const run of everyRun) {
        cardOfRun.set(run.id, id);
      }
    }
    keptCards.members = members;
    keptCards.cardOfRun = cardOfRun;
    if (touched === undefined) {
      keptCards.byName = new Map();
      keptCards.namesOf = new Map();
    }
    for (const id of touched === undefined ? members.keys() : redrawn) {
      const card = keptCards.kept.get(id);
      indexCard(
        keptCards,
        id,
        card === undefined
          ? []
          : [
              ...(card.reads ?? []),
              ...Arr.flatMap(members.get(id) ?? [], (run) => {
                const found = runsById.get(run);
                return found === undefined ? [] : namesOfRun(found);
              }),
            ],
      );
    }
    if (touched === undefined && memo !== undefined) {
      for (const id of memo.flows.keys()) {
        if (!groups.has(id) || archived(id)) {
          memo.flows.delete(id);
        }
      }
      for (const runId of memo.planIssues.keys()) {
        if (!runsById.has(runId)) {
          memo.planIssues.delete(runId);
        }
      }
    }
    const gone =
      touched === undefined
        ? (keptCards.offers?.keys() ?? [])
        : Arr.flatMap([...moved.names], (name) =>
            Str.startsWith("run:")(name) ? [Str.slice("run:".length)(name)] : [],
          );
    for (const id of gone) {
      if (!runsById.has(id)) {
        keptCards.offers?.delete(id);
        memo?.planIssues.delete(id);
      }
    }
  }
  const standingViews =
    touched === undefined
      ? []
      : Arr.flatMap([...keptCards!.kept], ([id, card]) =>
          touched.has(id) || groups.has(id) || card.view === null ? [] : [card.view],
        );
  const queuedTasks =
    opts.only === undefined
      ? Arr.filter(
          [...tasks.values()],
          (task) => isQueued(task) && !groups.has(task.id) && !standing(task.id),
        )
      : [];
  const queuedMarks =
    queuedTasks.length === 0
      ? new Map<string, number>()
      : yield* contextMarks(Arr.map(queuedTasks, (task) => task.id));
  return sortBoard([
    ...Arr.map(queuedTasks, (task) =>
      queuedView(
        task,
        now,
        queuedMarks.get(task.id) ?? 0,
        escalationsFor(proposals, task.id, now)[0],
      ),
    ),
    ...Arr.filter([...views, ...standingViews], (view) => view !== null),
  ]);
});

export const taskCardOf = Effect.fn("Board.taskCard")(function* (
  opts: Omit<Parameters<typeof buildBoard>[0], "only" | "flows">,
  runId: string,
) {
  const flows = new Map<string, Flow>();
  const [view] = yield* buildBoard({ ...opts, only: runId, flows });
  return view === undefined ? null : { view, flow: flows.get(view.id) ?? null };
});

export const taskFlowOf = (
  opts: Omit<Parameters<typeof buildBoard>[0], "only" | "flows">,
  runId: string,
) => Effect.map(taskCardOf(opts, runId), (card) => card?.flow ?? null);

export function readyRuns(views: ReadonlyArray<TaskView>) {
  return new Map(
    Arr.flatMap(views, (view) =>
      view.shipping == null && view.ready && view.checks?.state === "passed"
        ? [[view.run, { at: view.checks.at, sentence: view.sentence }] as const]
        : [],
    ),
  );
}

const shippingOffer = (offers: ReadonlyArray<OfferView>) => {
  const ready = Arr.filter(offers, (one) => one.unavailable === null);
  const declared = Arr.findFirst(ready, (one) => one.ships === "release").pipe(
    Option.orElse(() => Arr.findFirst(ready, (one) => one.ships === "merge")),
  );
  return Option.isSome(declared) ? boardOffer(declared.value) : offerOf(offers, "release");
};

const boardOffer = (offer: OfferView) => ({
  id: offer.id,
  title: offer.title,
  ...(offer.run !== undefined && { run: offer.run }),
  ...(offer.selects && { selects: offer.selects }),
  ...(offer.takesOver && { takesOver: offer.takesOver }),
});

const offerOf = (offers: ReadonlyArray<OfferView>, id?: string) => {
  const first = Option.getOrUndefined(
    Arr.findFirst(
      offers,
      (one) =>
        one.unavailable === null &&
        (id === undefined ? one.primary : one.id === id && one.kind === "follow-up"),
    ),
  );
  return first === undefined ? null : boardOffer(first);
};
