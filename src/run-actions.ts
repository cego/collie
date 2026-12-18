// WARNING: carrying out needs the host, and lifecycle reads operations, so this module sits downstream of both.
import * as Rec from "effect/Record";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { withNotice } from "./redact";
import {
  Clock,
  Data,
  Effect,
  FileSystem,
  Option,
  Path,
  Result,
  Schema,
  Semaphore,
  Struct,
} from "effect";
import { promptTaskChat } from "./dispatcher";
import { CardRows } from "./card-rows";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  createLinearComment,
  createLinearIssue,
  linearCredentials,
  linearIssueState,
  moveLinearIssue,
  readBackComment,
  readBackIssue,
  resolveLinearIssue,
  resolveLinearProject,
  resolveLinearTeam,
} from "./linear";
import { LinearIndex } from "./linear-index";
import { issueKey, notCurrent, parseIssue, readIssues } from "./backlog";
import type { TaskRuns } from "./backlog";
import type { LinearAdmission, LinearProgress } from "./linear-index";
import { leaksIn, refusal } from "./public-text";
import { latest, readDispositions } from "./disposition";
import { hostname } from "node:os";
import type { PlatformError } from "effect/PlatformError";
import { reason, unsafePathComponent } from "./naming";
import { actorOf, askerKey, once, readAudit, whoActed } from "./audit";
import type { PlatformServices } from "./platform";
import type { Records } from "./records";
import { executorFor, registerExecutor, registeredKinds } from "./executors";
import type { ExecutionResult } from "./executors";
import {
  inverseOf,
  isLogged,
  logClaim,
  logClearPendingUndo,
  logEntry,
  logKeepPendingUndo,
  logPendingUndo,
  logRecord,
  logRelease,
  logReplace,
  undoLock,
} from "./manager-log";
import type { ActResult, ClaimAsk, Claimed, DoorReply } from "./manager-log";
import type { PluginEnv } from "./env";
import {
  answerRun,
  carriedResult,
  changeIntentRun,
  controlRun,
  followUpRun,
  grantRun,
  invokeTypedOffer,
  rememberChecks,
  asks,
  moduleFor,
  offersOf,
  startRun,
  steerRun,
  withdrawNoteRun,
  setFindingRun,
  resumeRun,
  runViews,
  sweepNow,
  changeSchedule,
} from "./lifecycle";
import type { ScheduleChange } from "./schedule-model";
import { listRuns } from "./runs";
import { humanBytes } from "./bytes";
import { agentStartRefusal, CHAT_CHECKOUT_FIX } from "./agent-start";
import { RESERVED_INPUTS } from "./sdk";
import { forgeIdentity, PROJECTS_ROOT_OPTION, projectsRoot, repositoryCheckout } from "./projects";
import { createsSuggested, deriveSuggestions } from "./suggestions";
import { createSharedBranch } from "./shared-branches";
import type { Suggested } from "./suggestions";
import {
  fileTask,
  followTask,
  isOpen,
  isQueued,
  listTasks,
  newQueuedTask,
  readTask,
  readTasks,
  removeTask,
  sameProject,
  unfollowTask,
  withTaskLock,
  writeTask,
} from "./task";
import { isString } from "./schema";
import type { Filing } from "./task";
import { FilingSchema, Tasks } from "./task";
import {
  HAND_OVER_WORKFLOW,
  handOverOf,
  openDecisionsOn,
  planDirOf,
  planFiles,
} from "./task-hand-over";
import { machineHerd } from "./steering";
import {
  activityOf,
  adoptPlan,
  appendEvent,
  contextOf,
  editSpec,
  postTo,
  resolvePost,
  TaskContext,
} from "./task-context";
import type { TaskSpec } from "./task-context";
import { checklistTickets } from "./task-record";
import { criterionKey } from "./output";
import { commitmentsOf, writeCommitment } from "./commitments";
import type { Commitment } from "./commitments";
import type { Mutable } from "effect/Types";
import {
  hostInstallation,
  isArchived,
  newProject,
  readProject,
  isStarred,
  withProjectLock,
  writeProject,
  dismissSuggestion,
  listProjects,
  GRANT_LABELS,
  LOCKED_GRANTS,
  grantsLine,
  grantsOf,
  projectGrants,
  releasePolicyOf,
} from "./project";
import type { GrantKind, ProjectGrants } from "./project";
import type { ManagerOverride, ProjectRecord, ProjectRef, WakePolicy } from "./project";
import { endManager, openManager } from "./manager";
import {
  checkInName,
  checkInStart,
  managerReply,
  rotateManager,
  wakeManager,
  wakeManagerDetailed,
} from "./manager-wake";
import { fallbackProblem } from "./settings";
import { stringifyJson } from "./json";
import { machineName, peersOf } from "./peers";
import { hostDoor, managerInbox, offerLogEntry } from "./manager-forward";
import { append as appendNews, newsPath, supersede } from "./news";
import { connectPeer } from "./host";
import { clearOverride, collieOwnRefusal, err, revisionOf, workspaceNamed } from "./operations";
import type { Failure, OpResult } from "./operations";
import { Herdr, TASK_CHAT_LABEL } from "./herdr";
import { CLAUDE_CHAT_MODEL, taskChatLaunch } from "./chat";
import { ownCheckout, taskContext } from "./task-chat";
import { defaultBase, shell } from "./inputs";
import { readTaskContext } from "./task-record";
import { Registry, runDir } from "./engine";
import { Artefacts, projectOwner } from "./artefacts";
import {
  amend as amendIntent,
  constraintId,
  describeDefaults,
  defaultsPath,
  EMPTY_DEFAULTS,
  outcomeChange,
  parseConstraint,
  readDefaults,
  readIntent,
  verificationGrant,
  updateIntent,
  writeDefaults,
} from "./intent";
import { scopeFor, scopeKey } from "./registry";
import { layers, loadDefinitions } from "./definitions";
import { forkResolvedDefinition } from "./fork";
import { upgrade } from "./operations";
import { onboard } from "./onboard";
import manifest from "../package.json";
import { nowIso } from "./time";
import {
  actorName,
  admit,
  answeredBy,
  confirm as confirmProposal,
  decline as declineProposal,
  append as appendProposal,
  atomically,
  everyProposal,
  finishedMoves,
  isFinishedSuggestion,
  proposalLine,
  journalOf,
  record as recordProposal,
  LEFT_AS_IT_IS,
  read as readProposals,
  stepResults,
  stepSettled,
  speaksForHuman,
  stepStarted,
  voiceOf,
} from "./proposals";
import type { Actor, Asker, ProposalRecord, Picked } from "./proposals";
import { ActionSchema, RUN_AGENT_ALLOWED_ACTIONS } from "./actions";
import type { Action } from "./actions";
import {
  Controlled,
  ManagerOpened,
  mrRefOf,
  namedOption,
  ProposalRefused,
  RecordedSolution,
  RequestConflict,
  stillOwes,
  TaskChatOpened,
} from "./board-model";
import { DESCRIPTION_LIMIT, sharedNamed } from "./project-model";
import type { ProjectDescription } from "./project-model";
import { isUnanswered, Store } from "./store";
import { shipGrantOf } from "./shipping";
import type {
  ManagerUndone,
  ProposalCarried,
  RunRevision,
  StepResult,
  TaskView,
} from "./board-model";
import { fingerprint } from "./verify";
import { findRun, settled as runSettled } from "./runs";
import { takenOffer } from "./offers";

// WARNING: covers dialling the peer too, whose own identity check waits up to five seconds.
const PROGRESS_KINDS = new Map<string, "decision" | "blocker">([
  ["decision", "decision"],
  ["resolution", "decision"],
  ["challenge", "blocker"],
]);
const PEER_ASK = "8 seconds";

const takesFields = Schema.decodeUnknownOption(
  Schema.Struct({
    properties: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
    required: Schema.optional(Schema.Array(Schema.String)),
  }),
);

export function followUpField(drawn: Schema.Json | null) {
  const takes = Option.getOrUndefined(takesFields(drawn));
  const open = Rec.keys(takes?.properties ?? {});
  const required = takes?.required ?? [];
  const field = required.length === 1 ? required[0] : open.length === 1 ? open[0] : undefined;
  return field === undefined
    ? {
        refused: `takes ${Arr.join(open, ", ") || "nothing"} rather than one piece of text`,
      }
    : { field };
}

// WARNING: a second resolver would let a picker list Workflows the Start in that checkout cannot find.
export const startIn = Effect.fn("RunActions.startIn")(function* (
  env: PluginEnv,
  named: string | undefined,
) {
  const atRoot =
    Option.getOrUndefined(
      Option.map(Option.fromNullishOr(named), (present) => Str.trim(present)),
    ) === PROJECTS_ROOT_OPTION;
  const repository = named === undefined || atRoot ? null : yield* repositoryCheckout(env, named);
  if (repository !== null && "error" in repository) {
    return repository;
  }
  const where = atRoot
    ? null
    : repository !== null
      ? { found: { cwd: repository.path, label: named ?? "" } }
      : yield* workspaceNamed(env, named);
  return { atRoot, repository, where };
});

export const taskChatWhere = Effect.fn("RunActions.taskChatWhere")(function* (
  env: PluginEnv,
  named: string | undefined,
) {
  if (named !== undefined && Str.trim(named) === "") {
    return {
      error: "the workspace is blank: name a checkout, or projects-root",
    };
  }
  const resolved = yield* startIn(env, named);
  if ("error" in resolved) {
    return resolved;
  }
  if (resolved.atRoot) {
    return { root: (yield* projectsRoot(env)).path };
  }
  const where = resolved.where;
  if (where === null || "error" in where) {
    return where;
  }
  const own = yield* collieOwnRefusal(env, where.found.label, where.found.cwd);
  if (own !== null) {
    return { error: own };
  }
  const fs = yield* FileSystem.FileSystem;
  const top = yield* shell("git", ["rev-parse", "--show-toplevel"], where.found.cwd);
  const real = (at: string) => fs.realPath(at).pipe(Effect.orElseSucceed(() => at));
  if (top.code !== 0 || (yield* real(Str.trim(top.stdout))) !== (yield* real(where.found.cwd))) {
    return {
      error: `${named} names no checkout: ${where.found.cwd} is not a git checkout`,
    };
  }
  return { source: where.found.cwd };
});

class HandOverRefused extends Data.TaggedError("HandOverRefused")<{
  readonly message: string;
}> {}

const decisionsOn = Effect.fn("RunActions.decisionsOn")(function* (env: PluginEnv, task: string) {
  const runs = yield* listRuns(env, { _tag: "task", task }).pipe(
    Effect.orElseSucceed(() => [] as const),
  );
  return openDecisionsOn(yield* everyProposal, task, runs, yield* Clock.currentTimeMillis);
});

// WARNING: asked at the door and again when carried out, since a yes can come after the spec or the Task moved.
export const handOverReady = Effect.fn("RunActions.handOverReady")(function* (
  env: PluginEnv,
  action: Extract<Action, { kind: "task_start" }>,
) {
  if ((yield* readTask(action.task)) === null) {
    return {
      error: `No Task "${action.task}" here; \`collie task list\` names them.`,
    };
  }
  const spec = (yield* contextOf(action.task)).current;
  const now = spec?.revision ?? 0;
  if (action.revision !== now) {
    return {
      error: `Task ${action.task}'s spec is at revision ${now}, not ${action.revision}: read revision ${now} and hand that over`,
    };
  }
  const read = handOverOf({
    spec,
    challenges: (yield* activityOf(action.task)).unresolved.length,
    decisions: yield* decisionsOn(env, action.task),
    started: null,
  });
  if (spec === null || read.missing.length > 0) {
    return {
      error: `revision ${now} of Task ${action.task}'s spec is not ready to hand over: ${Arr.join(read.missing, "; ")}`,
    };
  }
  const workflow = action.workflow ?? HAND_OVER_WORKFLOW;
  const workspace =
    action.workspace ?? (yield* planningSource(env.stateDir, action.task)) ?? PROJECTS_ROOT_OPTION;
  const resolved = yield* startIn(env, workspace);
  if ("error" in resolved) {
    return resolved;
  }
  const where = resolved.where;
  if (where !== null && "error" in where) {
    return where;
  }
  const saved = yield* moduleFor(where === null ? env : { ...env, cwd: where.found.cwd }, workflow);
  if (saved === null || !("inputs" in saved)) {
    return {
      error: `no Workflow ${workflow} here to build Task ${action.task}'s spec`,
    };
  }
  const field = Arr.findFirst(
    saved.inputs,
    (one) => one.strategy === "work-source" || one.strategy === "plan-dir",
  );
  if (Option.isNone(field)) {
    return {
      error: `${workflow} takes no work source, so it cannot build from a Task spec; name a Workflow that does, such as ${HAND_OVER_WORKFLOW}`,
    };
  }
  return { spec, workflow, workspace, field: field.value.name };
});

// WARNING: written once beside its place and renamed in, so no Run reads half a plan and nothing rewrites it.
const writePlan = Effect.fn("RunActions.writePlan")(function* (
  stateDir: string,
  task: string,
  spec: TaskSpec,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = planDirOf(stateDir, task, spec.revision);
  if (yield* fs.exists(path.join(dir, "SPEC.md"))) {
    return dir;
  }
  const draft = `${dir}.${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`;
  for (const [name, text] of planFiles(spec.text, spec.tickets)) {
    const at = path.join(draft, name);
    yield* fs.makeDirectory(path.dirname(at), { recursive: true });
    yield* fs.writeFileString(at, text);
  }
  yield* fs
    .rename(draft, dir)
    .pipe(
      Effect.catch((cause) =>
        Effect.andThen(
          fs.remove(draft, { recursive: true }),
          fs
            .exists(path.join(dir, "SPEC.md"))
            .pipe(Effect.flatMap((there) => (there ? Effect.void : Effect.fail(cause)))),
        ),
      ),
    );
  return dir;
});

export const registerRunExecutors = Effect.fn("runActions.register")(function* () {
  // WARNING: a second registration would claim an action kind twice, so a repeat call returns early.
  if (registeredKinds().length > 0) {
    return;
  }
  const failed: (note: string) => ExecutionResult = (note) => ({
    state: "failed",
    note,
  });
  const settled: (result: OpResult | Failure) => ExecutionResult = (result) =>
    result.ok ? { state: "applied", note: result.human } : failed(result.error.message);
  const carry = (
    what: Effect.Effect<OpResult | Failure, PlatformError, PlatformServices | Records>,
  ) =>
    what.pipe(
      Effect.map(settled),
      Effect.catch((cause) => Effect.succeed(failed(reason(cause)))),
    );
  const carryStarting = (
    what: Effect.Effect<OpResult | Failure, PlatformError, PlatformServices | Records>,
  ) =>
    what.pipe(
      Effect.map((result) => {
        const outcome = settled(result);
        const started: ExecutionResult =
          result.ok && "run" in result.data && isString(result.data.run)
            ? {
                ...outcome,
                run: result.data.run,
                ...((("fresh" in result.data && result.data.fresh === false) ||
                  ("followed" in result.data && isString(result.data.followed))) && {
                  unchanged: true as const,
                }),
              }
            : outcome;
        return started;
      }),
      Effect.catch((cause) => Effect.succeed(failed(reason(cause)))),
    );

  const control = (
    env: PluginEnv,
    by: Actor,
    runId: string,
    which: "hold" | "stop",
    set: boolean,
    said?: string,
    before?: string,
  ) =>
    controlRun(env, {
      door: by,
      runId,
      control: which,
      set,
      request: by.requestId,
      reason: by.why ?? said,
      before,
    }).pipe(
      Effect.map((result) => {
        const outcome = settled(result);
        const controlled: ExecutionResult =
          result.ok && "changed" in result.data && result.data.changed === false
            ? { ...outcome, unchanged: true }
            : outcome;
        return controlled;
      }),
    );
  registerExecutor("stop", (action, by, env) => control(env, by, action.run, "stop", true));
  registerExecutor("resume", (action, by, env) =>
    carry(resumeRun(env, { door: by, runId: action.run, request: by.requestId })),
  );
  registerExecutor("answer", (action, by, env) =>
    carry(
      Effect.suspend(() =>
        answerRun(env, {
          door: by,
          runId: action.run,
          // WARNING: an answer lands on the question it was given, not whatever is open now.
          decision: action.choiceId === "" ? null : action.choiceId,
          value: action.answer,
          request: by.requestId,
        }),
      ),
    ),
  );
  registerExecutor("hold", (action, by, env) =>
    control(env, by, action.run, "hold", true, action.reason, action.before),
  );
  registerExecutor("release", (action, by, env) =>
    control(env, by, action.run, "hold", false, undefined, action.before),
  );
  registerExecutor("clear_override", (action, by, env) =>
    carry(
      clearOverride(
        env.stateDir,
        new Herdr(env),
        action.run,
        action.agent,
        actorName(by),
        voiceOf(by),
      ),
    ),
  );
  registerExecutor("deliver", (action, by, env) => {
    const delivered = carry(
      Effect.suspend(() =>
        steerRun(env, {
          runId: action.run,
          agent: action.agent,
          to: action.to,
          text: action.text,
          request: by.requestId,
          mode: action.mode,
          step: action.step,
          attachments: action.attachments,
          plan: action.plan,
          door: by,
        }),
      ),
    );
    return delivered;
  });
  registerExecutor("withdraw_note", (action, by, env) =>
    carry(
      withdrawNoteRun(env, {
        runId: action.run,
        note: action.note,
        request: by.requestId,
        door: by,
      }),
    ),
  );
  registerExecutor("set_finding", (action, by, env) =>
    carry(
      setFindingRun(env, {
        door: by,
        runId: action.run,
        id: action.id,
        status: action.status,
        reason: action.reason ?? null,
        request: by.requestId,
      }).pipe(
        Effect.map((set) =>
          set.ok
            ? {
                ok: true as const,
                data: { run: action.run, finding: set.value },
                human: `${set.value.id} ${set.value.status}${set.value.reason === undefined ? "" : ` — ${set.value.reason}`}`,
              }
            : set,
        ),
      ),
    ),
  );
  registerExecutor("navigate", (action) =>
    Effect.sync(() => {
      const where = Arr.join(
        Arr.filter([action.run, action.agent], (part) => part !== undefined),
        " · ",
      );
      return { state: "applied" as const, note: where };
    }),
  );
  registerExecutor("update_intent", (action, by, env) =>
    Effect.gen(function* () {
      const dir = runDir(env.stateDir, action.run);
      if (action.change === "set-outcome") {
        const changed = yield* changeIntentRun(env, {
          runId: action.run,
          change: outcomeChange(action.patch),
          request: by.requestId,
          door: by,
          expected: action.base_version,
        });
        return changed.ok
          ? {
              state: "applied" as const,
              note: `intent v${changed.value.version}`,
            }
          : failed(changed.error.message);
      }
      const amended = yield* updateIntent(dir, (intent) =>
        Effect.gen(function* () {
          if (intent === null) {
            return yield* Effect.fail(`Run "${action.run}" has no Intent to amend`);
          }
          if (intent.version !== action.base_version) {
            return yield* Effect.fail(
              `the Intent is v${intent.version}, not v${action.base_version}`,
            );
          }
          // WARNING: a constraint is semantic: a model's words are not a rule Collie can check by itself.
          return amendIntent(
            intent,
            action.change === "set-goal"
              ? { kind: "set-goal", goal: action.patch }
              : action.change === "remove-constraint"
                ? { kind: "remove-constraint", id: action.patch }
                : {
                    kind: "add-constraint",
                    constraint: {
                      id: constraintId(action.patch),
                      kind: "semantic",
                      text: action.patch,
                      severity: "warn",
                      source: "human",
                    },
                  },
            actorName(by),
            yield* nowIso,
            voiceOf(by),
          );
        }),
      );
      return {
        state: "applied" as const,
        note: `intent v${amended?.version}`,
      };
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(String(cause))))),
  );
  registerExecutor("set_verification", (action, by, env) =>
    Effect.gen(function* () {
      const command = action.command ?? null;
      const granted = yield* grantRun(env, {
        runId: action.run,
        name: action.name,
        command,
        request: by.requestId,
        door: by,
      });
      if (!granted.ok) {
        return failed(granted.error.message);
      }
      const dir = runDir(env.stateDir, action.run);
      // WARNING: an Intent that failed to follow the grant is reported as such, not as the grant failing.
      const unlisted = yield* updateIntent(dir, (intent) =>
        intent === null
          ? Effect.succeed(null)
          : Effect.map(nowIso, (now) =>
              amendIntent(
                intent,
                verificationGrant(intent, action.name, command),
                actorName(by),
                now,
                voiceOf(by),
              ),
            ),
      ).pipe(
        Effect.as(""),
        Effect.catch((cause) => Effect.succeed(String(cause))),
      );
      const done = command === null ? `${action.name} withdrawn` : `${action.name} named`;
      return {
        state: "applied" as const,
        note:
          unlisted === ""
            ? done
            : `${done}; the check change stands, but intent show will not reflect it: ${unlisted}`,
      };
    }),
  );
  registerExecutor("remember_verification", (action, _by, env) =>
    Effect.gen(function* () {
      const run = yield* findRun(env, action.run);
      if (run === null) {
        return failed(`no run "${action.run}"`);
      }
      const remembered = yield* rememberChecks(env, {
        runId: action.run,
        checkouts: [run.cwd, run.project],
        replace: action.replace === true,
      });
      return remembered.ok
        ? { state: "applied" as const, note: remembered.human }
        : failed(remembered.error.message);
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(String(cause))))),
  );
  registerExecutor("followup", (action, by, env) =>
    carryStarting(
      followUpRun(env, {
        door: by,
        runId: action.run,
        text: action.text,
        request: by.requestId,
        attachments: action.attachments,
      }),
    ),
  );
  registerExecutor("take_offer", (action, by, env) =>
    carryStarting(
      invokeTypedOffer(env, {
        door: by,
        runId: action.run,
        offer: action.offer,
        reviewed: action.reviewed,
        input: action.inputs ?? {},
        request: by.requestId,
        attachments: action.attachments,
      }),
    ),
  );
  registerExecutor("start", (action, by, env) =>
    Effect.gen(function* () {
      const asked = action.task === undefined ? null : yield* readTask(action.task);
      if (action.task !== undefined && asked === null) {
        return failed(`no Task "${action.task}"`);
      }
      const named = action.workspace ?? action.inputs.workspace;
      const resolved = yield* startIn(env, named);
      if ("error" in resolved) {
        return failed(resolved.error);
      }
      const { atRoot, repository, where } = resolved;
      if (where !== null && "error" in where) {
        return failed(where.error);
      }
      const own =
        where === null ? null : yield* collieOwnRefusal(env, where.found.label, where.found.cwd);
      if (own !== null) {
        return failed(own);
      }
      const rooted = where === null ? env : { ...env, cwd: where.found.cwd };
      const fields = Rec.toEntries(action.inputs);
      const input = {
        text: Rec.fromEntries(Arr.filter(fields, ([name]) => !(name in RESERVED_INPUTS))),
        json: {},
      };
      const launch = Rec.fromEntries(Arr.filter(fields, ([name]) => name in RESERVED_INPUTS));
      if (atRoot) {
        launch.workspace = PROJECTS_ROOT_OPTION;
      } else if (repository !== null && named !== undefined) {
        launch.workspace = named;
      }
      const saved = yield* moduleFor(rooted, action.workflow);
      const onto = Str.trim(action.onto ?? "");
      if (onto !== "") {
        const field =
          saved !== null && "inputs" in saved
            ? Arr.findFirst(saved.inputs, (one) => one.strategy === "target-branch")
            : Option.none();
        if (Option.isNone(field)) {
          return failed(
            `${action.workflow} has no input for the branch its merge request merges into`,
          );
        }
        input.text[field.value.name] = onto;
      }
      if (saved !== null && "inputs" in saved) {
        const refused = yield* agentStartRefusal(rooted, saved, input, {
          named: atRoot ? (yield* projectsRoot(env)).path : (where?.found.cwd ?? null),
          fix: CHAT_CHECKOUT_FIX,
        });
        if (refused !== null) {
          return failed(refused.error.message);
        }
      }
      const started = yield* startRun(rooted, {
        door: by,
        id: action.workflow,
        request: by.requestId,
        input,
        options: launch,
        task: asked === null ? { mode: "new" } : { mode: "continue", task: asked },
        title: action.title,
        verify: action.verify,
        attachments: action.attachments,
      });
      return started.ok
        ? {
            state: "applied" as const,
            run: started.runId,
            ...((started.followed !== undefined || !started.fresh) && { unchanged: true as const }),
            note: withNotice(
              started.followed === undefined
                ? `started ${started.runId}`
                : `${started.runId} already follows ${started.followed}`,
              started.redacted,
              "; ",
            ),
          }
        : failed(started.error.message);
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(String(cause))))),
  );
  registerExecutor("create_task", (action, by, env) =>
    Effect.gen(function* () {
      const instruction = Str.trim(action.instruction);
      if (instruction === "") {
        return failed("create_task needs an instruction");
      }
      const installation = yield* hostInstallation(env.stateDir);
      const asked = {
        instruction,
        label: action.label ?? null,
        cwd: env.cwd,
        project: action.project ?? null,
        onto: action.onto ?? null,
      };
      const made = yield* once(
        env.stateDir,
        {
          operation: "create_task",
          request: by.requestId,
          ...by,
          asked,
          result: Schema.Union([
            Schema.Struct({
              task: Schema.String,
              reused: Schema.optionalKey(Schema.Boolean),
            }),
            Schema.Struct({ refused: Schema.String }),
          ]),
          // WARNING: a refusal is no answer, so the same request is asked again once the Project is back.
          settles: (made) => !("refused" in made),
        },
        Effect.gen(function* () {
          // WARNING: a Project is read only where a Task is new, so a request answered once answers the same after an archive.
          const project = action.project === undefined ? null : yield* readProject(action.project);
          if (action.project !== undefined && (project === null || isArchived(project))) {
            return {
              refused: `no Project ${action.project} here, or it is archived`,
            };
          }
          if (project === null) {
            const task = yield* newQueuedTask({
              instruction,
              label: action.label,
              cwd: env.cwd,
              onto: Str.trim(action.onto ?? "") || undefined,
            });
            return { task: (yield* writeTask(task)).id };
          }
          // WARNING: the same outcome asked again in its Project is the Task already there, so a retried delegation opens no second one.
          return yield* withProjectLock(
            project.id,
            Effect.gen(function* () {
              const same = Arr.findFirst(
                yield* listTasks,
                (one) =>
                  one.archived_at === undefined &&
                  one.project?.id === project.id &&
                  one.instruction === instruction &&
                  (one.onto ?? "") === Str.trim(action.onto ?? ""),
              );
              if (Option.isSome(same)) {
                return { task: same.value.id, reused: true };
              }
              const task = yield* newQueuedTask({
                instruction,
                label: action.label,
                cwd: env.cwd,
                onto: Str.trim(action.onto ?? "") || undefined,
              });
              const written = yield* writeTask({
                ...task,
                project: { installation: installation ?? "", id: project.id },
              });
              return { task: written.id };
            }),
          );
        }),
      );
      if ("refused" in made) {
        return failed(made.refused);
      }
      return {
        state: "applied" as const,
        note: made.reused === true ? `reused ${made.task}, the open Task for it` : made.task,
        task: made.task,
      };
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  const linearProject = (env: PluginEnv, linear: string) =>
    linearCredentials(env).pipe(
      Effect.flatMap((creds) => resolveLinearProject(creds, linear)),
      Effect.result,
    );
  const repositoryOf = (env: PluginEnv, repository: string | undefined) =>
    repository === undefined ? Effect.undefined : forgeIdentity(env, repository);
  const asksTheHuman = (what: string, done: string) =>
    `${what} waits for the human's yes while the Suggested Projects setting is "ask me": ask them on Desktop, at the CLI on a terminal, or in chat in their own words. Nothing was ${done}`;
  const moveIn = (env: PluginEnv, project: ProjectRecord, from: Suggested, by: string) =>
    Effect.gen(function* () {
      const into = {
        installation: (yield* hostInstallation(env.stateDir)) ?? "",
        id: project.id,
      };
      const filed = yield* Effect.forEach(from.members, (one) =>
        fileTask({ id: one.id, project: into, expected: one.seq }),
      );
      const moved = Arr.flatMap(filed, (one) => (one.result === "filed" ? [one.task] : []));
      const skipped = Arr.flatMap(filed, (one) => (one.result === "filed" ? [] : [one.task]));
      yield* writeProject({
        ...project,
        origin: {
          suggestion: from.suggestion.key,
          by,
          auto: by === "collie",
          moved,
        },
      });
      const count = `, moving ${moved.length} Task${moved.length === 1 ? "" : "s"} in`;
      return skipped.length === 0
        ? count
        : `${count}; skipped ${Arr.join(skipped, ", ")}, moved elsewhere meanwhile`;
    });
  const bySuggestion = <A, E, R>(key: string | undefined, effect: Effect.Effect<A, E, R>) =>
    key === undefined ? effect : withProjectLock(`suggestion:${key}`, effect);
  const projectRefusal = (cause: unknown) =>
    Effect.succeed(failed(Schema.is(RequestConflict)(cause) ? cause.reason : reason(cause)));
  registerExecutor("project_create", (action, by, env) =>
    Effect.gen(function* () {
      const name = Str.trim(action.name ?? "");
      if (action.suggestion !== undefined && !canManage(by) && !(yield* createsSuggested(env))) {
        return failed(asksTheHuman("creating a Project from a suggestion", "created"));
      }
      if (name === "" && action.suggestion === undefined) {
        return failed("project_create needs a name");
      }
      if (action.description !== undefined && !canManage(by)) {
        return failed(
          `only the human gives a Project its description: create it without one, then propose the whole text with collie_propose and one project_description action {"kind": "project_description", "project": "<its id>", "text": "<the whole text>", "base": 0}, your reason as the interpretation, and the operator accepts it, edits it or declines it. Nothing was created`,
        );
      }
      const length =
        action.description === undefined ? 0 : Arr.fromIterable(action.description).length;
      if (length > DESCRIPTION_LIMIT) {
        return failed(
          `the description is ${length} characters and holds at most ${DESCRIPTION_LIMIT}; nothing was created`,
        );
      }
      const { kind: _kind, machine: _machine, description, ...given } = action;
      const made = yield* once(
        env.stateDir,
        {
          operation: "project_create",
          request: by.requestId,
          ...by,
          asked: description === undefined ? { ...given, name } : { ...given, name, length },
          result: Schema.Struct({
            project: Schema.String,
            note: Schema.optionalKey(Schema.String),
            workspace: Schema.optionalKey(Schema.String),
          }),
        },
        bySuggestion(
          action.suggestion,
          Effect.gen(function* () {
            const suggested =
              action.suggestion === undefined
                ? undefined
                : Arr.findFirst(
                    yield* deriveSuggestions(env),
                    (one) => one.suggestion.key === action.suggestion,
                  );
            if (suggested !== undefined && suggested._tag === "None") {
              return yield* Effect.fail(
                `${action.suggestion} is not suggested now: it was created, dismissed or its Tasks were moved; nothing was created`,
              );
            }
            const from = suggested?._tag === "Some" ? suggested.value : undefined;
            const named = name === "" ? (from?.suggestion.name ?? "") : name;
            const repository = yield* repositoryOf(
              env,
              action.repository ?? from?.suggestion.repository,
            );
            if (repository !== undefined && "error" in repository) {
              return yield* Effect.fail(`${repository.error}; nothing was created`);
            }
            const linearAsked =
              action.linear === null ? undefined : (action.linear ?? from?.suggestion.linear?.id);
            const link =
              linearAsked === undefined ? undefined : yield* linearProject(env, linearAsked);
            if (link !== undefined && Result.isFailure(link)) {
              return yield* Effect.fail(
                `${link.failure.message}; nothing was created. Fix: ${link.failure.fix}`,
              );
            }
            const linked = link?.success;
            let project: ProjectRecord = yield* newProject({ name: named });
            if (repository !== undefined) {
              project = { ...project, ...repository };
            }
            if (linked !== undefined) {
              project = { ...project, linear: linked };
            }
            if (description !== undefined && Str.trim(description) !== "") {
              const first: ProjectDescription = {
                text: description,
                revision: 1,
                at: yield* nowIso,
                by: actorName(by),
              };
              project = {
                ...project,
                description:
                  action.source === undefined ? first : { ...first, source: action.source },
              };
            }
            const written = yield* writeProject(project);
            const naming = repository === undefined ? "" : `, naming ${repository.repository}`;
            const linkedTo =
              linked === undefined ? "" : `, linked to Linear project "${linked.name}"`;
            const movedIn = from === undefined ? "" : yield* moveIn(env, written, from, by.origin);
            const receipt = {
              project: written.id,
              note: `${written.id} "${named}"${naming}${linkedTo}${movedIn}`,
            };
            return linked === undefined ? receipt : { ...receipt, workspace: linked.workspace };
          }),
        ),
      );
      if (made.workspace !== undefined) {
        yield* learnClaims(env, made.workspace);
        yield* claimHere(env, made.workspace);
      }
      return {
        state: "applied" as const,
        note: made.note ?? `${made.project} "${name}"`,
        project: made.project,
      };
    }).pipe(Effect.catch(projectRefusal)),
  );
  registerExecutor("project_suggestion_dismiss", (action, by, env) =>
    Effect.gen(function* () {
      if (!canManage(by) && !(yield* createsSuggested(env))) {
        return failed(asksTheHuman("dismissing a suggested Project", "dismissed"));
      }
      const done = yield* once(
        env.stateDir,
        {
          operation: "project_suggestion_dismiss",
          request: by.requestId,
          ...by,
          asked: { key: action.key },
          result: Schema.Struct({ note: Schema.String }),
        },
        bySuggestion(
          action.key,
          Effect.gen(function* () {
            const served = yield* deriveSuggestions(env);
            if (!Arr.some(served, (one) => one.suggestion.key === action.key)) {
              return yield* Effect.fail(
                `${action.key} is not suggested now; nothing was dismissed`,
              );
            }
            yield* dismissSuggestion(action.key, by.origin, yield* nowIso);
            return { note: `${action.key} is no longer suggested` };
          }),
        ),
      );
      return { state: "applied" as const, note: done.note };
    }).pipe(Effect.catch(projectRefusal)),
  );
  registerExecutor("project_set_repository", (action, by, env) =>
    Effect.gen(function* () {
      const done = yield* once(
        env.stateDir,
        {
          operation: "project_set_repository",
          request: by.requestId,
          ...by,
          asked: { project: action.project, repository: action.repository },
          result: Schema.NullOr(
            Schema.Struct({
              name: Schema.String,
              note: Schema.optionalKey(Schema.String),
            }),
          ),
        },
        withProjectLock(
          action.project,
          Effect.gen(function* () {
            const project = yield* readProject(action.project);
            if (project === null) {
              return yield* Effect.fail(`no Project ${action.project} here`);
            }
            const repository = yield* repositoryOf(env, action.repository ?? undefined);
            if (repository !== undefined && "error" in repository) {
              return yield* Effect.fail(`${repository.error}; the repository was not changed`);
            }
            const { repository: _repository, forge: _forge, ...kept } = project;
            yield* writeProject(repository === undefined ? kept : { ...kept, ...repository });
            const note =
              repository === undefined
                ? `${project.name} names no repository`
                : `${project.name} names ${repository.repository}`;
            return { name: project.name, note };
          }),
        ),
      );
      if (done === null) {
        return failed(`no Project ${action.project} here`);
      }
      return {
        state: "applied" as const,
        note: done.note ?? `Updated the repository for ${done.name}`,
        project: action.project,
      };
    }).pipe(Effect.catch(projectRefusal)),
  );
  registerExecutor("project_shared_branch", (action, by, env) =>
    Effect.gen(function* () {
      const done = yield* once(
        env.stateDir,
        {
          operation: "project_shared_branch",
          request: by.requestId,
          ...by,
          asked: {
            project: action.project,
            name: action.name,
            branch: action.branch ?? null,
          },
          result: Schema.NullOr(Schema.Struct({ note: Schema.String })),
        },
        withProjectLock(
          action.project,
          Effect.gen(function* () {
            const project = yield* readProject(action.project);
            if (project === null) {
              return null;
            }
            const made = yield* createSharedBranch(env, project, action);
            yield* writeProject({
              ...project,
              shared_branches: [
                ...(project.shared_branches ?? []),
                {
                  name: made.name,
                  branch: made.branch,
                  created_at: yield* nowIso,
                  by: actorName(by),
                },
              ],
            });
            const at = Str.slice(made.sha, 0, 12);
            return {
              note: made.adopted
                ? `${project.name} shares ${made.branch}, adopted where origin has it at ${at}`
                : `${project.name} shares ${made.branch}, pushed from ${made.target} at ${at}`,
            };
          }),
        ),
      );
      if (done === null) {
        return failed(`no Project ${action.project} here`);
      }
      return {
        state: "applied" as const,
        note: done.note,
        project: action.project,
      };
    }).pipe(Effect.catch(projectRefusal)),
  );
  // WARNING: an absent key, not a present undefined: a Project's JSON refuses undefined where a time is optional.
  const projectTimes = (
    project: ProjectRecord,
    times: {
      readonly starred_at?: string | undefined;
      readonly archived_at?: string | undefined;
    },
  ) => {
    const { starred_at: _starred, archived_at: _archived, ...kept } = project;
    if (times.starred_at !== undefined && times.archived_at !== undefined) {
      const both: ProjectRecord = {
        ...kept,
        starred_at: times.starred_at,
        archived_at: times.archived_at,
      };
      return both;
    }
    if (times.starred_at !== undefined) {
      const starred: ProjectRecord = {
        ...kept,
        starred_at: times.starred_at,
      };
      return starred;
    }
    if (times.archived_at !== undefined) {
      const archived: ProjectRecord = {
        ...kept,
        archived_at: times.archived_at,
      };
      return archived;
    }
    const bare: ProjectRecord = kept;
    return bare;
  };
  const projectChange = (
    kind: "project_star" | "project_unstar" | "project_archive" | "project_restore",
  ) =>
    registerExecutor(kind, (action, by, env) =>
      Effect.gen(function* () {
        const refused = kind === "project_archive" ? yield* projectArchiveRefusal(by) : null;
        if (refused !== null) {
          return failed(refused);
        }
        let unchanged = false;
        const done = yield* withProjectLock(
          action.project,
          Effect.gen(function* () {
            const project = yield* readProject(action.project);
            if (project === null) {
              return null;
            }
            unchanged =
              (kind === "project_star" && isString(project.starred_at)) ||
              (kind === "project_unstar" && !isString(project.starred_at));
            if (kind === "project_star") {
              return yield* writeProject({
                ...project,
                starred_at: project.starred_at ?? (yield* nowIso),
              });
            }
            if (kind === "project_unstar") {
              const unstarred = projectTimes(project, { archived_at: project.archived_at });
              return yield* writeProject(
                unchanged ? unstarred : { ...unstarred, unstarred_at: yield* nowIso },
              );
            }
            if (kind === "project_archive") {
              return yield* writeProject({
                ...project,
                archived_at: project.archived_at ?? (yield* nowIso),
              });
            }
            return yield* writeProject(projectTimes(project, { starred_at: project.starred_at }));
          }),
        );
        if (done === null) {
          return failed(`no Project ${action.project} here`);
        }
        if (kind === "project_archive" && (done.wake?.checkIn ?? "off") !== "off") {
          yield* scheduleChange(
            env,
            { ...by, requestId: `${by.requestId}:check-in-off` },
            { change: "remove", name: checkInName(done.id) },
          );
        }
        if (
          kind === "project_restore" &&
          done.wake?.checkIn !== undefined &&
          done.wake.checkIn !== "off"
        ) {
          yield* scheduleChange(
            env,
            { ...by, requestId: `${by.requestId}:check-in` },
            yield* checkInStart(env, done.id, done.wake.checkIn),
          );
        }
        if (kind === "project_archive") {
          yield* endManager(env, done.id).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(`${done.name}'s Manager was not ended`, cause),
            ),
          );
        }
        const said = {
          project_star: "starred",
          project_unstar: "unstarred",
          project_archive: "archived",
          project_restore: "restored",
        }[kind];
        const changed: ExecutionResult = {
          state: "applied",
          note: `${done.name} ${said}`,
          project: done.id,
          ...(kind === "project_star" && isString(done.starred_at) && { mark: done.starred_at }),
          ...(kind === "project_unstar" &&
            isString(done.unstarred_at) && { mark: done.unstarred_at }),
        };
        return unchanged ? { ...changed, unchanged: true as const } : changed;
      }),
    );
  projectChange("project_star");
  projectChange("project_unstar");
  projectChange("project_archive");
  projectChange("project_restore");
  registerExecutor("project_link_linear", (action, _by, env) =>
    Effect.gen(function* () {
      if ((yield* readProject(action.project)) === null) {
        return failed(`no Project ${action.project} here`);
      }
      const link = yield* linearProject(env, action.linear);
      if (Result.isFailure(link)) {
        return failed(`${link.failure.message}; nothing was linked. Fix: ${link.failure.fix}`);
      }
      const linked = link.success;
      const done = yield* withProjectLock(
        action.project,
        Effect.gen(function* () {
          const project = yield* readProject(action.project);
          return project === null
            ? null
            : {
                was: project.linear,
                now: yield* writeProject({ ...project, linear: linked }),
              };
        }),
      );
      if (done === null) {
        return failed(`no Project ${action.project} here`);
      }
      yield* learnClaims(env, linked.workspace);
      yield* claimHere(env, linked.workspace);
      const was =
        done.was === undefined || done.was.id === linked.id
          ? ""
          : `; it was "${done.was.name}", and its Tasks keep their Runs, history and issue links`;
      return {
        state: "applied" as const,
        note: `${done.now.name} is linked to Linear project "${linked.name}" in ${linked.workspace_name} (${linked.url})${was}`,
        project: done.now.id,
      };
    }),
  );
  const peerClient = (env: PluginEnv, name: string) =>
    connectPeer(env.stateDir, name, {
      as: "host",
      client: machineName(),
      stamp: env.hostStamp,
    });
  // WARNING: what every reachable peer knows is kept, so the earliest claim anywhere decides once it was seen.
  const learnClaims = (env: PluginEnv, workspace: string) =>
    Effect.gen(function* () {
      const index = yield* LinearIndex;
      const told = yield* Effect.forEach(
        yield* peersOf(env.stateDir),
        (peer) =>
          Effect.scoped(
            Effect.flatMap(peerClient(env, peer.name), (client) =>
              client.linearClaim({ workspace }),
            ),
          ).pipe(
            Effect.timeout(PEER_ASK),
            Effect.orElseSucceed(() => null),
          ),
        { concurrency: "unbounded" },
      );
      for (const claim of told) {
        if (claim !== null) {
          yield* index.claim({ workspace, ...claim });
        }
      }
    });
  const claimHere = (env: PluginEnv, workspace: string) =>
    Effect.gen(function* () {
      const installation = yield* hostInstallation(env.stateDir);
      if (installation === null) {
        return;
      }
      yield* (yield* LinearIndex).claim({
        workspace,
        installation,
        claimed_at: yield* nowIso,
      });
    });
  // WARNING: the Machine that first linked the workspace admits; when it cannot be reached nothing is admitted.
  const admitted = (env: PluginEnv, here: string, asked: LinearAdmission) =>
    Effect.gen(function* () {
      const index = yield* LinearIndex;
      yield* learnClaims(env, asked.workspace);
      if ((yield* index.authority(asked.workspace)) === null) {
        yield* claimHere(env, asked.workspace);
      }
      const decides = yield* index.authority(asked.workspace);
      const peers = yield* peersOf(env.stateDir);
      const nameOf = (installation: string) =>
        installation === here
          ? machineName()
          : Option.getOrElse(
              Option.map(
                Arr.findFirst(peers, (one) => one.installation === installation),
                (one) => one.name,
              ),
              () => installation,
            );
      const authority = Option.getOrUndefined(
        Arr.findFirst(peers, (one) => one.installation === decides?.installation),
      );
      const receipt =
        decides === null || decides.installation === here
          ? Option.some(yield* index.admit(asked))
          : authority === undefined
            ? Option.none()
            : yield* Effect.scoped(
                Effect.flatMap(peerClient(env, authority.name), (client) =>
                  client.linearAdmit(asked),
                ),
              ).pipe(Effect.timeout(PEER_ASK), Effect.option);
      return {
        receipt,
        decider: nameOf(decides?.installation ?? ""),
        nameOf,
      };
    });
  const IntakeAnswer = Schema.Struct({
    state: Schema.Literals(["applied", "failed"]),
    note: Schema.String,
    receipt: Schema.optionalKey(
      Schema.Struct({ installation: Schema.String, task: Schema.String }),
    ),
  });
  // WARNING: the Machine that first linked the workspace admits; when it cannot be reached nothing is queued.
  registerExecutor("linear_intake", (action, by, env) =>
    Effect.gen(function* () {
      const here = (yield* hostInstallation(env.stateDir)) ?? "";
      const distinct = action.distinct === true;
      const refused = (note: string) => ({ state: "failed" as const, note });
      const answer = yield* once(
        env.stateDir,
        {
          operation: "linear_intake",
          request: by.requestId,
          ...by,
          asked: {
            issue: action.issue,
            project: action.project ?? null,
            distinct,
          },
          result: IntakeAnswer,
          // WARNING: a pending or refused intake is no answer, so the same request is asked again.
          settles: (kept) => kept.state === "applied",
        },
        Effect.gen(function* () {
          const resolved = yield* linearCredentials(env).pipe(
            Effect.flatMap((creds) => resolveLinearIssue(creds, action.issue)),
            Effect.result,
          );
          if (Result.isFailure(resolved)) {
            return refused(
              `${resolved.failure.message}; nothing was taken in. Fix: ${resolved.failure.fix}`,
            );
          }
          const issue = resolved.success;
          const project = action.project === undefined ? null : yield* readProject(action.project);
          if (action.project !== undefined && (project === null || isArchived(project))) {
            return refused(`no Project ${action.project} here, or it is archived`);
          }
          const candidate = yield* newQueuedTask({
            instruction: `${issue.identifier} ${issue.title}\n${issue.url}`,
            label: `${issue.identifier} ${issue.title}`,
            cwd: env.cwd,
          });
          const asked = {
            workspace: issue.workspace,
            issue: issue.id,
            identifier: issue.identifier,
            installation: here,
            task: candidate.id,
            intent: `${here}:${by.requestId}`,
            distinct,
          };
          const { receipt, decider, nameOf } = yield* admitted(env, here, asked);
          if (Option.isNone(receipt)) {
            return refused(
              `pending: ${decider} decides which Task ${issue.identifier} opens and could not be reached, so nothing was queued; ask again once it is back`,
            );
          }
          const owner = {
            installation: receipt.value.installation,
            task: receipt.value.task,
          };
          if (owner.installation !== here) {
            return {
              state: "applied" as const,
              note: `${issue.identifier} is already Task ${owner.task} on ${nameOf(owner.installation)}, so that Task opens; to take it in here as a separate Task, ask again with distinct`,
              receipt: owner,
            };
          }
          const link = {
            workspace: issue.workspace,
            issue: issue.id,
            identifier: issue.identifier,
            url: issue.url,
          };
          // WARNING: written only once the receipt is this Machine's, so a lost reply is mended by asking again.
          const kept = yield* withTaskLock(
            owner.task,
            Effect.gen(function* () {
              const existing = yield* readTask(owner.task);
              if (existing !== null) {
                return existing;
              }
              const linked = { ...candidate, id: owner.task, linear: link };
              const queued =
                issue.project == null ? linked : { ...linked, linear_project: issue.project };
              return yield* writeTask(
                project === null
                  ? queued
                  : {
                      ...queued,
                      project: { installation: here, id: project.id },
                    },
              );
            }),
          );
          const elsewhere =
            kept.project?.id === project?.id ? "" : `, in ${kept.project?.id ?? "no Project"}`;
          return {
            state: "applied" as const,
            note: receipt.value.made
              ? `${issue.identifier} is taken in as ${distinct ? "a separate " : ""}Task ${owner.task}`
              : `${issue.identifier} is already Task ${owner.task}${elsewhere}, so that Task opens`,
            receipt: owner,
          };
        }),
      );
      if (answer.receipt === undefined) {
        return failed(answer.note);
      }
      return answer.receipt.installation === here
        ? { ...answer, task: answer.receipt.task }
        : answer;
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  registerExecutor("issue_intake", (action, by, env) =>
    Effect.gen(function* () {
      const here = (yield* hostInstallation(env.stateDir)) ?? "";
      const distinct = action.distinct === true;
      const refused = (note: string) => ({ state: "failed" as const, note });
      const answer = yield* once(
        env.stateDir,
        {
          operation: "issue_intake",
          request: by.requestId,
          ...by,
          asked: {
            issue: action.issue,
            project: action.project ?? null,
            distinct,
          },
          result: IntakeAnswer,
          settles: (kept) => kept.state === "applied",
        },
        Effect.gen(function* () {
          const project = action.project === undefined ? null : yield* readProject(action.project);
          if (action.project !== undefined && (project === null || isArchived(project))) {
            return refused(`no Project ${action.project} here, or it is archived`);
          }
          const named = parseIssue(action.issue, project?.repository);
          if ("error" in named) {
            return refused(named.error);
          }
          const read = yield* readIssues(env, named.repository, [named.number]);
          const issue = read.ok ? read.issues[0] : undefined;
          if (issue === undefined) {
            return refused(
              `${named.repository}${issueKey(named.number)} could not be read${read.ok ? "" : `: ${read.reason}`}; nothing was taken in`,
            );
          }
          const ref = issueKey(named.number);
          const candidate = yield* newQueuedTask({
            instruction: `${named.repository}${ref} ${issue.title}\n${issue.url}`,
            label: `${ref} ${issue.title}`,
            cwd: env.cwd,
          });
          const receipt = yield* LinearIndex.use((index) =>
            index.admit({
              workspace: named.repository,
              issue: ref,
              identifier: `${named.repository}${ref}`,
              installation: here,
              task: candidate.id,
              intent: `${here}:${by.requestId}`,
              distinct,
            }),
          );
          const kept = yield* withTaskLock(
            receipt.task,
            Effect.gen(function* () {
              const existing = yield* readTask(receipt.task);
              if (existing !== null) {
                return existing;
              }
              const queued = { ...candidate, id: receipt.task };
              return yield* writeTask(
                project === null
                  ? queued
                  : {
                      ...queued,
                      project: { installation: here, id: project.id },
                    },
              );
            }),
          );
          const elsewhere =
            kept.project?.id === project?.id ? "" : `, in ${kept.project?.id ?? "no Project"}`;
          return {
            state: "applied" as const,
            note: receipt.made
              ? `${named.repository}${ref} is taken in as ${distinct ? "a separate " : ""}Task ${receipt.task}`
              : `${named.repository}${ref} is already Task ${receipt.task}${elsewhere}, so that Task opens`,
            receipt: {
              installation: receipt.installation,
              task: receipt.task,
            },
          };
        }),
      );
      return answer.receipt === undefined
        ? failed(answer.note)
        : { ...answer, task: answer.receipt.task };
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  // WARNING: the journal, then the reservation, then Linear: a lost reply or a restart finds the same issue id again.
  registerExecutor("linear_publish", (action, by, env) =>
    Effect.gen(function* () {
      const here = (yield* hostInstallation(env.stateDir)) ?? "";
      const refused = (note: string) => ({ state: "failed" as const, note });
      const answer = yield* once(
        env.stateDir,
        {
          operation: "linear_publish",
          request: by.requestId,
          ...by,
          asked: {
            task: action.task,
            team: action.team,
            title: action.title ?? null,
            description: action.description ?? null,
          },
          result: IntakeAnswer,
          // WARNING: a pending or refused publication is no answer, so the same request carries on when asked again.
          settles: (kept) => kept.state === "applied",
        },
        withTaskLock(
          action.task,
          Effect.gen(function* () {
            const task = yield* readTask(action.task);
            if (task === null) {
              return refused(`no Task ${action.task} here`);
            }
            const index = yield* LinearIndex;
            const kept = yield* index.publication(task.id);
            if (task.linear !== undefined && kept?.issue !== task.linear.issue) {
              return refused(
                `Task ${task.id} is already linked to Linear issue ${task.linear.identifier}, so it is not published again`,
              );
            }
            const redirected = (journal: { readonly team_key: string }) =>
              refused(
                `Task ${task.id} is published to Linear team ${journal.team_key}, and a publication cannot be redirected; ask again with ${journal.team_key}`,
              );
            const owner = { installation: here, task: task.id };
            if (kept !== null && kept.linked !== null && task.linear !== undefined) {
              const asked = Str.toUpperCase(Str.trim(action.team));
              return asked === kept.team_key || action.team === kept.team
                ? {
                    state: "applied" as const,
                    note: `Task ${task.id} is published as ${kept.linked.identifier} (${kept.linked.url})`,
                    receipt: owner,
                  }
                : redirected(kept);
            }
            const resolved = yield* linearCredentials(env).pipe(
              Effect.flatMap((creds) =>
                Effect.map(resolveLinearTeam(creds, action.team), (team) => ({
                  creds,
                  team,
                })),
              ),
              Effect.result,
            );
            if (Result.isFailure(resolved)) {
              return refused(
                `${resolved.failure.message}; nothing was published. Fix: ${resolved.failure.fix}`,
              );
            }
            const { creds, team } = resolved.success;
            if (kept !== null && kept.team !== team.id) {
              return redirected(kept);
            }
            if (
              kept !== null &&
              (kept.workspace !== team.workspace || kept.viewer !== team.viewer)
            ) {
              return refused(
                `the API key on this Machine is now for Linear workspace "${team.workspace_name}"${kept.workspace === team.workspace ? " as another user" : ""}, but Task ${task.id}'s publication started in "${kept.workspace_name}" with another key, so nothing was sent. Fix: put back the key it started with`,
              );
            }
            const where =
              task.project === undefined || task.project === null
                ? null
                : yield* projectAt(env, task.project);
            if (where === "unavailable") {
              return refused(
                `pending: the Machine that keeps Task ${task.id}'s Project could not be reached, so nothing was sent to Linear; ask again once it is back`,
              );
            }
            const linked = where?.project.linear;
            const journal =
              kept ??
              (yield* index.publish({
                task: task.id,
                intent: `${here}:${by.requestId}`,
                workspace: team.workspace,
                workspace_name: team.workspace_name,
                viewer: team.viewer,
                team: team.id,
                team_key: team.key,
                issue: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
                project: linked?.workspace === team.workspace ? linked.id : null,
                title: action.title ?? task.label,
                description: action.description ?? task.instruction ?? "",
                started_at: yield* nowIso,
                linked: null,
              }));
            const reserved = yield* admitted(env, here, {
              workspace: journal.workspace,
              issue: journal.issue,
              identifier: "",
              installation: here,
              task: task.id,
              intent: journal.intent,
              distinct: false,
            });
            if (Option.isNone(reserved.receipt)) {
              return refused(
                `pending: ${reserved.decider} decides for this Linear workspace and could not be reached, so nothing was sent to Linear; ask again once it is back`,
              );
            }
            if (
              reserved.receipt.value.installation !== here ||
              reserved.receipt.value.task !== task.id
            ) {
              return refused(
                `the issue id ${journal.issue} is reserved for another Task, so nothing was sent`,
              );
            }
            const back = yield* readBackIssue(creds, journal.issue).pipe(Effect.result);
            if (Result.isFailure(back)) {
              return refused(
                `pending: ${back.failure.message}; whether Linear has the issue is not known yet, so nothing is linked. Fix: ${back.failure.fix}`,
              );
            }
            const made =
              back.success.issue === null
                ? yield* createLinearIssue(creds, {
                    id: journal.issue,
                    team: journal.team,
                    title: journal.title,
                    description: journal.description,
                    project: journal.project,
                  }).pipe(Effect.result)
                : Result.succeed(back.success.issue);
            if (Result.isFailure(made)) {
              return refused(
                `pending: ${made.failure.message}; whether Linear made the issue is not known yet, so nothing is linked. Fix: ${made.failure.fix}; asking again reads the issue back by the id Collie chose before anything is created`,
              );
            }
            const issue = made.success;
            if (issue.team !== journal.team) {
              return refused(
                `Linear has ${issue.identifier} under the id reserved for Task ${task.id}, but in another team, so it is not linked`,
              );
            }
            yield* writeTask({
              ...task,
              linear: {
                workspace: journal.workspace,
                issue: issue.id,
                identifier: issue.identifier,
                url: issue.url,
              },
            });
            yield* index.publish({
              ...journal,
              linked: {
                identifier: issue.identifier,
                url: issue.url,
                at: yield* nowIso,
              },
            });
            return {
              state: "applied" as const,
              note: `Task ${task.id} is published as ${issue.identifier} (${issue.url})`,
              receipt: owner,
            };
          }),
        ),
      );
      return answer.state === "applied" ? { ...answer, task: action.task } : failed(answer.note);
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  // WARNING: only what a reader of the issue acts on goes out; correspondence and drafts stay on the Task.
  type Sourced = Result.Result<
    { readonly kind: LinearProgress["kind"]; readonly key: string },
    string
  >;
  const notSource = (why: string) => {
    const out: Sourced = Result.fail(why);
    return out;
  };
  const sourced = (kind: LinearProgress["kind"], key: string) => {
    const out: Sourced = Result.succeed({ kind, key });
    return out;
  };
  const progressKey = (event: string) =>
    Str.startsWith("run-")(event) ? `${event}:merged` : event;
  const progressSource = (env: PluginEnv, task: string, event: string) =>
    Effect.gen(function* () {
      const posts = yield* TaskContext.use((context) => context.posts(task, 10_000, null));
      if (Str.startsWith("run-")(event)) {
        if (!Arr.some(posts, (post) => post.id === `run:${event}`)) {
          return notSource(
            `Run ${event} is not Task ${task}'s, so it says nothing of its delivery`,
          );
        }
        const merged = latest(
          yield* readDispositions(runDir(env.stateDir, event)).pipe(Effect.orElseSucceed(() => [])),
        );
        return merged !== null && merged.kind === "merged"
          ? sourced("delivered", progressKey(event))
          : notSource(
              `Run ${event} has no merge recorded, so its delivery is not verified; record it with \`run disposition --as merged\` first`,
            );
      }
      const post = Option.getOrUndefined(Arr.findFirst(posts, (one) => one.id === event));
      if (post === undefined) {
        return notSource(`no post ${event} on Task ${task}`);
      }
      const kind = PROGRESS_KINDS.get(post.kind);
      if (kind === undefined) {
        return notSource(
          `${event} is a ${post.kind} post, which is correspondence on the Task and never goes to Linear; only decisions, blockers and verified deliveries do`,
        );
      }
      const resolved = Arr.some(
        posts,
        (one) => one.kind === "resolution" && new Set(one.about).has(event),
      );
      return kind === "blocker" && resolved
        ? notSource(
            `${event} is already resolved, so it blocks nothing; send its resolution instead`,
          )
        : sourced(kind, event);
    });
  const ProgressAnswer = Schema.Struct({
    state: Schema.Literals(["applied", "failed"]),
    note: Schema.String,
  });
  const shown = (progress: LinearProgress) =>
    `${progress.identifier} shows this ${progress.kind === "delivered" ? "delivery" : progress.kind} (${progress.linked?.url ?? ""})`;
  // WARNING: the journal before Linear, and a read-back by the comment id before every create, so an event is one comment.
  registerExecutor("linear_progress", (action, by, env) =>
    Effect.gen(function* () {
      const here = (yield* hostInstallation(env.stateDir)) ?? "";
      const refused = (note: string) => ({ state: "failed" as const, note });
      const answer = yield* once(
        env.stateDir,
        {
          operation: "linear_progress",
          request: by.requestId,
          ...by,
          asked: {
            task: action.task,
            event: action.event,
            text: action.text,
          },
          result: ProgressAnswer,
          // WARNING: an update not yet on the issue is no answer, so the same request carries on when asked again.
          settles: (kept) => kept.state === "applied",
        },
        withTaskLock(
          action.task,
          Effect.gen(function* () {
            const task = yield* readTask(action.task);
            if (task === null) {
              return refused(`no Task ${action.task} here`);
            }
            const link = task.linear;
            if (link === undefined) {
              return refused(
                `Task ${task.id} is linked to no Linear issue, so nothing was sent; publish it or take its issue in first`,
              );
            }
            const leaks = leaksIn(action.text);
            if (leaks.length > 0) {
              return refused(refusal(leaks));
            }
            const index = yield* LinearIndex;
            const kept = yield* index.progress(link.issue, progressKey(action.event));
            if (kept !== null && kept.text !== action.text) {
              return refused(
                `${action.event} already goes to ${link.identifier} in other words, and one event is one update; ask again with the words it was first given`,
              );
            }
            // WARNING: a replay of an update already on the issue answers as it did, whatever became of its source since.
            if (kept !== null && kept.state === "linked") {
              return { state: "applied" as const, note: shown(kept) };
            }
            const source = yield* progressSource(env, task.id, action.event);
            if (Result.isFailure(source)) {
              return refused(source.failure);
            }
            const { kind, key } = source.success;
            const journal =
              kept ??
              (yield* index.note({
                task: task.id,
                workspace: link.workspace,
                issue: link.issue,
                identifier: link.identifier,
                event: key,
                kind,
                text: action.text,
                comment: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
                intent: `${here}:${by.requestId}`,
                viewer: null,
                state: "failed",
                attempted: false,
                failure: null,
                linked: null,
                at: yield* nowIso,
              }));
            const stopped = (
              from: LinearProgress,
              state: "failed" | "pending",
              failure: { readonly message: string; readonly fix: string },
            ) =>
              Effect.as(
                index.note({
                  ...from,
                  state,
                  failure: { message: failure.message, fix: failure.fix },
                }),
                refused(
                  state === "pending"
                    ? `pending: ${failure.message}; whether ${link.identifier} has this update is not known yet, and asking again reads it back by its id before anything is sent. Fix: ${failure.fix}`
                    : `${failure.message}; nothing was sent to ${link.identifier}. Fix: ${failure.fix}`,
                ),
              );
            const unknown = journal.attempted ? "pending" : "failed";
            const creds = yield* linearCredentials(env).pipe(Effect.result);
            if (Result.isFailure(creds)) {
              return yield* stopped(journal, unknown, creds.failure);
            }
            const back = yield* readBackComment(creds.success, journal.comment).pipe(Effect.result);
            if (Result.isFailure(back)) {
              return yield* stopped(journal, unknown, back.failure);
            }
            const seen = back.success;
            if (seen.workspace !== link.workspace) {
              return yield* stopped(journal, unknown, {
                message: `the API key on this Machine is for Linear workspace "${seen.workspace_name}", not the one ${link.identifier} is in`,
                fix: "put back a key for the issue's workspace",
              });
            }
            if (journal.viewer !== null && seen.viewer !== journal.viewer) {
              return yield* stopped(journal, unknown, {
                message:
                  "the API key on this Machine is for another Linear user than the one this update started with",
                fix: "put back the key it started with",
              });
            }
            const sending = { ...journal, viewer: seen.viewer };
            const made =
              seen.comment === null
                ? yield* index
                    .note({
                      ...sending,
                      attempted: true,
                      state: "pending",
                      failure: null,
                    })
                    .pipe(
                      Effect.andThen(
                        createLinearComment(creds.success, {
                          id: journal.comment,
                          issue: link.issue,
                          body: journal.text,
                        }),
                      ),
                      Effect.result,
                    )
                : Result.succeed(seen.comment);
            if (Result.isFailure(made)) {
              // WARNING: a refusal after a read-back that found nothing proves Linear holds nothing for this event.
              return made.failure.refused === true
                ? yield* stopped({ ...sending, attempted: false }, "failed", made.failure)
                : yield* stopped({ ...sending, attempted: true }, "pending", made.failure);
            }
            if (made.success.issue !== link.issue) {
              return yield* stopped({ ...sending, attempted: true }, "pending", {
                message: `Linear has a comment under the id kept for ${action.event}, but not on ${link.identifier}`,
                fix: "look at that comment in Linear; nothing more is sent for this event until it is on the issue",
              });
            }
            const linked = yield* index.note({
              ...sending,
              attempted: true,
              state: "linked",
              failure: null,
              linked: { url: made.success.url, at: yield* nowIso },
            });
            return { state: "applied" as const, note: shown(linked) };
          }),
        ),
      );
      return answer.state === "applied" ? { ...answer, task: action.task } : failed(answer.note);
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  registerExecutor("project_unlink_linear", (action) =>
    Effect.gen(function* () {
      const done = yield* withProjectLock(
        action.project,
        Effect.gen(function* () {
          const project = yield* readProject(action.project);
          if (project === null) {
            return null;
          }
          const { linear, ...unlinked } = project;
          yield* writeProject(unlinked);
          return { name: project.name, was: linear };
        }),
      );
      if (done === null) {
        return failed(`no Project ${action.project} here`);
      }
      return {
        state: "applied" as const,
        note:
          done.was === undefined
            ? `${done.name} was linked to no Linear project`
            : `${done.name} is no longer linked to Linear project "${done.was.name}"; its Tasks keep their issue links`,
        project: action.project,
      };
    }),
  );
  // WARNING: a request answered once answers the same again, so a retry after a move nobody saw cannot move it back.
  registerExecutor("task_file", (action, by, env) =>
    Effect.gen(function* () {
      if (action.filings.length === 0) {
        return failed("task_file needs at least one Task");
      }
      const installation = yield* hostInstallation(env.stateDir);
      const fileAll = (settled: ReadonlyArray<Filing>) =>
        Effect.gen(function* () {
          const filed: Array<Filing> = [];
          for (const [at, entry] of action.filings.entries()) {
            // WARNING: an answer is kept by its entry's place in the batch, since one Task may be filed twice.
            const done = settled[at];
            if (done !== undefined && done.result !== "unavailable") {
              filed.push(done);
              continue;
            }
            const missing = {
              task: entry.task,
              result: "missing" as const,
              membership: { project: null, seq: 0 },
            };
            if (entry.installation !== undefined && entry.installation !== installation) {
              filed.push(missing);
              continue;
            }
            const where = entry.project === undefined ? null : yield* projectAt(env, entry.project);
            if (where === "unavailable") {
              filed.push({ ...missing, result: "unavailable" });
              continue;
            }
            if (entry.project !== undefined && where === null) {
              filed.push(missing);
              continue;
            }
            if (where !== null && isArchived(where.project)) {
              filed.push({ ...missing, result: "archived" });
              continue;
            }
            filed.push(
              yield* fileTask({
                id: entry.task,
                project:
                  where === null
                    ? null
                    : {
                        installation: where.installation,
                        id: where.project.id,
                      },
                expected: entry.expected,
              }),
            );
          }
          return { filed };
        });
      const landed = yield* once(
        env.stateDir,
        {
          operation: "task_file",
          request: by.requestId,
          ...by,
          asked: action,
          result: Schema.Struct({ filed: Schema.Array(FilingSchema) }),
          settles: (answer) => !Arr.some(answer.filed, (one) => one.result === "unavailable"),
          more: (kept) => fileAll(kept.filed),
        },
        fileAll([]),
      ).pipe(Effect.catchTag("RequestConflict", (conflict) => Effect.succeed(conflict)));
      if (Schema.is(RequestConflict)(landed)) {
        return failed(landed.reason);
      }
      const said = Arr.join(
        Arr.flatMap(
          ["filed", "already", "stale", "archived", "missing", "unavailable"] as const,
          (result) => {
            const count = Arr.filter(landed.filed, (one) => one.result === result).length;
            return count === 0 ? [] : [`${count} ${result}`];
          },
        ),
        ", ",
      );
      const any = Arr.some(
        landed.filed,
        (one) => one.result === "filed" || one.result === "already",
      );
      return {
        state: any ? ("applied" as const) : ("failed" as const),
        note: said,
        filed: landed.filed,
      };
    }),
  );
  const followChange = (kind: "task_follow" | "task_unfollow") =>
    registerExecutor(kind, (action, by) =>
      Effect.gen(function* () {
        const done =
          kind === "task_follow"
            ? yield* followTask(action.task, actorName(by))
            : yield* unfollowTask(action.task);
        if (done === null) {
          return failed(`no Task ${action.task} here`);
        }
        return {
          state: "applied" as const,
          note: `${done.label} ${kind === "task_follow" ? "followed" : "unfollowed"}`,
          task: done.id,
        };
      }),
    );
  followChange("task_follow");
  followChange("task_unfollow");
  const taskMissing = (task: string) => `no Task ${task} on this Machine`;
  registerExecutor("criterion_tick", (action, by, env) =>
    Effect.gen(function* () {
      const { task, ticket, criterion, ticked } = action;
      const key = criterionKey(criterion);
      if (Str.trim(ticket) === "" || key === "") {
        return failed("a criterion tick needs a ticket and criterion words");
      }
      if ((yield* readTask(task)) === null) {
        return failed(taskMissing(task));
      }
      const applied = yield* once(
        env.stateDir,
        {
          ...by,
          operation: action.kind,
          request: by.requestId,
          asked: { task, ticket, criterion, ticked },
          result: Schema.Boolean,
        },
        Effect.gen(function* () {
          const { current } = yield* contextOf(task);
          const tickets = yield* checklistTickets(env.stateDir, task, current);
          if (
            tickets === null ||
            !Arr.some(
              tickets,
              (item) =>
                item.id === ticket &&
                Arr.some(item.criteria, (words) => criterionKey(words) === key),
            )
          ) {
            return false;
          }
          const at = yield* nowIso;
          yield* TaskContext.use((context) =>
            context.tick({
              task,
              ticket,
              criterion,
              key,
              request: by.requestId,
              ticked: ticked ? 1 : 0,
              name: whoActed(actorOf(by, by.requestId)),
              origin: by.origin,
              at,
            }),
          );
          return true;
        }),
      );
      return applied
        ? { state: "applied" as const, task }
        : failed(`ticket ${ticket} has no current acceptance criterion with those words`);
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  registerExecutor("task_archive", (action, by) =>
    Effect.gen(function* () {
      const rows = yield* CardRows;
      const drawn = yield* rows.drawn;
      const refused = yield* archiveRefusal(by, action.task);
      if (refused !== null) {
        return failed(refused);
      }
      const archived = rows
        .archiveOf([action.task])
        .pipe(Effect.map((read) => read.get(action.task)?.archived != null));
      if (yield* archived) {
        return {
          state: "applied" as const,
          note: `${action.task} is already archived`,
          task: action.task,
        };
      }
      const queued = Option.getOrElse(
        Option.map(Option.fromNullishOr(yield* readTask(action.task)), isQueued),
        () => false,
      );
      if (drawn === null && !queued) {
        return failed(
          `the board has not drawn ${action.task} since this host started; nothing was archived. Try again once it has.`,
        );
      }
      yield* rows.write(
        [],
        [],
        [
          {
            task: action.task,
            at: yield* Clock.currentTimeMillis,
            ...(drawn !== null && drawn),
            by: "hand",
          },
        ],
      );
      if (!(yield* archived)) {
        return failed(
          drawn === null || (yield* rows.agentTurns) === drawn.turns
            ? `${action.task} changed since the board last drew it; nothing was archived. Try again once the board shows it Finished.`
            : `an agent on this Machine changed state since the board last drew ${action.task}; nothing was archived. Try again once the board redraws.`,
        );
      }
      return {
        state: "applied" as const,
        note: `${action.task} archived`,
        task: action.task,
      };
    }),
  );
  registerExecutor("task_restore", (action) =>
    Effect.gen(function* () {
      const task = yield* readTask(action.task);
      if (task === null) {
        return failed(taskMissing(action.task));
      }
      const rows = yield* CardRows;
      if ((yield* rows.archiveOf([task.id])).get(task.id)?.archived == null) {
        return {
          state: "applied" as const,
          note: `${task.label} is not archived`,
          task: task.id,
        };
      }
      yield* rows.revive([task.id]);
      return {
        state: "applied" as const,
        note: `${task.label} restored`,
        task: task.id,
      };
    }),
  );
  registerExecutor("task_chat", (action, by, env) =>
    Effect.gen(function* () {
      if ((yield* readTask(action.task)) === null) {
        return failed(taskMissing(action.task));
      }
      const where = yield* taskChatWhere(env, action.workspace);
      if (where !== null && "error" in where) {
        return failed(where.error);
      }
      const { kind: _kind, ...asked } = action;
      const opened = yield* once(
        env.stateDir,
        {
          operation: "task_chat",
          request: by.requestId,
          ...by,
          asked,
          result: TaskChatOpened,
        },
        openTaskChat(env, action.task, where).pipe(
          Effect.tap((chat) =>
            action.text === undefined
              ? Effect.void
              : promptTaskChat(new Herdr(env), chat.terminal, action.text, by),
          ),
        ),
      );
      return {
        state: "applied" as const,
        note: `${opened.terminal}; attach with ${opened.attach}`,
        task: action.task,
        chat: opened,
      };
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  registerExecutor("manager_open", (action, by, env) =>
    Effect.gen(function* () {
      const project = yield* readProject(action.project);
      if (project === null) {
        return failed(`no Project ${action.project} here`);
      }
      if (isArchived(project)) {
        return failed(`${project.name} is archived, so it has no Manager; restore it first`);
      }
      const opened = yield* once(
        env.stateDir,
        {
          operation: "manager_open",
          request: by.requestId,
          ...by,
          asked: { project: action.project },
          result: ManagerOpened,
        },
        openManager(env, project),
      );
      return {
        state: "applied" as const,
        note: `${opened.terminal}; attach with ${opened.attach}; its grants are ${grantsLine(project)}`,
        project: action.project,
        manager: opened,
        grants: answeredGrants(project),
      };
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  registerExecutor("manager_set", (action, by, env) =>
    Effect.gen(function* () {
      const problems = Arr.filter(
        [
          ...(action.agent === undefined ? [] : [fallbackProblem(action.agent)]),
          ...Arr.map(action.fallbacks ?? [], fallbackProblem),
        ],
        (one) => one !== null,
      );
      if (problems.length > 0) {
        return failed(`${Arr.join(problems, "; ")}; the Manager's agent was not changed`);
      }
      const granting = Rec.toEntries(action.grants ?? {});
      const locked = Arr.filter(granting, ([kind]) => Arr.contains(LOCKED_GRANTS, kind));
      if (locked.length > 0) {
        return failed(
          `${Arr.join(
            Arr.map(locked, ([kind]) => kind),
            ", ",
          )} is always the human's: no grant lets a Manager merge into the default branch, release or stage. Nothing was changed`,
        );
      }
      const widened = Arr.filter(granting, ([, grant]) => grant === "own");
      if (widened.length > 0 && !speaksForHuman(by)) {
        return failed(
          `only the human, or chat carrying their words, sets a Manager grant to own (${Arr.join(
            Arr.map(widened, ([kind]) => kind),
            ", ",
          )}): an agent that could widen its own grants would authorise itself. Ask the human; setting one to ask is open to anyone. Nothing was changed`,
        );
      }
      if (action.release === "automatic" && !speaksForHuman(by)) {
        return failed(
          "only the human, or chat carrying their words, sets a Project's Release policy to automatic: an agent that could turn on automatic release would publish to the default branch and tag without a human. Ask the human; setting it to manual is open to anyone. Nothing was changed",
        );
      }
      const changed = yield* withProjectLock(
        action.project,
        Effect.gen(function* () {
          const project = yield* readProject(action.project);
          if (project === null) {
            return null;
          }
          const { manager: was, wake: woke, ...rest } = project;
          const policy = wakePolicyOf(woke ?? {}, action);
          const granted: ProjectRecord =
            action.grants === undefined
              ? rest
              : { ...rest, grants: { ...rest.grants, ...action.grants } };
          const released: ProjectRecord =
            action.release === undefined ? granted : { ...granted, release: action.release };
          const kept: ProjectRecord =
            Struct.keys(policy).length === 0 ? released : { ...released, wake: policy };
          let asked: ManagerOverride = action.default === true ? {} : (was ?? {});
          if (action.agent !== undefined) {
            asked = { ...asked, agent: action.agent };
          }
          if (action.effort === null) {
            const { effort: _, ...left } = asked;
            asked = left;
          } else if (action.effort !== undefined) {
            asked = { ...asked, effort: action.effort };
          }
          if (action.fallbacks !== undefined) {
            asked = { ...asked, fallbacks: action.fallbacks };
          }
          const written = yield* writeProject(
            Struct.keys(asked).length === 0 ? kept : { ...kept, manager: asked },
          );
          return {
            written,
            was: woke ?? {},
            override: was,
            grants: project.grants,
          };
        }),
      );
      if (changed === null) {
        return failed(`no Project ${action.project} here`);
      }
      const done = changed.written;
      const checkIn = done.wake?.checkIn ?? "off";
      if ((changed.was.checkIn ?? "off") !== checkIn || action.wake?.checkIn !== undefined) {
        const moved = yield* checkInMoved(env, by, done.id, changed.was.checkIn, checkIn);
        if (moved !== null) {
          yield* withProjectLock(
            done.id,
            Effect.gen(function* () {
              const latest = yield* readProject(done.id);
              if (latest === null) {
                return;
              }
              const { checkIn: _dropped, ...restWake } = latest.wake ?? {};
              const restoredWake: WakePolicy =
                changed.was.checkIn === undefined
                  ? restWake
                  : { ...restWake, checkIn: changed.was.checkIn };
              const { wake: _w, ...restProject } = latest;
              yield* writeProject(
                Struct.keys(restWake).length === 0 && changed.was.checkIn === undefined
                  ? restProject
                  : { ...restProject, wake: restoredWake },
              );
            }),
          );
          return failed(moved);
        }
      }
      if (changed.was.paused === true && done.wake?.paused !== true) {
        yield* wakeManager(env, done.id, "resume");
      }
      if (stringifyJson(changed.override ?? {}) !== stringifyJson(done.manager ?? {})) {
        yield* rotateManager(env, done.id, "setting");
      }
      const grants = grantsLine(done);
      if (
        stringifyJson(grantsLine({ grants: changed.grants })) !== stringifyJson(grants) &&
        (yield* new Herdr(env).manager(done.id).pipe(Effect.orElseSucceed(() => undefined))) !==
          undefined
      ) {
        yield* wakeManager(
          env,
          done.id,
          "tell",
          `${done.name}'s Manager grants are now ${grants}.`,
        );
      }
      return {
        state: "applied" as const,
        note:
          (done.manager === undefined
            ? `${done.name}'s Manager runs on the manager settings`
            : `${done.name}'s Manager is overridden: ${stringifyJson(done.manager)}`) +
          `; it wakes by ${stringifyJson(done.wake ?? {})}; its grants are ${grants}; release policy is ${releasePolicyOf(done)}`,
        project: done.id,
        grants: answeredGrants(done),
      };
    }),
  );
  const checkInMoved = (
    env: PluginEnv,
    by: Actor,
    project: string,
    was: WakePolicy["checkIn"],
    now: NonNullable<WakePolicy["checkIn"]>,
  ) =>
    Effect.gen(function* () {
      if (was !== undefined && was !== "off") {
        const removed = yield* scheduleChange(
          env,
          { ...by, requestId: `${by.requestId}:check-in-off` },
          { change: "remove", name: checkInName(project) },
        );
        if (
          removed.state === "failed" &&
          !(removed.note !== undefined && /no schedule|not found/i.test(removed.note))
        ) {
          return removed.note ?? "the check-in was not removed";
        }
      }
      if (now === "off") {
        return null;
      }
      const added = yield* scheduleChange(
        env,
        { ...by, requestId: `${by.requestId}:check-in` },
        yield* checkInStart(env, project, now),
      );
      return added.state === "failed" ? (added.note ?? "the check-in was not added") : null;
    });
  registerExecutor("manager_tell", (action, _by, env) =>
    Effect.gen(function* () {
      const project = yield* readProject(action.project);
      if (project === null) {
        return failed(`no Project ${action.project} here`);
      }
      const outcome = yield* wakeManagerDetailed(env, project.id, "tell", action.words);
      if (outcome === "woke") {
        return {
          state: "applied" as const,
          note: `${project.name}'s Manager was told`,
          project: project.id,
        };
      }
      return failed(
        outcome === "paused"
          ? `${project.name}'s Manager is paused; resume it to tell it`
          : outcome === "out_of_usage"
            ? `${project.name}'s Manager is waiting on usage (past_usage is set to Ask me); grant past_usage or wait for usage to reset`
            : `${project.name}'s Manager was not told (${outcome})`,
      );
    }),
  );
  registerExecutor("manager_undo", (action, by, env) =>
    undoLock(action.project).withPermits(1)(
      Effect.gen(function* () {
        const entry = yield* logEntry(action.project, action.entry);
        if (entry === null) {
          return failed(`no entry ${action.entry} in ${action.project}'s Manager log`);
        }
        const pending = yield* logPendingUndo(action.project, entry.id);
        if (pending === null && entry.undone !== undefined) {
          return failed(
            `${entry.id} was already undone by ${entry.undone.by} at ${entry.undone.at}`,
          );
        }
        if (entry.undo === undefined) {
          return failed(
            `${entry.id} cannot be undone: Collie has no inverse of ${entry.act?.kind ?? entry.kind} that it carried out`,
          );
        }
        let undone: ManagerUndone;
        if (pending !== null) {
          undone = pending.undone;
        } else {
          const inverse = Option.getOrUndefined(decodeLoggedAction(entry.undo.action));
          if (inverse === undefined) {
            return failed(`${entry.id}'s undo is not an act this Collie knows`);
          }
          const here = yield* hostInstallation(env.stateDir);
          const outcome =
            entry.ran === undefined || entry.ran === here
              ? yield* applyInverse(env, inverse, entry.undo.expect, by)
              : yield* inverseOn(env, entry.ran, inverse, entry.undo.expect, by);
          if (outcome.state !== "applied") {
            return failed(
              `${entry.undo.label} did not apply, so ${entry.id} stands: ${outcome.note ?? outcome.state}`,
            );
          }
          const receipt = {
            request: by.requestId,
            state: outcome.state,
            note: outcome.note ?? "",
            ...(outcome.run !== undefined && { run: outcome.run }),
          };
          undone = { at: yield* nowIso, by: actorName(by), receipt };
        }
        const { undo } = entry;
        yield* Effect.gen(function* () {
          if (entry.undone === undefined) {
            yield* logReplace(action.project, { ...entry, undone });
          }
          yield* tellManager(
            env,
            action.project,
            `undo-${entry.id}`,
            entry.run ?? entry.task ?? "",
            `${undone.by} undid ${entry.id} (${entry.act?.kind ?? entry.kind}) with ${undo.label}: ${undone.receipt.note}`,
          );
        }).pipe(
          Effect.onError(() =>
            pending?.persisted === true
              ? Effect.void
              : logKeepPendingUndo(action.project, entry.id, undone),
          ),
        );
        if (pending !== null) {
          yield* logClearPendingUndo(action.project, entry.id, pending.persisted);
        }
        return {
          state: "applied" as const,
          note: `${undo.label}: ${undone.receipt.note}`,
          project: action.project,
          ...(undone.receipt.run !== undefined && { run: undone.receipt.run }),
        };
      }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
    ),
  );
  registerExecutor("manager_rotate", (action, _by, env) =>
    Effect.gen(function* () {
      const project = yield* readProject(action.project);
      if (project === null) {
        return failed(`no Project ${action.project} here`);
      }
      if (isArchived(project)) {
        return failed(`${project.name} is archived, so it has no Manager; restore it first`);
      }
      const outcome = yield* rotateManager(env, project.id, "asked");
      if (outcome === "paused") {
        return {
          state: "applied" as const,
          note: `${project.name}'s Manager is paused; starts a fresh session when resumed`,
          project: project.id,
        };
      }
      if (outcome === "out_of_usage") {
        return failed(
          `${project.name}'s Manager is waiting on usage (past_usage is set to Ask me); grant past_usage or wait for usage to reset`,
        );
      }
      if (outcome === "not_running") {
        return {
          state: "applied" as const,
          note: `${project.name}'s Manager is not running; its next wake will start a fresh session`,
          project: project.id,
        };
      }
      return {
        state: "applied" as const,
        note:
          outcome === "woke"
            ? `${project.name}'s Manager started a fresh session`
            : `${project.name}'s Manager starts a fresh session when its turn ends`,
        project: project.id,
      };
    }),
  );
  registerExecutor("manager_reply", (action, by, env) =>
    Effect.gen(function* () {
      yield* managerReply(env, {
        to: action.to,
        words: action.words,
        from: by.project?.id,
        key: by.requestId,
      });
      return {
        state: "applied" as const,
        note: `replied to ${action.to} in the Flock's News`,
      };
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  // WARNING: a Run worker starting a new Workflow on a Task waits for a human's yes; humans, chats and Project Managers hand over directly.
  const handsOver = (by: Actor) => !isRunAgent(by);
  registerExecutor("task_start", (action, by, env) =>
    Effect.gen(function* () {
      const ready = yield* handOverReady(env, action);
      if ("error" in ready) {
        return failed(ready.error);
      }
      const asked = {
        task: action.task,
        revision: action.revision,
        workflow: ready.workflow,
        workspace: ready.workspace,
        inputs: action.inputs ?? {},
      };
      if (!handsOver(by)) {
        const proposed = yield* once(
          env.stateDir,
          {
            operation: "task_start",
            request: by.requestId,
            ...by,
            asked,
            result: Schema.Struct({ id: Schema.String, hash: Schema.String }),
          },
          Effect.gen(function* () {
            const herd = (yield* readTask(action.task))?.herd ?? (yield* machineHerd(env));
            const line = yield* recordProposal(herd, {
              interpretation: `Hand Task ${action.task}'s spec revision ${action.revision} to Collie, to build with ${ready.workflow}`,
              targets: [],
              actions: [
                {
                  ...action,
                  workflow: ready.workflow,
                  workspace: ready.workspace,
                },
              ],
              allowedNow: [],
              intentVersions: {},
              escalation: { task: action.task, revisions: {} },
              by: actorName(by),
            });
            return { id: line.id, hash: line.content_hash };
          }),
        );
        return {
          state: "applied" as const,
          note: `waiting for a human's yes on Task ${action.task}; nothing was started: collie confirm ${proposed.id} --hash ${proposed.hash}`,
          task: action.task,
        };
      }
      const started = yield* once(
        env.stateDir,
        {
          operation: "task_start",
          request: by.requestId,
          ...by,
          asked,
          result: Schema.Struct({ run: Schema.String, note: Schema.String }),
        },
        Effect.gen(function* () {
          const plan = yield* writePlan(env.stateDir, action.task, ready.spec);
          const start = executorFor("start");
          const done =
            start === undefined
              ? failed("executor_missing")
              : yield* start(
                  {
                    kind: "start",
                    workflow: ready.workflow,
                    inputs: { ...action.inputs, [ready.field]: plan },
                    workspace: ready.workspace,
                    task: action.task,
                  },
                  by,
                  env,
                );
          if (done.run === undefined) {
            return yield* new HandOverRefused({
              message: done.note ?? "the start was refused",
            });
          }
          return { run: done.run, note: done.note ?? `started ${done.run}` };
        }),
      );
      return {
        state: "applied" as const,
        note: `${started.note} from spec revision ${action.revision}`,
        task: action.task,
        run: started.run,
      };
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  // WARNING: an amendment reaches agents already at work only at their next boundary; none is interrupted.
  const tellWorkingAgents = (env: PluginEnv, by: Actor, task: string, revision: number) =>
    Effect.gen(function* () {
      const listed = yield* listRuns(env, { _tag: "task", task }).pipe(
        Effect.orElseSucceed(() => [] as const),
      );
      for (const run of listed) {
        if (run.state !== "running") {
          continue;
        }
        yield* steerRun(env, {
          runId: run.id,
          text: `The Task's plan is now revision ${revision}. Re-read it before your next decision; what you were admitted with still stands.`,
          mode: "boundary",
          request: `${by.requestId}:${run.id}`,
          door: by,
        }).pipe(Effect.orElseSucceed(() => null));
      }
    });
  registerExecutor("task_adopt_plan", (action, by, env) =>
    Effect.gen(function* () {
      const task = yield* readTask(action.task);
      if (task === null) {
        return failed(taskMissing(action.task));
      }
      const unsafe = unsafePathComponent(action.run);
      if (unsafe !== null) {
        return failed(`invalid Run id "${action.run}": ${unsafe}`);
      }
      const run = yield* findRun(env, action.run);
      if (run === null) {
        return failed(`no Run ${action.run} on this Machine`);
      }
      if (run.task !== action.task) {
        return failed(`Run ${action.run} does not belong to Task ${action.task}`);
      }
      const plan = `${runDir(env.stateDir, action.run)}/plan`;
      const made = yield* once(
        env.stateDir,
        {
          operation: "task_adopt_plan",
          request: by.requestId,
          ...by,
          asked: {
            task: action.task,
            run: action.run,
            plan,
            rationale: action.rationale ?? null,
          },
          result: Schema.Struct({ revision: Schema.Finite }),
          settles: (made_) => made_.revision > 0,
        },
        adoptPlan({
          task: action.task,
          run: action.run,
          machine: env.machine ?? null,
          plan,
          actor: actorName(by),
          rationale: action.rationale ?? null,
        }).pipe(
          Effect.flatMap((adopted) =>
            "refused" in adopted
              ? Effect.succeed({ revision: 0, refused: adopted.refused })
              : Effect.as(
                  appendEvent({
                    task: action.task,
                    id: `adopted:${action.task}:${adopted.revision}`,
                    kind: "adopted",
                    text: `Plan adopted from ${action.run}, revision ${adopted.revision}`,
                    source: {
                      kind: "plan",
                      run: action.run,
                      revision: adopted.revision,
                    },
                  }).pipe(Effect.orElseSucceed(() => null)),
                  { revision: adopted.revision },
                ),
          ),
        ),
      );
      return made.revision === 0
        ? failed(`no plan to adopt from ${action.run}`)
        : {
            state: "applied" as const,
            note: `plan revision ${made.revision}`,
            task: action.task,
          };
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  registerExecutor("task_edit_spec", (action, by, env) =>
    Effect.gen(function* () {
      const task = yield* readTask(action.task);
      if (task === null) {
        return failed(taskMissing(action.task));
      }
      const made = yield* once(
        env.stateDir,
        {
          operation: "task_edit_spec",
          request: by.requestId,
          ...by,
          asked: {
            task: action.task,
            text: action.text,
            rationale: action.rationale ?? null,
            base: action.base_revision,
          },
          result: Schema.Struct({
            applied: Schema.Boolean,
            revision: Schema.Finite,
            current: Schema.Finite,
          }),
          settles: (made_) => made_.applied,
        },
        Effect.gen(function* () {
          const edited = yield* editSpec({
            task: action.task,
            text: action.text,
            actor: actorName(by),
            expected: action.base_revision,
            rationale: action.rationale ?? null,
          });
          if (!edited.applied) {
            return {
              applied: false,
              revision: 0,
              current: edited.current.revision,
            };
          }
          yield* appendEvent({
            task: action.task,
            id: `amended:${action.task}:${edited.current.revision}`,
            kind: "amended",
            text:
              action.rationale === undefined
                ? `Plan revision ${edited.current.revision}`
                : `Plan revision ${edited.current.revision}: ${action.rationale}`,
            source: { kind: "spec", revision: edited.current.revision },
          }).pipe(Effect.orElseSucceed(() => null));
          yield* tellWorkingAgents(env, by, action.task, edited.current.revision);
          return {
            applied: true,
            revision: edited.current.revision,
            current: edited.current.revision,
          };
        }),
      );
      return made.applied
        ? {
            state: "applied" as const,
            note: `plan revision ${made.revision}`,
            task: action.task,
          }
        : failed(
            `the plan is at revision ${made.current}, not ${action.base_revision}; your draft is kept for reconciliation`,
          );
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  // WARNING: a Run's agent is named with its Run, so its follow-up is the agent's and opens that Run.
  const agentSource = (by: Actor) =>
    by.origin === "agent" && by.from?.run !== undefined
      ? {
          kind: "agent" as const,
          run: by.from.run,
          agent: by.from.agent ?? null,
          machine: null,
          revision: null,
          decision: null,
          report: null,
          ref: null,
        }
      : null;
  // WARNING: a type, not an interface, so it stays a JSON value for the receipt.
  type PostAsked = {
    task: string;
    text: string;
    about?: ReadonlyArray<string>;
    evidence?: string;
    commitment?: string;
  };
  // WARNING: a plain post asks what it always asked, so a receipt from before links still answers it.
  const postAsked = (
    task: string,
    text: string,
    about: ReadonlyArray<string>,
    evidence: string | undefined,
    commitment: string | undefined,
  ) => {
    const asked: PostAsked = { task, text };
    if (about.length > 0) {
      asked.about = about;
    }
    if (evidence !== undefined) {
      asked.evidence = evidence;
    }
    if (commitment !== undefined) {
      asked.commitment = commitment;
    }
    return asked;
  };
  const said = (kind: "task_post" | "task_decision") =>
    registerExecutor(kind, (action, by, env) =>
      Effect.gen(function* () {
        const task = yield* readTask(action.task);
        if (task === null) {
          return failed(taskMissing(action.task));
        }
        const linked = "about" in action ? (action.about ?? []) : [];
        if (linked.length > 0) {
          const known = new Set(
            Arr.map(
              yield* TaskContext.use((context) => context.posts(action.task, 10_000, null)),
              (one) => one.id,
            ),
          );
          const unknown = Arr.filter(linked, (one) => !known.has(one));
          if (unknown.length > 0) {
            return failed(`no post ${Arr.join(unknown, ", ")} on Task ${action.task}`);
          }
        }
        const evidence = "evidence" in action ? action.evidence : undefined;
        const commitment = "commitment" in action ? action.commitment : undefined;
        const made = yield* once(
          env.stateDir,
          {
            operation: kind,
            request: by.requestId,
            ...by,
            asked: postAsked(action.task, action.text, linked, evidence, commitment),
            result: Schema.Struct({ id: Schema.String }),
          },
          Effect.map(
            postTo({
              task: action.task,
              by: actorName(by),
              kind:
                commitment !== undefined
                  ? "commitment"
                  : kind === "task_post"
                    ? "comment"
                    : "decision",
              text: action.text,
              source:
                evidence === undefined
                  ? agentSource(by)
                  : {
                      kind: "run",
                      run: evidence,
                      agent: by.from?.agent ?? null,
                      machine: null,
                      revision: null,
                      decision: null,
                      report: null,
                      ref: null,
                    },
              about: commitment === undefined ? linked : [...linked, commitment],
              actor: by.origin === "agent" ? "agent" : "human",
            }),
            (posted) => ({ id: posted.id }),
          ),
        );
        return {
          state: "applied" as const,
          note: made.id,
          task: action.task,
        };
      }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
    );
  said("task_post");
  said("task_decision");
  registerExecutor("task_challenge", (action, by, env) =>
    Effect.gen(function* () {
      const made = yield* once(
        env.stateDir,
        {
          operation: "task_challenge",
          request: by.requestId,
          ...by,
          asked: {
            task: action.task,
            decision: action.decision,
            text: action.text,
          },
          result: Schema.Struct({ id: Schema.String }),
        },
        Effect.map(
          postTo({
            task: action.task,
            by: actorName(by),
            kind: "challenge",
            text: action.text,
            source: { kind: "agent", agent: actorName(by) },
            about: [action.decision],
          }),
          (posted) => ({ id: posted.id }),
        ),
      );
      return { state: "applied" as const, note: made.id, task: action.task };
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  registerExecutor("task_resolve", (action, by, env) =>
    Effect.gen(function* () {
      const made = yield* once(
        env.stateDir,
        {
          operation: "task_resolve",
          request: by.requestId,
          ...by,
          asked: {
            task: action.task,
            decision: action.decision,
            challenge: action.challenge,
            text: action.text,
          },
          result: Schema.Struct({ id: Schema.String }),
        },
        Effect.map(
          resolvePost({
            task: action.task,
            by: actorName(by),
            decision: action.decision,
            challenge: action.challenge,
            text: action.text,
          }),
          (posted) => ({ id: posted.id }),
        ),
      );
      return { state: "applied" as const, note: made.id, task: action.task };
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  const replyOf = (at: string, by: string, text: string, post: string | undefined) => {
    const reply: Mutable<Commitment["replies"][number]> = { at, by, text };
    if (post !== undefined) {
      reply.post = post;
    }
    return reply;
  };
  const commitmentIn = (project: string, id: string) =>
    Effect.map(commitmentsOf(project), (all) =>
      Option.getOrNull(Arr.findFirst(all, (one) => one.id === id)),
    );
  const Described = Schema.Struct({
    revision: Schema.NullOr(Schema.Int),
    note: Schema.String,
  });
  // WARNING: every later Run reads the description as the human's own context, so only a door speaking for them writes it.
  const describe = (
    action: {
      readonly project: string;
      readonly text: string;
      readonly base?: number | undefined;
      readonly source?: string | undefined;
    },
    by: Actor,
    env: PluginEnv,
  ) =>
    Effect.gen(function* () {
      if (!canManage(by)) {
        return failed(
          `only the human writes Project ${action.project}'s description: propose the whole new text with collie_propose and one project_description action {"kind": "project_description", "project": "${action.project}", "text": "<the whole text>", "base": <the revision you read>}, your reason as the interpretation, and the operator accepts it, edits it or declines it. Nothing was written`,
        );
      }
      const length = Arr.fromIterable(action.text).length;
      if (length > DESCRIPTION_LIMIT) {
        return failed(
          `the description is ${length} characters and holds at most ${DESCRIPTION_LIMIT}; nothing was written`,
        );
      }
      const done = yield* once(
        env.stateDir,
        {
          operation: "project_describe",
          request: by.requestId,
          ...by,
          asked: {
            project: action.project,
            length,
            base: action.base ?? null,
            source: action.source ?? null,
          },
          result: Described,
          settles: (kept) => kept.revision !== null,
        },
        withProjectLock(
          action.project,
          Effect.gen(function* () {
            const project = yield* readProject(action.project);
            if (project === null) {
              return {
                revision: null,
                note: `no Project ${action.project} here`,
              };
            }
            const current = project.description;
            const now = current?.revision ?? 0;
            if (action.base !== undefined && action.base !== now) {
              return {
                revision: null,
                note:
                  current === undefined
                    ? `the description has no revision ${action.base}: it was never written; nothing was written`
                    : `the description is at revision ${now}, written by ${current.by} at ${current.at}, not revision ${action.base}; read it again and write over that. Nothing was written`,
              };
            }
            // WARNING: a cleared description keeps its revision, so an editor opened before the clear is still stale.
            const written: ProjectDescription = {
              text: Str.trim(action.text) === "" ? "" : action.text,
              revision: now + 1,
              at: yield* nowIso,
              by: actorName(by),
            };
            yield* writeProject({
              ...project,
              description:
                action.source === undefined || written.text === ""
                  ? written
                  : { ...written, source: action.source },
            });
            return {
              revision: written.revision,
              note:
                written.text === ""
                  ? `${project.name}'s description is cleared, as revision ${written.revision}`
                  : `${project.name}'s description is at revision ${written.revision}`,
            };
          }),
        ),
      );
      return done.revision === null
        ? failed(done.note)
        : {
            state: "applied" as const,
            note: done.note,
            project: action.project,
          };
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause)))));
  const Marked = Schema.Struct({
    note: Schema.String,
    failed: Schema.Boolean,
  });
  // WARNING: removing takes the human's context from every later Run in the Project, so only a door speaking for them does.
  const markArtefact =
    (removing: boolean) =>
    (action: { readonly project: string; readonly id: string }, by: Actor, env: PluginEnv) =>
      Effect.gen(function* () {
        if (removing && !canManage(by)) {
          return failed(
            `only the human removes a Project artefact; ask them. ${action.id} stays in Project ${action.project}`,
          );
        }
        if ((yield* readProject(action.project))?.id !== action.project) {
          return failed(`No Project "${action.project}" here; nothing was changed`);
        }
        const done = yield* once(
          projectOwner(env.stateDir, action.project).dir,
          {
            operation: removing ? "project_artefact_remove" : "project_artefact_restore",
            request: by.requestId,
            ...by,
            asked: { project: action.project, id: action.id },
            result: Marked,
          },
          Effect.gen(function* () {
            const removed = removing ? { at: yield* nowIso, by: actorName(by) } : undefined;
            return yield* Artefacts.use((catalogue) =>
              catalogue.mark(action.project, action.id, removed),
            ).pipe(
              Effect.map((item) => ({
                failed: false,
                note: `"${item.title}" is ${removing ? "removed from" : "back in"} Project ${action.project}`,
              })),
              Effect.catchTag("HostRefused", (refused) =>
                Effect.succeed({ failed: true, note: refused.reason }),
              ),
            );
          }),
        );
        return done.failed
          ? failed(done.note)
          : {
              state: "applied" as const,
              note: done.note,
              project: action.project,
            };
      }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause)))));
  registerExecutor("project_artefact_remove", markArtefact(true));
  registerExecutor("project_artefact_restore", markArtefact(false));
  registerExecutor("project_describe", describe);
  registerExecutor("project_description", describe);
  // WARNING: re-read first, so an issue Linear or someone moved since the suggestion is never overwritten.
  registerExecutor("linear_complete", (action, _by, env) =>
    Effect.gen(function* () {
      const link = (yield* readProject(action.project))?.linear;
      if (link === undefined) {
        return failed(
          `${action.identifier}: Project ${action.project} is linked to no Linear project any more`,
        );
      }
      const creds = yield* linearCredentials(env);
      const now = yield* linearIssueState(creds, link, action.issue);
      const skipped = (note: string) => ({ state: "skipped" as const, note });
      if (now.state.type === "completed" || now.state.type === "canceled") {
        return skipped(`${action.identifier} is already ${now.state.name} in Linear`);
      }
      if (now.state.id !== action.from.id) {
        return skipped(
          `${action.identifier} is in ${now.state.name} now, not ${action.from.name}, so it was left as it is`,
        );
      }
      const moved = yield* moveLinearIssue(creds, link, action.issue, action.state.id);
      return {
        state: "applied" as const,
        note: `moved ${action.identifier} from ${action.from.name} to ${moved.name} in Linear`,
      };
    }).pipe(
      Effect.catchTag("LinearError", (cause) =>
        Effect.succeed(failed(`${action.identifier}: ${cause.message}. Fix: ${cause.fix}`)),
      ),
    ),
  );
  // WARNING: only while the issue is in the state Collie set, so a newer change in Linear is never overwritten.
  registerExecutor("linear_move_back", (action, by, env) =>
    Effect.gen(function* () {
      if (!speaksForHuman(by)) {
        return failed(
          `only the human moves an issue back in Linear, since Collie writes it there as them, and ${actorName(by)} does not speak for them; nothing was written`,
        );
      }
      const move = Option.getOrUndefined(
        Arr.findLast(
          finishedMoves(yield* everyProposal),
          (one) => one.action.issue === action.issue || one.action.identifier === action.issue,
        ),
      );
      if (move === undefined) {
        return failed(
          `Collie moved no issue ${action.issue} in Linear, so there is nothing to move back`,
        );
      }
      const { project, issue, identifier, state, from } = move.action;
      if (move.back) {
        return failed(`${identifier} was moved back to ${from.name} already; nothing was written`);
      }
      const link = (yield* readProject(project))?.linear;
      if (link === undefined) {
        return failed(`Project ${project} is linked to no Linear project any more`);
      }
      const creds = yield* linearCredentials(env);
      const now = yield* linearIssueState(creds, link, issue);
      if (now.state.id !== state.id) {
        return failed(
          `${identifier} is in ${now.state.name} now, not ${state.name} as Collie set it, so it was left as it is`,
        );
      }
      const back = yield* moveLinearIssue(creds, link, issue, from.id);
      const note = `moved ${identifier} back from ${state.name} to ${back.name} in Linear`;
      const made = yield* proposalLine({
        interpretation: `Move ${identifier} back to ${from.name}`,
        targets: [],
        actions: [{ kind: "linear_move_back", issue }],
        allowedNow: [],
        intentVersions: {},
        by: actorName(by),
      });
      const at = yield* nowIso;
      const journal = `project:${project}`;
      yield* atomically(
        Effect.forEach(
          [
            made,
            {
              kind: "confirmed" as const,
              id: made.id,
              at,
              by: actorName(by),
              ...voiceOf(by),
            },
            {
              kind: "step" as const,
              proposal: made.id,
              index: 0,
              state: "applied" as const,
              at,
              note,
            },
          ],
          (line) => appendProposal(journal, line),
        ),
      );
      return { state: "applied" as const, note };
    }).pipe(
      Effect.catchTag("LinearError", (cause) =>
        Effect.succeed(failed(`${cause.message}. Fix: ${cause.fix}`)),
      ),
    ),
  );
  // WARNING: the operator's confirmed answer is the guidance, so nothing else is written.
  registerExecutor("guidance", (action) =>
    Effect.succeed({
      state: "applied" as const,
      note: `guidance for Project ${action.project}`,
    }),
  );
  registerExecutor("commitment_open", (action, by, env) =>
    Effect.gen(function* () {
      const text = Str.trim(action.text);
      if (text === "") {
        return failed("commitment_open needs the words of the commitment");
      }
      const made = yield* once(
        env.stateDir,
        {
          operation: "commitment_open",
          request: by.requestId,
          ...by,
          asked: {
            project: action.project,
            text,
            task: action.task ?? null,
            source: action.source ?? null,
            awaiting: action.awaiting ?? null,
          },
          result: Schema.Struct({ id: Schema.String }),
          settles: (made_) => made_.id !== "",
        },
        withProjectLock(
          action.project,
          Effect.gen(function* () {
            if ((yield* readProject(action.project)) === null) {
              return { id: "" };
            }
            const seq =
              (Option.getOrNull(Arr.last(yield* commitmentsOf(action.project)))?.seq ?? 0) + 1;
            const at = yield* nowIso;
            const written = yield* writeCommitment({
              project: action.project,
              seq,
              id: `c-${seq}`,
              text,
              task: action.task ?? null,
              source: action.source ?? null,
              awaiting:
                action.awaiting === undefined || action.awaiting === "" ? null : action.awaiting,
              opened: { at, by: actorName(by) },
              checked_at: at,
              replies: [],
              closed: null,
            });
            return { id: written.id };
          }),
        ),
      );
      return made.id === ""
        ? failed(`no Project ${action.project} here`)
        : {
            state: "applied" as const,
            note: made.id,
            project: action.project,
          };
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  registerExecutor("commitment_check", (action, by, env) =>
    Effect.gen(function* () {
      const made = yield* once(
        env.stateDir,
        {
          operation: "commitment_check",
          request: by.requestId,
          ...by,
          asked: {
            project: action.project,
            commitment: action.commitment,
            reply: action.reply ?? null,
            awaiting: action.awaiting ?? null,
            post: action.post ?? null,
          },
          result: Schema.Struct({
            refused: Schema.NullOr(Schema.String),
            already: Schema.optionalKey(Schema.Boolean),
          }),
          settles: (made_) => made_.refused === null,
        },
        withProjectLock(
          action.project,
          Effect.gen(function* () {
            const found = yield* commitmentIn(action.project, action.commitment);
            if (found === null) {
              return {
                refused: `no commitment ${action.commitment} in Project ${action.project} here`,
              };
            }
            if (found.closed !== null) {
              return {
                refused: `${found.id} is already ${found.closed.outcome}`,
              };
            }
            const post = action.post;
            if (post !== undefined && Arr.some(found.replies, (one) => one.post === post)) {
              return { refused: null, already: true };
            }
            // WARNING: a Task kept elsewhere cannot be read here, so its post is taken as named.
            const posted =
              post === undefined || found.task === null || (yield* readTask(found.task)) === null
                ? null
                : Arr.findFirst(
                    yield* TaskContext.use((context) =>
                      context.posts(found.task ?? "", 10_000, null),
                    ),
                    (one) => one.id === post,
                  );
            if (posted !== null && Option.isNone(posted)) {
              return { refused: `no post ${post} on Task ${found.task}` };
            }
            const at = yield* nowIso;
            const reply = Str.trim(
              action.reply ?? (posted === null ? "" : Option.getOrThrow(posted).text),
            );
            yield* writeCommitment({
              ...found,
              checked_at: at,
              awaiting:
                action.awaiting === undefined
                  ? found.awaiting
                  : action.awaiting === ""
                    ? null
                    : action.awaiting,
              replies:
                reply === "" && post === undefined
                  ? found.replies
                  : [...found.replies, replyOf(at, actorName(by), reply, post)],
            });
            return { refused: null };
          }),
        ),
      );
      return made.refused !== null
        ? failed(made.refused)
        : {
            state: "applied" as const,
            note:
              made.already === true
                ? `${action.post} was already recorded on ${action.commitment}`
                : action.commitment,
            project: action.project,
          };
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  registerExecutor("commitment_close", (action, by, env) =>
    Effect.gen(function* () {
      const text = Str.trim(action.text);
      if (text === "") {
        return failed("commitment_close needs what became of it");
      }
      const made = yield* once(
        env.stateDir,
        {
          operation: "commitment_close",
          request: by.requestId,
          ...by,
          asked: {
            project: action.project,
            commitment: action.commitment,
            outcome: action.outcome,
            text,
          },
          result: Schema.Struct({
            refused: Schema.NullOr(Schema.String),
            note: Schema.String,
            task: Schema.optionalKey(Schema.String),
            outcome: Schema.optionalKey(Schema.String),
          }),
          settles: (made_) => made_.refused === null,
        },
        withProjectLock(
          action.project,
          Effect.gen(function* () {
            const found = yield* commitmentIn(action.project, action.commitment);
            if (found === null) {
              return {
                refused: `no commitment ${action.commitment} in Project ${action.project} here`,
                note: "",
              };
            }
            if (found.closed !== null) {
              return {
                refused: `${found.id} is already ${found.closed.outcome}`,
                note: "",
              };
            }
            yield* writeCommitment({
              ...found,
              closed: {
                at: yield* nowIso,
                by: actorName(by),
                outcome: action.outcome,
                text,
              },
            });
            if (found.task === null) {
              return { refused: null, note: `${found.id} ${action.outcome}` };
            }
            const words = `Commitment ${action.outcome}: ${found.text} — ${text}`;
            // WARNING: a Task kept on another Machine is posted to there by the caller, the same route as task_post.
            if ((yield* readTask(found.task)) === null) {
              return {
                refused: null,
                note: `${found.id} ${action.outcome}; its Task ${found.task} is not on this Machine, so its outcome goes to the Machine that keeps it`,
                task: found.task,
                outcome: words,
              };
            }
            yield* postTo({
              task: found.task,
              by: actorName(by),
              kind: "commitment",
              text: words,
              about: [`${found.project}:${found.id}`],
            });
            return {
              refused: null,
              note: `${found.id} ${action.outcome}, recorded on ${found.task}`,
            };
          }),
        ),
      );
      if (made.refused !== null) {
        return failed(made.refused);
      }
      const closed: Mutable<ExecutionResult> = {
        state: "applied",
        note: made.note,
        project: action.project,
      };
      if (made.task !== undefined && made.outcome !== undefined) {
        closed.task = made.task;
        closed.outcome = made.outcome;
      }
      return closed;
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  registerExecutor("update_defaults", (action, _by, env) =>
    Effect.gen(function* () {
      // WARNING: the named workspace's scope, never this process's: a Run reads its defaults where it was started.
      const where = yield* workspaceNamed(env, action.workspace);
      if (where === null) {
        return failed("update_defaults has to name a workspace");
      }
      if ("error" in where) {
        return failed(where.error);
      }
      const scope = scopeFor(where.found.cwd);
      const file = yield* defaultsPath(env.stateDir, scopeKey(scope));
      const current = (yield* readDefaults(file)) ?? EMPTY_DEFAULTS;
      if (action.change === "remove-constraint") {
        // WARNING: ids are hashes of the text, so a prose name matches none and is refused, not reported as applied.
        if (!Arr.some(current.constraints, (c) => c.id === action.text)) {
          return failed(
            `no default constraint "${action.text}" in ${where.found.label}; remove one by the id \`collie_installation\` lists`,
          );
        }
        const next = {
          ...current,
          constraints: Arr.filter(current.constraints, (c) => c.id !== action.text),
        };
        yield* writeDefaults(file, next);
        return { state: "applied" as const, note: describeDefaults(next) };
      }
      const parsed = parseConstraint(action.text, "warn");
      if ("error" in parsed) {
        return failed(parsed.error);
      }
      const constraint = {
        ...parsed,
        source: "workspace-default" as const,
        since: 1,
      };
      const next = {
        ...current,
        constraints: [
          ...Arr.filter(current.constraints, (c) => c.id !== constraint.id),
          constraint,
        ],
      };
      yield* writeDefaults(file, next);
      return { state: "applied" as const, note: describeDefaults(next) };
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(String(cause))))),
  );
  registerExecutor("fork_definition", (action, _by, env) =>
    Effect.gen(function* () {
      if (action.what !== "persona") {
        return failed("a workflow is forked with `collie workflow fork`, which writes a module");
      }
      const layer = action.layer ?? "user";
      const available = yield* layers(env);
      const found = (yield* loadDefinitions(available)).personas.get(action.name);
      if (!found) {
        return failed(`No persona "${action.name}".`);
      }
      const result = yield* forkResolvedDefinition(
        { path: found.path, kind: "personas", steps: [], body: found.body },
        available[layer].dir,
        { name: action.as, full: true },
      );
      return result.ok
        ? { state: "applied" as const, note: `forked to ${result.path}` }
        : failed(result.message);
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(String(cause))))),
  );
  const onThisMachine = <R>(
    machine: string | undefined,
    instead: string,
    act: Effect.Effect<ExecutionResult, never, R>,
  ) =>
    machine !== undefined && machine !== hostname()
      ? Effect.succeed(failed(`Native chat acts on ${hostname()}; ${instead}`))
      : act;
  const elsewhereCleanup = "ask Desktop's Flock chat to clean up another Machine";
  registerExecutor("home_cleanup", (action, _by, env) =>
    onThisMachine(
      action.machine,
      elsewhereCleanup,
      Effect.gen(function* () {
        // WARNING: an unreadable listing keeps every Task, since it cannot prove any is unreachable.
        const store = yield* Effect.serviceOption(Store);
        const noError: string | null = null;
        const listings = yield* Effect.forEach(
          Arr.filter(yield* listTasks, (task) => !isOpen(task)),
          (task) =>
            Option.isSome(store)
              ? Effect.map(store.value.inTask(task.id), (runs) => ({
                  task,
                  count: runs.length,
                  unreadable: noError,
                }))
              : Effect.map(runViews(env, { _tag: "task", task: task.id }), (listing) => ({
                  task,
                  count: listing.runs.length,
                  unreadable: listing.unreadable,
                })),
        );
        const gone = Arr.some(listings, ({ unreadable }) => unreadable !== null)
          ? []
          : Arr.flatMap(listings, ({ task, count }) => (count === 0 ? [task] : []));
        for (const task of gone) {
          yield* removeTask(task.id);
        }
        if (gone.length > 0) {
          yield* CardRows.use((rows) => rows.forget(Arr.map(gone, (task) => task.id)));
        }
        return {
          state: "applied" as const,
          note: `forgot ${gone.length} archived Tasks`,
        };
      }),
    ),
  );
  const scheduleChange = (env: PluginEnv, by: Actor, change: ScheduleChange, machine?: string) =>
    onThisMachine(
      machine,
      `use collie schedule --machine ${machine} for another Machine`,
      changeSchedule(env, { door: by, change, request: by.requestId }).pipe(
        Effect.map((done) =>
          done.ok
            ? {
                state: "applied",
                note: `Schedule ${done.value.name} on ${done.value.machine.hostname} (${done.value.machine.installation}): ${done.value.change}`,
                ...(done.value.schedule?.added !== undefined && {
                  mark: done.value.schedule.added,
                }),
              }
            : failed(done.error.message),
        ),
      ),
    );
  registerExecutor("schedule_add", (action, by, env) =>
    Effect.gen(function* () {
      const named = action.start.workspace ?? "";
      let workspace = named;
      if (named !== "" && named !== PROJECTS_ROOT_OPTION && !pipe_(named, Str.startsWith("/"))) {
        const repository = yield* repositoryCheckout(env, named);
        if (repository !== null && "error" in repository) {
          return failed(repository.error);
        }
        if (repository !== null) {
          workspace = repository.path;
        } else {
          const where = yield* workspaceNamed(env, named);
          if (where !== null && "error" in where) {
            return failed(where.error);
          }
          workspace = where?.found.cwd ?? "";
        }
      }
      return yield* scheduleChange(
        env,
        by,
        {
          change: "add",
          name: action.name,
          cron: action.cron,
          ...(action.tz !== undefined && { tz: action.tz }),
          paused: false,
          start: {
            ...action.start,
            workspace,
            verify: action.start.verify ?? [],
          },
        },
        action.machine,
      );
    }).pipe(Effect.catch((cause) => Effect.succeed(failed(reason(cause))))),
  );
  for (const [kind, change] of [
    ["schedule_pause", "pause"],
    ["schedule_resume", "resume"],
    ["schedule_remove", "remove"],
  ] as const) {
    registerExecutor(kind, (action, by, env) =>
      scheduleChange(
        env,
        by,
        {
          change,
          name: action.name,
          ...(action.added !== undefined && { added: action.added }),
          ...(action.toggled !== undefined && { toggled: action.toggled }),
        },
        action.machine,
      ),
    );
  }
  registerExecutor("cleanup", (action, by, env) =>
    onThisMachine(
      action.machine,
      elsewhereCleanup,
      sweepNow(env, { door: by, request: by.requestId }).pipe(
        Effect.map((swept) =>
          swept.ok
            ? {
                state: "applied" as const,
                note: `removed ${swept.value.remove.length} item(s), freeing ${humanBytes(swept.value.bytes)}; kept ${swept.value.keep.length}`,
              }
            : failed(swept.error.message),
        ),
      ),
    ),
  );
  registerExecutor("upgrade", (_action, _by, env) =>
    upgrade(env).pipe(
      Effect.map(settled),
      Effect.catch((cause) => Effect.succeed(failed(String(cause)))),
    ),
  );
  // WARNING: unattended: nobody sees a login URL from here, so a login is left as a step to do.
  registerExecutor("onboard", (action, _by, env) =>
    onboard(
      env,
      {
        to: manifest.version,
        skip: action.skip ?? [],
        attended: false,
      },
      () => Effect.void,
    ).pipe(
      Effect.map(settled),
      Effect.catch((cause) => Effect.succeed(failed(reason(cause)))),
    ),
  );
  yield* Effect.void;
});

const describedIn = Effect.fn("runActions.describedIn")(function* (proposalId: string) {
  const file = yield* journalOf(proposalId);
  const proposal =
    file === null
      ? undefined
      : Option.getOrUndefined(
          Arr.findFirst(
            yield* readProposals(file),
            (line): line is ProposalRecord => line.kind === "proposal" && line.id === proposalId,
          ),
        );
  const only = proposal?.actions.length === 1 ? proposal.actions[0] : undefined;
  return only?.kind === "project_description" ? only.project : null;
});

export const carryOut = (
  env: PluginEnv,
  proposalId: string,
  hash: string | undefined,
  actor: Actor,
  ownRequest = false,
  edited?: string,
  skip: ReadonlyArray<number> = [],
  taskRuns?: TaskRuns,
  pick: Picked = {},
) =>
  Effect.flatMap(describedIn(proposalId), (project) => {
    const carried = carryOutHeld(
      env,
      proposalId,
      hash,
      actor,
      ownRequest,
      edited,
      skip,
      taskRuns,
      pick,
    );
    return project === null ? carried : withProjectLock(project, carried);
  });

const carryOutHeld = Effect.fn("runActions.carryOut")(function* (
  env: PluginEnv,
  proposalId: string,
  hash: string | undefined,
  actor: Actor,
  ownRequest = false,
  edited?: string,
  skip: ReadonlyArray<number> = [],
  taskRuns?: TaskRuns,
  pick: Picked = {},
) {
  // WARNING: without registration every action is refused as executor_missing, which would misstate this build.
  yield* registerRunExecutors();
  const file = yield* journalOf(proposalId);
  if (file === null) {
    return yield* new ProposalRefused({
      refused: "not_found",
      detail: `no proposal "${proposalId}"`,
    });
  }
  const lines = yield* readProposals(file);
  const proposal = Option.getOrUndefined(
    Arr.findFirst(
      lines,
      (line): line is ProposalRecord => line.kind === "proposal" && line.id === proposalId,
    ),
  );
  const versions = new Map<string, number>();
  for (const target of proposal?.targets ?? []) {
    const intent = yield* readIntent(runDir(env.stateDir, target.run)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (intent !== null) {
      versions.set(target.run, intent.version);
    }
  }

  if (skip.length > 0) {
    const actions = proposal?.actions ?? [];
    const outside = Arr.filter(skip, (index) => index < 0 || index >= actions.length);
    if (proposal === undefined || !isFinishedSuggestion(proposal) || outside.length > 0) {
      return yield* new ProposalRefused({
        refused: "invalid_input",
        detail:
          outside.length > 0
            ? `"${proposalId}" has ${actions.length} actions, so ${Arr.join(Arr.map(outside, String), ", ")} names none; nothing was carried out`
            : `only a suggestion to move finished Linear issues leaves actions out, since its moves do not depend on each other; nothing of "${proposalId}" was carried out`,
      });
    }
  }
  const confirmed = Arr.some(lines, (line) => line.kind === "confirmed" && line.id === proposalId);
  if (proposal !== undefined && isFinishedSuggestion(proposal) && !confirmed) {
    const stale = yield* notCurrent(env, proposal, skip, taskRuns);
    if (stale !== undefined) {
      return yield* new ProposalRefused({ refused: "not_current", detail: stale });
    }
  }
  const asked = proposal?.actions.length === 1 ? proposal.actions[0] : undefined;
  if (asked?.kind === "project_description") {
    if (!speaksForHuman(actor)) {
      return yield* new ProposalRefused({
        refused: "operator_only",
        detail: `"${proposalId}" waits for the operator's yes, and ${actorName(actor)} does not speak for them`,
      });
    }
    const length = Arr.fromIterable(edited ?? asked.text).length;
    if (length > DESCRIPTION_LIMIT) {
      return yield* new ProposalRefused({
        refused: "too_long",
        detail: `the description would be ${length} characters and holds at most ${DESCRIPTION_LIMIT}; nothing was written, and "${proposalId}" still waits`,
      });
    }
    const now = (yield* readProject(asked.project))?.description;
    if ((now?.revision ?? 0) !== asked.base) {
      return yield* new ProposalRefused({
        refused: "stale_base",
        detail: `"${proposalId}" replaces revision ${asked.base} of the description, which is at revision ${now?.revision ?? 0}${now === undefined ? "" : `, written by ${now.by} at ${now.at}`}; nothing was written`,
      });
    }
  }
  if (
    !confirmed &&
    proposal?.escalation?.options !== undefined &&
    proposal.targets.length > 0 &&
    Arr.some(proposal.escalation.options, (one) => one.id === pick.option)
  ) {
    const ids = Arr.map(proposal.targets, (target) => target.run);
    const runs = yield* listRuns(env, { _tag: "runs", runs: ids });
    const revisions = proposal.escalation.revisions;
    const current = yield* Effect.forEach(runs, (run) =>
      fingerprint(run.cwd).pipe(
        Effect.map((tree) => revisions[run.id] === revisionOf(tree)),
        Effect.orElseSucceed(() => false),
      ),
    );
    if (runs.length !== ids.length || current.includes(false)) {
      return yield* new ProposalRefused({
        refused: "revision_moved",
        detail: "A Run's tree moved since this Escalation. Decline it and ask for fresh options.",
      });
    }
  }
  const judged = yield* confirmProposal(
    file,
    proposalId,
    hash ?? proposal?.content_hash ?? "",
    actor,
    versions,
    edited,
    pick,
  );
  if ("refused" in judged) {
    return yield* new ProposalRefused({
      refused: judged.refused,
      detail: judged.detail,
    });
  }

  const results: Array<StepResult> = [];
  const expectedVersions = { ...judged.proposal.intent_versions };
  // WARNING: a later action on a failed Run was asked assuming the failure did not happen; the others are independent.
  const failedRuns = new Set<string>();
  const settle = Effect.fnUntraced(function* (
    index: number,
    state: "applied" | "failed" | "skipped" | "unknown",
    note: string | undefined,
  ) {
    yield* stepSettled(file, proposalId, index, state, note);
    const action = judged.actions[index]!;
    results.push({
      index,
      kind: action.kind,
      state,
      note: note ?? "",
      run: "run" in action ? action.run : null,
    });
  });
  const held: GrantsHeld = new Map();
  const claims = yield* claimActs(
    actor,
    Arr.map(judged.actions, (act, index) => ({
      request: stepOf(actor, ownRequest ? index : `${proposalId}:${index}`).requestId,
      act,
    })),
  );
  yield* Effect.gen(function* () {
    for (const [index, proposed] of judged.actions.entries()) {
      const priorStep = judged.settledSteps?.get(index);
      if (priorStep !== undefined) {
        results.push({
          index,
          kind: proposed.kind,
          state: priorStep.state,
          note: priorStep.note,
          run: "run" in proposed ? proposed.run : null,
        });
        if (priorStep.state === "failed" && "run" in proposed) {
          failedRuns.add(proposed.run);
        }
        if (priorStep.state === "applied" && proposed.kind === "update_intent") {
          expectedVersions[proposed.run] =
            (expectedVersions[proposed.run] ?? proposed.base_version) + 1;
        }
        continue;
      }
      if (skip.includes(index)) {
        yield* settle(index, "skipped", LEFT_AS_IT_IS);
        continue;
      }
      if ("run" in proposed && failedRuns.has(proposed.run)) {
        yield* settle(index, "skipped", "after_failure");
        continue;
      }
      const action =
        proposed.kind === "update_intent" &&
        proposed.base_version === judged.proposal.intent_versions[proposed.run]
          ? {
              ...proposed,
              base_version: expectedVersions[proposed.run] ?? proposed.base_version,
            }
          : proposed.kind === "project_description" && edited !== undefined
            ? { ...proposed, text: edited }
            : proposed;
      if (action.kind === "none" || action.kind === "ask_human") {
        const state = action.kind === "none" ? "applied" : "failed";
        const note = action.kind === "none" ? action.why : action.question;
        yield* settle(index, state, note);
        if (action.kind === "ask_human") {
          break;
        }
        continue;
      }
      const executor = executorFor(action.kind);
      if (!executor) {
        yield* settle(index, "skipped", "executor_missing");
        break;
      }
      const step = stepOf(actor, ownRequest ? index : `${proposalId}:${index}`);
      const again = answerClaimed(claims?.claimed.get(step.requestId), step.requestId);
      if (again !== undefined) {
        yield* settle(index, again.state, again.note);
        if (again.state === "skipped") {
          break;
        }
        continue;
      }
      const refusal =
        (yield* managerAdmission(env, action, actor, held)) ??
        (yield* admissionFor(env, action, {
          ...judged.proposal,
          intent_versions: expectedVersions,
        }));
      if (refusal !== null) {
        yield* settle(index, "skipped", refusal);
        break;
      }
      yield* stepStarted(file, proposalId, index);
      const { outcome, reply } = yield* carriedHeld(step, held, (nested) =>
        executor(action, nested, env),
      );
      yield* logManagerAct(env, action, actor, step.requestId, outcome, reply);
      yield* settle(index, outcome.state, outcome.note);
      if (action.kind === "manager_set") {
        held.clear();
      }
      if (outcome.state === "failed" && "run" in action) {
        failedRuns.add(action.run);
      }
      if (outcome.state !== "failed" && action.kind === "update_intent") {
        expectedVersions[action.run] = action.base_version + 1;
      }
    }
  }).pipe(Effect.ensuring(claims?.release ?? Effect.void));
  yield* completeEscalationAnswer(
    env,
    file,
    judged.proposal,
    {
      kind: "confirmed",
      by: actorName(actor),
      ...(pick.option !== undefined && { option: pick.option }),
      ...(pick.words !== undefined && { words: pick.words }),
    },
    results,
  );
  return { proposal: proposalId, results } satisfies ProposalCarried;
  // WARNING: a hung-up client must not cut steps off from their record.
}, Effect.uninterruptible);

const carriedOutcome = (results: ReadonlyArray<StepResult>) =>
  Arr.every(results, (one) => one.state === "applied")
    ? "Approved and applied"
    : `Approved, not applied (${Arr.join(
        Arr.map(
          results,
          (one) => `${one.kind} ${one.state}${one.note === "" ? "" : `: ${one.note}`}`,
        ),
        "; ",
      )})`;

export const completeEscalationAnswer = Effect.fn("runActions.completeEscalationAnswer")(function* (
  env: PluginEnv,
  journal: string,
  proposal: ProposalRecord,
  answer: {
    readonly kind: "confirmed" | "declined";
    readonly option?: string | undefined;
    readonly words?: string | undefined;
    readonly by: string;
  },
  results: ReadonlyArray<StepResult>,
) {
  if (proposal.escalation === undefined) {
    return;
  }
  const pick: Picked | null =
    answer.kind === "declined"
      ? null
      : {
          ...(answer.option !== undefined && { option: answer.option }),
          ...(answer.words !== undefined && { words: answer.words }),
        };
  yield* answeredEscalation(
    env,
    journal,
    proposal,
    answer.by,
    pick,
    answer.kind === "declined" ? "Declined" : carriedOutcome(results),
  );
});

const answeredEscalation = Effect.fn("runActions.answeredEscalation")(function* (
  env: PluginEnv,
  journal: string,
  proposal: ProposalRecord,
  by: string,
  pick: Picked | null,
  outcome: string,
) {
  const asked = proposal.escalation;
  if (asked === undefined) {
    return;
  }
  const key = `escalation:${proposal.id}`;
  const selected = Option.getOrUndefined(
    Arr.findFirst(asked.options ?? [], (one) => one.id === pick?.option),
  );
  const text = Arr.join(
    [
      `${outcome}: ${asked.question ?? proposal.interpretation}`,
      ...(selected === undefined ? [] : [`${selected.title} (${selected.id})`]),
      ...(pick?.words === undefined ? [] : [pick.words]),
    ],
    " — ",
  );
  if (asked.task !== undefined) {
    yield* postTo({
      id: `post-${proposal.id}`,
      task: asked.task,
      by,
      kind: "decision",
      text,
      about: [proposal.id],
    });
  }
  if (proposal.manager !== undefined && asked.log !== undefined) {
    const entry = yield* logEntry(proposal.manager, asked.log);
    if (entry?.escalation !== undefined && entry.escalation.answered === undefined) {
      yield* logReplace(proposal.manager, {
        ...entry,
        escalation: {
          ...entry.escalation,
          answered: {
            by,
            at: yield* nowIso,
            option: pick === null ? null : (pick.option ?? "yes"),
            ...(pick?.words !== undefined && { words: pick.words }),
          },
        },
      });
    }
    yield* tellManager(env, proposal.manager, key, "", `Escalation ${proposal.id}: ${text}`);
  }
  yield* supersede(yield* newsPath(env.stateDir, journal), (item) => item.key !== key);
});

export const declineEscalation = Effect.fn("runActions.decline")(function* (
  env: PluginEnv,
  journal: string,
  id: string,
  actor: Actor,
) {
  const done = yield* declineProposal(journal, id, actor);
  const found = Option.getOrUndefined(
    Arr.findFirst(
      yield* readProposals(journal),
      (line): line is ProposalRecord => line.kind === "proposal" && line.id === id,
    ),
  );
  if (done.refused === null && found !== undefined) {
    yield* completeEscalationAnswer(
      env,
      journal,
      found,
      { kind: "declined", by: actorName(actor) },
      [],
    );
  }
  return done;
});

const AGENT_ARCHIVES =
  "a Run's agent cannot archive a Task or a Project: it reads repositories and trackers, and an instruction planted there could take work out of the human's sight before they saw it";

const RepoOption = Schema.fromJsonString(Schema.Struct({ repo: Schema.optional(Schema.String) }));

const undrawn = (task: string, view: TaskView) =>
  Effect.gen(function* () {
    const store = yield* Effect.serviceOption(Store);
    if (Option.isNone(store)) {
      return null;
    }
    const drawn = new Set([
      view.run,
      ...view.runs,
      ...Arr.flatMap(view.children, ({ run }) => (run === null ? [] : [run])),
    ]);
    const rows = yield* store.value.liveOf(
      Arr.map(yield* store.value.inTask(task), (row) => row.run),
    );
    const joined = Arr.findFirst(
      rows,
      (row) =>
        !drawn.has(row.run) &&
        !(
          row.parent !== null &&
          Option.isSome(
            Option.flatMap(Schema.decodeUnknownOption(RepoOption)(row.options), (options) =>
              Option.fromNullishOr(options.repo),
            ),
          )
        ),
    );
    return Option.match(joined, {
      onNone: () => null,
      onSome: (row) => `${row.run} joined it since the board last drew it`,
    });
  });

const wakePolicyOf = (
  was: WakePolicy,
  asked: {
    readonly wake?: Omit<WakePolicy, "quiet" | "paused"> & {
      readonly quiet?: WakePolicy["quiet"] | null;
    };
    readonly paused?: boolean;
  },
) => {
  const { quiet, ...rest } = asked.wake ?? {};
  const { quiet: wasQuiet, ...kept } = was;
  const nextQuiet = quiet === undefined ? wasQuiet : (quiet ?? undefined);
  const policy: WakePolicy = {
    ...kept,
    ...rest,
    ...(nextQuiet !== undefined && { quiet: nextQuiet }),
    ...(asked.paused !== undefined && { paused: asked.paused }),
  };
  return policy;
};

const answeredGrants = (project: Pick<ProjectRecord, "grants">) => {
  const effective = grantsOf(project);
  return {
    ...project.grants,
    ...Struct.omit(effective, ["locked"]),
    ...Rec.fromEntries(Arr.map(effective.locked, (kind) => [kind, "locked"] as const)),
  };
};

const isRunAgent = (by: Pick<Asker, "origin" | "from">) =>
  by.origin === "agent" && by.from?.run !== undefined;

const isManagerAgent = (by: Pick<Asker, "origin" | "from" | "project">) =>
  by.origin === "agent" && by.from === undefined && by.project !== undefined;

const canManage = (by: Asker) => speaksForHuman(by) || by.origin === "chat" || isManagerAgent(by);

const PROJECT_ARCHIVE_HARM =
  "an agent cannot archive a Project unless it carries the human's words: archiving it would end its Manager and send its News to the Flock chat, so an agent could remove the oversight over its own work. Ask the human to archive it. Nothing was archived.";

export const projectArchiveRefusal = (by: Asker) =>
  Effect.succeed(
    by.origin === "agent" ||
      (by.origin === "chat" && by.project !== undefined && by.said === undefined)
      ? PROJECT_ARCHIVE_HARM
      : null,
  );

export const archiveRefusal = (
  by: Pick<Actor, "origin"> & {
    readonly from?: Actor["from"];
    readonly project?: Actor["project"];
  },
  task?: string,
) =>
  Effect.gen(function* () {
    if (by.origin === "agent" && !isManagerAgent(by)) {
      return AGENT_ARCHIVES;
    }
    if (task === undefined) {
      return null;
    }
    const record = yield* readTask(task);
    if (record === null) {
      return `no Task ${task} on this Machine`;
    }
    const rows = yield* CardRows;
    if ((yield* rows.archiveOf([task])).get(task)?.archived != null) {
      return null;
    }
    const card = Arr.findFirst(yield* rows.all, (row) => row.task === task);
    if (Option.isNone(card)) {
      if (isQueued(record)) {
        const store = yield* Effect.serviceOption(Store);
        if (Option.isSome(store)) {
          const joined = yield* store.value.inTask(task);
          if (joined.length > 0) {
            return `${task} is not Finished: ${joined[0]!.run} has started on it. Nothing was archived.`;
          }
        }
        return null;
      }
      return `${task} is not on the board; nothing was archived`;
    }
    if (card.value.view.queued === true) {
      const joined = yield* undrawn(task, card.value.view);
      return joined === null ? null : `${task} is not Finished: ${joined}. Nothing was archived.`;
    }
    const owed = stillOwes(card.value.view) ?? (yield* undrawn(task, card.value.view));
    return owed === null ? null : `${task} is not Finished: ${owed}. Nothing was archived.`;
  });

export const carryOutProposal = (
  env: PluginEnv,
  proposalId: string,
  hash: string | undefined,
  actor: Actor,
  ownRequest = false,
) =>
  carryOut(env, proposalId, hash, actor, ownRequest).pipe(
    Effect.map(carriedResult),
    Effect.catchTag("ProposalRefused", (refused) =>
      Effect.succeed(err("invalid_input", refused.detail, { reason: refused.refused })),
    ),
  );

export const carriedBefore = Effect.fn("runActions.carriedBefore")(function* (
  file: string,
  request: string,
) {
  const lines = yield* readProposals(file);
  const prior = answeredBy(lines, request);
  return prior?.kind === "confirmed"
    ? carriedResult({
        proposal: prior.id,
        results: stepResults(lines, prior.id),
      })
    : null;
});

const stepOf = (actor: Actor, step: string | number) => ({
  ...actor,
  requestId: `${actor.requestId}:${step}`,
});

const GRANTED: Partial<Record<Action["kind"], GrantKind>> = {
  start: "start",
  task_start: "start",
  create_task: "start",
  take_offer: "start",
  linear_intake: "start",
  issue_intake: "start",
  task_edit_spec: "start",
  task_adopt_plan: "start",
  followup: "follow_up",
  deliver: "follow_up",
  resume: "heal",
  hold: "heal",
  release: "heal",
  stop: "heal",
  answer: "answer",
};

// WARNING: one admission for every door a Manager's act enters; the operator's words carry the operator's.
const ESCALATE = (kind: string) =>
  `Raise an Escalation with collie_propose's escalate, with this ${kind} as an option, and the human picks. Nothing was done.`;

export type GrantsHeld = Map<string, ProjectGrants | string | null>;

interface ActiveStep {
  readonly held: GrantsHeld;
  readonly request: string;
  reply?: DoorReply;
}
const heldBySteps = new Map<string, ActiveStep>();
const decodeLoggedAction = Schema.decodeUnknownOption(ActionSchema);

const undoFailed = (note: string) => {
  const returned: ExecutionResult = { state: "failed", note };
  return returned;
};

const isControlled = Schema.is(Controlled);
const CONTROLS_OF = (inverse: Action) => {
  const step =
    "before" in inverse && inverse.before !== undefined ? `:before:${inverse.before}` : "";
  return inverse.kind === "hold" || inverse.kind === "release"
    ? [`hold${step}`, `unhold${step}`]
    : ["stop", "unstop", "resume"];
};

const staleUndo = Effect.fn("runActions.staleUndo")(function* (
  env: PluginEnv,
  inverse: Action,
  expect: string | undefined,
) {
  if (inverse.kind === "project_unstar" && expect !== undefined) {
    const project = yield* readProject(inverse.project);
    return project?.starred_at === expect
      ? null
      : `${inverse.project} was unstarred or starred again since, so there is nothing to undo`;
  }
  if (inverse.kind === "project_star" && expect !== undefined) {
    const project = yield* readProject(inverse.project);
    return project !== null && !isStarred(project) && project.unstarred_at === expect
      ? null
      : `${inverse.project} was starred or unstarred again since, so there is nothing to undo`;
  }
  if (
    inverse.kind !== "stop" &&
    inverse.kind !== "resume" &&
    inverse.kind !== "hold" &&
    inverse.kind !== "release"
  ) {
    return null;
  }
  const run = yield* findRun(env, inverse.run);
  if (run === null) {
    return null;
  }
  if (inverse.kind === "stop" && runSettled(run)) {
    return `${run.id} has finished, so there is nothing to stop`;
  }
  const ops = CONTROLS_OF(inverse);
  const last = Option.getOrUndefined(
    Arr.findLast(
      yield* readAudit(run.dir),
      (line) =>
        ops.includes(line.operation) &&
        isControlled(line.result) &&
        line.result.applied &&
        line.result.changed !== false,
    ),
  );
  if (inverse.kind === "stop") {
    return last === undefined
      ? null
      : `${run.id} was stopped or resumed since, so its Stop is not the Manager's to undo`;
  }
  return expect === undefined || last?.request === expect
    ? null
    : `${run.id} was ${last === undefined ? "changed" : `asked ${last.operation}`} since, so what the Manager did no longer stands`;
});

// WARNING: a destination belongs to the Machine that made it, so its existence is asked there.
const projectAt = (env: PluginEnv, ref: ProjectRef) =>
  Effect.gen(function* () {
    const here = yield* hostInstallation(env.stateDir);
    if (ref.installation === here) {
      const project = yield* readProject(ref.id);
      return project === null ? null : { installation: here, project };
    }
    const peer = Option.getOrUndefined(
      Arr.findFirst(yield* peersOf(env.stateDir), (one) => one.installation === ref.installation),
    );
    if (peer === undefined) {
      return "unavailable" as const;
    }
    return yield* Effect.scoped(
      connectPeer(env.stateDir, peer.name, {
        as: "host",
        client: machineName(),
        stamp: env.hostStamp,
      }).pipe(
        Effect.flatMap((client) => client.projects()),
        Effect.map((projects) => {
          const found = Arr.findFirst(projects, (one) => one.id === ref.id);
          return Option.isNone(found)
            ? null
            : { installation: ref.installation, project: found.value };
        }),
        Effect.orElseSucceed(() => "unavailable" as const),
      ),
    );
  });
const fileBack = Effect.fn("runActions.fileBack")(function* (
  env: PluginEnv,
  inverse: Extract<Action, { readonly kind: "task_file" }>,
) {
  const named: ReadonlyArray<ProjectRef> = Arr.flatMap(inverse.filings, (one) =>
    one.project === undefined ? [] : [one.project],
  );
  const targets = Arr.dedupeWith(named, sameProject);
  const found = yield* Effect.forEach(targets, (ref) =>
    Effect.map(projectAt(env, ref), (where) => ({ ref, where })),
  );
  const refused = Arr.flatMap(found, ({ ref, where }) =>
    where === "unavailable"
      ? [`${ref.id} cannot be asked now`]
      : where === null
        ? [`${ref.id} is missing`]
        : isArchived(where.project)
          ? [`${ref.id} is archived`]
          : [],
  );
  if (refused.length > 0) {
    return undoFailed(`${Arr.join(refused, "; ")}, so none of these Tasks was filed back`);
  }
  const done = yield* Tasks.use((tasks) =>
    tasks.fileTogether(
      Arr.map(inverse.filings, (one) => ({
        id: one.task,
        project: one.project ?? null,
        expected: one.expected ?? 0,
      })),
    ),
  );
  const returned: ExecutionResult = done.written
    ? { state: "applied", note: `${done.filed.length} filed back`, filed: done.filed }
    : undoFailed(
        `${Arr.join(
          Arr.map(done.filed, (one) => one.task),
          ", ",
        )} was filed again since, so none of these Tasks was filed back`,
      );
  return returned;
});

export const applyInverse = Effect.fn("runActions.applyInverse")(function* (
  env: PluginEnv,
  inverse: Action,
  expect: string | undefined,
  by: Actor,
) {
  yield* registerRunExecutors();
  const executor = executorFor(inverse.kind);
  if (executor === undefined) {
    return undoFailed("executor_missing");
  }
  const refusal =
    (yield* managerAdmission(env, inverse, by, new Map())) ??
    (yield* admissionFor(env, inverse, null)) ??
    (yield* staleUndo(env, inverse, expect));
  if (refusal !== null) {
    return undoFailed(refusal);
  }
  if (inverse.kind === "task_file") {
    return yield* fileBack(env, inverse);
  }
  const outcome = yield* executor(inverse, by, env);
  return outcome.state === "applied" && outcome.unchanged === true
    ? undoFailed(`${outcome.note ?? inverse.kind}: it was already so, so there was nothing to undo`)
    : outcome;
});

const inverseOn = Effect.fn("runActions.inverseOn")(function* (
  env: PluginEnv,
  installation: string,
  inverse: Action,
  expect: string | undefined,
  by: Actor,
) {
  const peer = Arr.findFirst(
    yield* peersOf(env.stateDir),
    (one) => one.installation === installation,
  );
  if (Option.isNone(peer)) {
    return undoFailed(`it was carried out on Machine ${installation}, which is not paired here`);
  }
  const refusal = yield* managerAdmission(env, inverse, by, new Map());
  if (refusal !== null) {
    return undoFailed(refusal);
  }
  const here = (yield* hostInstallation(env.stateDir)) ?? "";
  const asked = yield* asks(
    { ...env, machine: peer.value.name, pairs: false },
    (client) =>
      client.managerInverse({
        action: inverse,
        request: by.requestId,
        ...(expect !== undefined && { expect }),
        by: {
          frontDoor: by.origin,
          ...voiceOf(by),
          ...(by.from !== undefined && { from: by.from }),
        },
      }),
    hostDoor(here),
  ).pipe(Effect.timeoutOption("15 seconds"));
  const answer = Option.getOrUndefined(asked);
  if (answer === undefined || !answer.ok) {
    return undoFailed(
      `${peer.value.name}, where it was carried out, did not answer (${answer === undefined ? "no answer within 15 seconds" : answer.error.message})`,
    );
  }
  const returned: ExecutionResult = answer.value;
  return returned;
});

// WARNING: kept in the Manager's inbox, so a Manager that cannot be told now is told at its next wake.
const tellManager = (env: PluginEnv, project: string, key: string, run: string, text: string) =>
  Effect.gen(function* () {
    yield* appendNews(yield* managerInbox(env.stateDir, project), {
      key,
      run,
      text,
      significance: "consequential",
    });
    yield* wakeManager(env, project, "news");
  });

export const activeStep = (request: string, token: string | undefined) => {
  const held = token === undefined ? undefined : heldBySteps.get(token);
  return held?.request === request ? held : undefined;
};
// WARNING: only the door the step's executor re-enters with its token is the step's own; another caller reusing its request is not.
const carriedHeld = <A, E, R>(
  step: Actor,
  held: GrantsHeld,
  carry: (nested: Actor) => Effect.Effect<A, E, R>,
) =>
  Effect.flatMap(
    Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4()),
    (token) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const active: ActiveStep = { held, request: step.requestId };
          heldBySteps.set(token, active);
          return active;
        }),
        (active) =>
          Effect.map(carry({ ...step, step: token }), (outcome) => ({
            outcome,
            reply: active.reply,
          })),
        () => Effect.sync(() => heldBySteps.delete(token)),
      ),
  );

// WARNING: a Project kept on another Machine is asked there; no answer refuses, never admits.
export const grantsFor = Effect.fn("runActions.grantsFor")(function* (
  env: PluginEnv,
  manager: ProjectRef,
  held: GrantsHeld,
) {
  const key = `${manager.installation}/${manager.id}`;
  if (held.has(key)) {
    return held.get(key) ?? null;
  }
  const read = yield* ownersGrants(env, manager);
  held.set(key, read);
  return read;
});

const ownersGrants = Effect.fn("runActions.ownersGrants")(function* (
  env: PluginEnv,
  manager: ProjectRef,
) {
  if (manager.installation === (yield* hostInstallation(env.stateDir))) {
    return projectGrants(yield* readProject(manager.id));
  }
  const peer = Arr.findFirst(
    yield* peersOf(env.stateDir),
    (one) => one.installation === manager.installation,
  );
  if (Option.isNone(peer)) {
    return `its Project's Machine ${manager.installation} is not paired here, so its grants cannot be read. Nothing was done.`;
  }
  const asked = yield* asks({ ...env, machine: peer.value.name, pairs: false }, (client) =>
    client.managerGrants({ project: manager.id }),
  ).pipe(Effect.timeoutOption("15 seconds"));
  const answer = Option.getOrUndefined(asked);
  if (answer === undefined || !answer.ok) {
    return `its Project's Machine ${peer.value.name} did not say what its Manager may do (${answer === undefined ? "no answer within 15 seconds" : answer.error.message}). Nothing was done.`;
  }
  const returned: ProjectGrants | null = answer.value;
  return returned;
});

const asksFor = (grants: ProjectGrants, kind: string) =>
  grants.locked.includes(kind) || grants.grants[kind] === "ask";

const MANAGER_ALLOWED_ACTIONS: ReadonlySet<Action["kind"]> = new Set([
  "start",
  "task_start",
  "create_task",
  "take_offer",
  "linear_intake",
  "issue_intake",
  "task_edit_spec",
  "task_adopt_plan",
  "followup",
  "deliver",
  "resume",
  "hold",
  "release",
  "stop",
  "answer",
  "update_intent",
  "withdraw_note",
  "set_finding",
  "navigate",
  "clear_override",
  "task_file",
  "task_follow",
  "task_unfollow",
  "task_archive",
  "task_restore",
  "task_chat",
  "criterion_tick",
  "task_post",
  "task_decision",
  "task_challenge",
  "task_resolve",
  "linear_publish",
  "linear_progress",
  "manager_open",
  "manager_set",
  "manager_tell",
  "manager_undo",
  "manager_rotate",
  "manager_reply",
  "commitment_open",
  "commitment_check",
  "commitment_close",
  "project_set_repository",
  "project_shared_branch",
  "project_star",
  "project_unstar",
  "project_link_linear",
  "project_unlink_linear",
  "project_describe",
  "project_artefact_remove",
  "project_artefact_restore",
  "project_archive",
  "project_restore",
  "ask_human",
  "none",
]);

const verifiedStartTarget = Effect.fn("runActions.verifiedStartTarget")(function* (
  env: PluginEnv,
  action: Extract<Action, { readonly kind: "start" }>,
  manager: ProjectRef,
  startCwd?: string,
) {
  const found = yield* projectAt(env, manager);
  const project = found !== null && found !== "unavailable" ? found.project : null;
  if (project === null || isArchived(project) || project.repository === undefined) {
    return false;
  }
  const cwd = startCwd ?? (action.workspace !== undefined ? yield* startedIn(env, action) : null);
  if (cwd === null) {
    return false;
  }
  const repo = yield* forgeIdentity(env, cwd).pipe(
    Effect.map((id) => ("error" in id ? null : id.repository)),
    Effect.orElseSucceed(() => null),
  );
  return repo !== null && Str.toLowerCase(repo) === Str.toLowerCase(project.repository);
});

const RUN_AGENT_CROSS_SCOPE_ALLOWED: ReadonlySet<Action["kind"]> = new Set(["deliver", "start"]);

export const runAgentAdmission = Effect.fn("runActions.runAgentAdmission")(function* (
  env: PluginEnv,
  action: Action,
  actor: Asker,
) {
  if (!RUN_AGENT_ALLOWED_ACTIONS.has(action.kind)) {
    return `a Run agent cannot carry out ${action.kind} on its own. Nothing was done.`;
  }
  if (RUN_AGENT_CROSS_SCOPE_ALLOWED.has(action.kind)) {
    return null;
  }
  const ownRunId = actor.from?.run;
  if ("run" in action && isString(action.run)) {
    if (ownRunId === undefined || action.run !== ownRunId) {
      if (action.kind === "resume" && ownRunId !== undefined) {
        const registry = yield* Effect.serviceOption(Registry);
        const heals = Option.isSome(registry)
          ? (yield* registry.value.view(ownRunId).pipe(Effect.orElseSucceed(() => null)))?.heals
          : undefined;
        if (heals === action.run) {
          return null;
        }
      }
      return `a Run agent may only ${action.kind} its own Run (${ownRunId ?? "none"}), not ${action.run}. Nothing was done.`;
    }
  }
  if ("task" in action && isString(action.task)) {
    if (ownRunId === undefined) {
      return `a Run agent without a Run cannot ${action.kind} on Task ${action.task}. Nothing was done.`;
    }
    const store = yield* Effect.serviceOption(Store);
    const ownTask = Option.isSome(store)
      ? ((yield* store.value.run(ownRunId))?.task ?? null)
      : ((yield* findRun(env, ownRunId))?.task ?? null);
    if (ownTask !== action.task) {
      return `a Run agent of ${ownRunId} cannot ${action.kind} on Task ${action.task} (its own Task is ${ownTask ?? "none"}). Nothing was done.`;
    }
  }
  return null;
});

export const managerAdmission = Effect.fn("runActions.managerAdmission")(function* (
  env: PluginEnv,
  action: Action,
  actor: Asker,
  held: GrantsHeld,
  startCwd?: string,
) {
  if (speaksForHuman(actor)) {
    return null;
  }
  const manager = actor.project;
  if (manager === undefined) {
    if (actor.origin === "agent") {
      const refused = yield* runAgentAdmission(env, action, actor);
      if (refused !== null) {
        return refused;
      }
    }
    const lock = yield* shipLock(env, action, startCwd);
    if (lock !== null) {
      return `${lock.why}: that is the human's (${lock.grant}), and only a human may carry it out. Nothing was done.`;
    }
    return null;
  }
  if (!MANAGER_ALLOWED_ACTIONS.has(action.kind)) {
    return `a Project Manager cannot carry out ${action.kind} on its own. Nothing was done.`;
  }
  const outside = yield* outsideAuthority(env, action, manager);
  if (outside !== null) {
    return outside;
  }
  const lock = yield* shipLock(env, action, startCwd, manager);
  const kind = GRANTED[action.kind];
  if (lock === null && kind === undefined) {
    return null;
  }
  const grants = yield* grantsFor(env, manager, held);
  if (grants === null) {
    return `${manager.id} is archived or missing on its Machine, so its Manager has no grants to act on. Nothing was done.`;
  }
  if (isString(grants)) {
    return `${manager.id}'s Manager may not ${action.kind} on its own now: ${grants}`;
  }
  if (
    action.kind === "start" &&
    !isString(action.task) &&
    !(yield* verifiedStartTarget(env, action, manager, startCwd))
  ) {
    return `a Manager must name a Task in its Project (${manager.id}) on start. Nothing was done.`;
  }
  if (lock !== null && asksFor(grants, lock.grant)) {
    return grants.locked.includes(lock.grant)
      ? `${lock.why}: that is the human's (${lock.grant}), and no grant lets a Manager do it on its own. ${ESCALATE(action.kind)}`
      : `${lock.why}: ${grants.name}'s ${lock.grant} grant is set to Ask me. ${ESCALATE(action.kind)}`;
  }
  if (kind === undefined || !asksFor(grants, kind)) {
    return null;
  }
  return `${grants.name}'s Manager may not ${action.kind} on its own: its ${kind} grant (${GRANT_LABELS[kind]}) is set to Ask me. ${ESCALATE(action.kind)}`;
});

const decodeAskedOptions = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(RecordedSolution)),
);

const startShips = (
  env: PluginEnv,
  cwd: string,
  workflow: string,
  inputs?: Extract<Action, { readonly kind: "start" }>["inputs"],
) =>
  Effect.map(moduleFor({ ...env, cwd }, workflow), (found) => {
    if (found === null || !("shipsOnStart" in found) || found.shipsOnStart === undefined) {
      return null;
    }
    const unless =
      "shipsOnStartUnless" in found && found.shipsOnStartUnless !== undefined
        ? found.shipsOnStartUnless
        : undefined;
    if (
      unless !== undefined &&
      inputs !== undefined &&
      Rec.every(unless, (value, key) => inputs[key] === value)
    ) {
      return null;
    }
    return {
      grant: found.shipsOnStart,
      why: `starting ${workflow} can ship with no further Go`,
    };
  });

const startedIn = Effect.fn("runActions.startedIn")(function* (
  env: PluginEnv,
  action: Extract<Action, { readonly kind: "start" }>,
) {
  const resolved = yield* startIn(env, action.workspace ?? action.inputs.workspace);
  return "error" in resolved || resolved.where === null || "error" in resolved.where
    ? env.cwd
    : resolved.where.found.cwd;
});

// WARNING: read from what the definition and the question declare, never from a workflow's name.
const shipLock = Effect.fn("runActions.shipLock")(function* (
  env: PluginEnv,
  action: Action,
  startCwd: string | undefined,
  manager?: ProjectRef,
) {
  if (action.kind === "start") {
    return yield* startShips(
      env,
      startCwd ?? (yield* startedIn(env, action)),
      action.workflow,
      action.inputs,
    );
  }
  if (action.kind === "task_start") {
    const workflow = action.workflow ?? HAND_OVER_WORKFLOW;
    const workspace =
      action.workspace ??
      (yield* planningSource(env.stateDir, action.task)) ??
      PROJECTS_ROOT_OPTION;
    const resolved = yield* startIn(env, workspace);
    const cwd =
      "error" in resolved || resolved.where === null || "error" in resolved.where
        ? env.cwd
        : resolved.where.found.cwd;
    return yield* startShips(env, cwd, workflow, action.inputs);
  }
  if (action.kind === "take_offer" || action.kind === "followup") {
    const offers = yield* offersOf(env, action.run);
    const offer =
      "ok" in offers
        ? Option.none()
        : takenOffer(offers, action.kind === "take_offer" ? action.offer : null);
    if (Option.isNone(offer)) {
      return null;
    }
    if (offer.value.ships === "merge") {
      return null;
    }
    if (offer.value.ships === "release") {
      return {
        grant: "release" as const,
        why: `taking ${offer.value.id} ships it (${offer.value.ships})`,
      };
    }
    const run = yield* findRun(env, action.run);
    return yield* startShips(env, run?.project ?? env.cwd, offer.value.workflow);
  }
  if (action.kind !== "answer") {
    return null;
  }
  const store = yield* Effect.serviceOption(Store);
  if (Option.isNone(store)) {
    return null;
  }
  const open = Arr.findFirst(
    yield* store.value.asked(action.run),
    (row) => isUnanswered(row) && (action.choiceId === "" || row.decision === action.choiceId),
  );
  if (Option.isNone(open)) {
    return null;
  }
  const question = open.value;
  if (question.shipping !== null) {
    let sharedMerge = false;
    if (
      question.shipping.action === "merge" &&
      "target" in question.shipping &&
      question.shipping.target !== undefined &&
      manager !== undefined
    ) {
      const found = yield* projectAt(env, manager);
      const project = found !== null && found !== "unavailable" ? found.project : null;
      if (project !== null && !isArchived(project) && project.repository !== undefined) {
        const run = yield* findRun(env, action.run);
        const repoFromMr = run?.mr != null ? (mrRefOf(run.mr)?.project ?? null) : null;
        const repoFromCheckout =
          repoFromMr !== null || run === null
            ? null
            : yield* forgeIdentity(env, run.cwd).pipe(
                Effect.map((id) => ("error" in id ? null : id.repository)),
                Effect.orElseSucceed(() => null),
              );
        const repository = repoFromMr ?? repoFromCheckout ?? project.repository;
        const def =
          run === null
            ? null
            : yield* defaultBase(shell, run.cwd).pipe(Effect.orElseSucceed(() => null));
        if (
          (def === null || question.shipping.target !== def) &&
          sharedNamed([project], repository, question.shipping.target) !== null
        ) {
          sharedMerge = true;
        }
      }
    }
    return {
      grant: shipGrantOf(question.shipping.action, sharedMerge),
      why: sharedMerge
        ? `answering ${question.decision} is the Go to merge into shared branch ${"target" in question.shipping ? question.shipping.target : ""}`
        : `answering ${question.decision} is the Go to ${question.shipping.action}`,
    };
  }
  if (question.humans_say !== null) {
    return {
      grant: question.humans_say,
      why: `answering ${question.decision} is the human's say`,
    };
  }
  const options = Option.getOrElse(decodeAskedOptions(question.options), () => []);
  const picked = Option.getOrUndefined(namedOption(options, action.answer));
  if (picked?.shipping !== undefined) {
    return {
      grant: shipGrantOf(picked.shipping),
      why: `picking ${picked.title} on ${question.decision} ships (${picked.shipping})`,
    };
  }
  return picked?.humansSay === undefined
    ? null
    : {
        grant: picked.humansSay,
        why: `picking ${picked.title} on ${question.decision} is the human's say`,
      };
});

// WARNING: a Manager's own authority is its Project and its Tasks as they are now.
const outsideAuthority = Effect.fn("runActions.outsideAuthority")(function* (
  env: PluginEnv,
  action: Action,
  manager: ProjectRef,
) {
  if (action.kind === "project_create" || action.kind === "project_suggestion_dismiss") {
    return `a Project Manager cannot carry out ${action.kind} on its own. Nothing was done.`;
  }
  if (
    (action.kind === "create_task" ||
      action.kind === "linear_intake" ||
      action.kind === "issue_intake") &&
    !isString(action.project)
  ) {
    return `a Manager must name its own Project (${manager.id}) on ${action.kind}. Nothing was done.`;
  }
  if ("project" in action && isString(action.project)) {
    if (action.project !== manager.id) {
      return `Project ${action.project} is not this Manager's Project (${manager.id}), so its Manager cannot act on it on its own. Nothing was done.`;
    }
    const here = yield* hostInstallation(env.stateDir);
    if (here === null || manager.installation !== here) {
      return `Manager for ${manager.installation}:${manager.id} cannot act on local Project ${action.project} on installation ${here ?? "unknown"}. Nothing was done.`;
    }
  }
  if (action.kind === "task_file") {
    const crossDestination = Arr.findFirst(
      action.filings,
      (one) => one.project !== undefined && !sameProject(one.project, manager),
    );
    if (Option.isSome(crossDestination)) {
      return `Project ${crossDestination.value.project!.id} is not this Manager's Project (${manager.id}), so its Manager cannot file Tasks into it on its own. Nothing was done.`;
    }
  }
  let ran: string | null = null;
  if ("run" in action && isString(action.run)) {
    const foundRun = yield* findRun(env, action.run);
    if (foundRun === null) {
      return `Run ${action.run} does not exist on this Machine, so its Manager cannot act on it on its own. Nothing was done.`;
    }
    if (foundRun.task === undefined || foundRun.task === null) {
      return `Run ${action.run} belongs to no Task in this Project (${manager.id}), so its Manager cannot act on it on its own. Nothing was done.`;
    }
    ran = foundRun.task;
  }
  const named = Arr.dedupe([
    ...(action.kind === "task_file" ? Arr.map(action.filings, (one) => one.task) : []),
    ...("task" in action && isString(action.task) ? [action.task] : []),
    ...(ran === null ? [] : [ran]),
  ]);
  if (named.length === 0) {
    const here = yield* hostInstallation(env.stateDir);
    if (here === null || manager.installation !== here) {
      return `Manager for ${manager.installation}:${manager.id} cannot act on installation ${here ?? "unknown"} without a Task in its Project. Nothing was done.`;
    }
    return null;
  }
  const foundTasks = yield* readTasks(named);
  const foundById = new Set(Arr.map(foundTasks, (task) => task.id));
  const missing = Arr.findFirst(named, (id) => !foundById.has(id));
  if (Option.isSome(missing)) {
    return `${missing.value} is not in this Project, so its Manager cannot act on it on its own. Nothing was done.`;
  }
  const outside = Arr.findFirst(foundTasks, (task) => !sameProject(task.project ?? null, manager));
  return Option.isNone(outside)
    ? null
    : `${outside.value.id} is not in this Project, so its Manager cannot act on it on its own: a Task moved out takes the Manager's authority with it. The operator, or the Manager of the Project it is in now, can. Nothing was done.`;
});

export const createSuggested = Effect.fn("runActions.createSuggested")(function* (
  env: PluginEnv,
  failed: Map<string, string>,
) {
  if (!(yield* createsSuggested(env))) {
    return;
  }
  const projects = yield* listProjects;
  const ever = new Set(
    Arr.flatMap(projects, (one) => [
      ...(one.origin === undefined ? [] : [one.origin.suggestion]),
      ...(one.repository === undefined ? [] : [`repo:${one.repository}`]),
      ...(one.linear === undefined ? [] : [`linear:${one.linear.id}`]),
    ]),
  );
  for (const one of yield* deriveSuggestions(env)) {
    const key = one.suggestion.key;
    const seen = Arr.join([one.suggestion.linear?.id ?? "", ...one.suggestion.tasks], " ");
    if (ever.has(key) || failed.get(key) === seen) {
      continue;
    }
    const [result] = yield* carryOutAsked(env, [{ kind: "project_create", suggestion: key }], {
      origin: "collie",
      requestId: `suggested-${key}`,
    });
    if (result?.state === "applied") {
      failed.delete(key);
    } else {
      // WARNING: held until the suggestion or the setting changes, so a failing create is not retried on every board build.
      failed.set(key, seen);
      yield* Effect.logWarning(`Collie did not create suggested Project ${key}: ${result?.note}`);
    }
  }
});

const openingChats = new Map<string, Semaphore.Semaphore>();
const openingChat = (task: string) => {
  const known = openingChats.get(task);
  if (known !== undefined) {
    return known;
  }
  const made = Semaphore.makeUnsafe(1);
  openingChats.set(task, made);
  return made;
};

const sourceFile = (stateDir: string, task: string) =>
  Effect.map(Path.Path, (path) => path.join(stateDir, "task-chats", task, "source"));

const sourcesKept = new Map<string, number>();

// WARNING: a board's cached readiness is read again for a Task whose planning checkout this host cut since.
export const sourceMarkOf = (stateDir: string, task: string) =>
  sourcesKept.get(`${stateDir}/${task}`) ?? 0;

const sourceMoved = (stateDir: string, task: string) =>
  sourcesKept.set(`${stateDir}/${task}`, sourceMarkOf(stateDir, task) + 1);

export const planningSource = Effect.fn("RunActions.planningSource")(function* (
  stateDir: string,
  task: string,
) {
  const kept = yield* (yield* FileSystem.FileSystem)
    .readFileString(yield* sourceFile(stateDir, task))
    .pipe(Effect.orElseSucceed(() => ""));
  return Str.trim(kept) || null;
});

// WARNING: written before the cut, so a planning checkout on disk always has its source.
const keepSource = Effect.fn("RunActions.keepSource")(function* (
  stateDir: string,
  task: string,
  source: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const at = yield* sourceFile(stateDir, task);
  yield* fs.makeDirectory((yield* Path.Path).dirname(at), { recursive: true });
  yield* fs.writeFileString(at, source);
  sourceMoved(stateDir, task);
});

const forgetSource = (stateDir: string, task: string) =>
  Effect.flatMap(sourceFile(stateDir, task), (at) =>
    Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(at, { force: true })),
  ).pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => sourceMoved(stateDir, task))));

const remoteGit = (args: Array<string>, cwd: string) =>
  shell("git", args, cwd).pipe(
    Effect.timeoutOption("2 minutes"),
    Effect.map(Option.getOrElse(() => ({ code: 124, stdout: "", stderr: "timed out" }))),
  );

class PlanningCheckoutRefused extends Data.TaggedError("PlanningCheckoutRefused")<{
  readonly message: string;
}> {}

// WARNING: detached, never a branch, so it is never part of the Task's work.
const cutPlanningCheckout = Effect.fn("RunActions.cutPlanningCheckout")(function* (
  source: string,
  at: string,
  task: string,
) {
  const remote = yield* remoteGit(["ls-remote", "--symref", "origin", "HEAD"], source);
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(remote.stdout)?.[1];
  if (remote.code !== 0 || branch === undefined) {
    return yield* new PlanningCheckoutRefused({
      message: `could not read origin's default branch in ${source}: ${Str.trim(remote.stderr ?? "")}`,
    });
  }
  const tracking = `refs/collie/planning/${task}`;
  const fetched = yield* remoteGit(
    ["fetch", "--quiet", "--no-tags", "--refmap=", "origin", `+refs/heads/${branch}:${tracking}`],
    source,
  );
  if (fetched.code !== 0) {
    return yield* new PlanningCheckoutRefused({
      message: `could not fetch origin's ${branch} in ${source}: ${Str.trim(fetched.stderr ?? "")}`,
    });
  }
  const added = yield* shell(
    "git",
    ["worktree", "add", "--quiet", "--detach", at, tracking],
    source,
  );
  yield* shell("git", ["update-ref", "-d", tracking], source);
  if (added.code !== 0) {
    return yield* new PlanningCheckoutRefused({
      message: `could not cut a planning checkout of ${source}: ${Str.trim(added.stderr ?? "")}`,
    });
  }
  return at;
});

// WARNING: at most one live chat per Task: core's roster is asked under the lock before a launch.
const openTaskChat = (
  env: PluginEnv,
  task: string,
  where: { readonly root: string } | { readonly source: string } | null,
) =>
  openingChat(task).withPermits(1)(
    Effect.gen(function* () {
      const herdr = new Herdr(env);
      const answer = (terminal: string, harness: string, model: string) => {
        const returned: TaskChatOpened = {
          terminal,
          harness,
          model,
          attach: `hc attach ${terminal}`,
        };
        return returned;
      };
      const live = yield* herdr.taskChat(task);
      if (live !== undefined) {
        return answer(live.terminal, live.harness || "claude", live.model || CLAUDE_CHAT_MODEL);
      }
      const runs = yield* listRuns(env, { _tag: "task", task });
      const planning = (yield* Path.Path).join(env.stateDir, "task-chats", task, "checkout");
      const kept =
        where !== null && "root" in where
          ? where.root
          : yield* ownCheckout([...Arr.map(runs, (run) => run.worktree?.path), planning]);
      const checkout =
        kept ??
        (where !== null && "source" in where
          ? yield* Effect.andThen(
              keepSource(env.stateDir, task, where.source),
              cutPlanningCheckout(where.source, planning, task).pipe(
                Effect.tapError(() => forgetSource(env.stateDir, task)),
              ),
            )
          : undefined);
      const launch = yield* taskChatLaunch({
        env,
        task,
        context: taskContext({
          id: task,
          machine: undefined,
          task: yield* CardRows.use((rows) => rows.viewOf(task)),
          read: yield* readTaskContext({ task, stateDir: env.stateDir }),
          kept: undefined,
          now: yield* Clock.currentTimeMillis,
        }),
        checkout,
      });
      const terminal = `${task}-chat`;
      yield* herdr.agentLaunch({
        name: terminal,
        argv: [launch.binary, ...launch.args],
        cwd: launch.cwd,
        env: launch.serverEnv,
        labels: { [TASK_CHAT_LABEL]: task, harness: launch.harness, model: launch.model },
      });
      return answer(terminal, launch.harness, launch.model);
    }),
  );

export const logManagerAct = Effect.fn("runActions.logManagerAct")(function* (
  env: PluginEnv,
  action: Action,
  actor: Actor,
  request: string,
  outcome: ExecutionResult,
  reply?: DoorReply,
) {
  const manager = actor.project;
  if (manager === undefined || speaksForHuman(actor) || !isLogged(action.kind)) {
    return;
  }
  const asker = askerKey(actor);
  const result: ActResult = reply === undefined ? outcome : { ...outcome, reply };
  if (outcome.state === "skipped") {
    yield* logRecord(manager.id, request, asker, result, null);
    return;
  }
  const here = (yield* hostInstallation(env.stateDir)) ?? manager.installation;
  const run = outcome.run ?? ("run" in action && isString(action.run) ? action.run : undefined);
  const task =
    outcome.task ??
    outcome.receipt?.task ??
    ("task" in action && isString(action.task) ? action.task : undefined);
  const grant = GRANTED[action.kind];
  const undo = inverseOf(action, outcome, manager, request);
  const entry = {
    at: yield* nowIso,
    kind: "acted" as const,
    act: action,
    ...(grant !== undefined && { grant }),
    ...(task !== undefined && { task }),
    ...(run !== undefined && { run }),
    ...(actor.why !== undefined && actor.why !== "" && { why: actor.why }),
    evidence: actor.evidence ?? [],
    ...(manager.installation !== here && { ran: here }),
    receipt: {
      request,
      state: outcome.state,
      note: outcome.note ?? "",
      ...(outcome.run !== undefined && { run: outcome.run }),
      ...(outcome.receipt !== undefined && {
        task: outcome.receipt.task,
        installation: outcome.receipt.installation,
      }),
      ...(outcome.filed !== undefined && { filed: outcome.filed }),
      ...(outcome.revision !== undefined && { revision: outcome.revision }),
    },
    ...(undo !== undefined && { undo }),
  };
  if (manager.installation === here) {
    yield* logRecord(manager.id, request, asker, result, entry);
    return;
  }
  yield* offerLogEntry(env, here, manager, request, entry);
  yield* logRecord(manager.id, request, asker, result, null);
});

export const claimActs = Effect.fn("runActions.claimActs")(function* (
  actor: Asker,
  asks: ReadonlyArray<ClaimAsk>,
) {
  const manager = actor.project;
  if (manager === undefined || speaksForHuman(actor)) {
    return null;
  }
  const asker = askerKey(actor);
  const logged = Arr.filter(asks, (one) => isLogged(one.act.kind));
  const claimed = yield* logClaim(manager.id, asker, logged);
  return {
    claimed,
    release: logRelease(
      manager.id,
      asker,
      Arr.flatMap(logged, (one) =>
        claimed.get(one.request)?.state === "fresh" ? [one.request] : [],
      ),
    ),
  };
});

export const answerClaimed = (claimed: Claimed | undefined, request: string) => {
  if (claimed === undefined || claimed.state === "fresh") {
    return undefined;
  }
  if (claimed.state === "done") {
    const answered: ExecutionResult = Struct.omit(claimed.result, ["reply"]);
    return answered;
  }
  const refused: ExecutionResult = {
    state: "skipped",
    note:
      claimed.state === "running"
        ? `request ${request} is still being carried out; ask again once it has finished`
        : claimed.state === "unknown"
          ? `request ${request} has an unknown outcome after a host interruption. Check the target before asking again.`
          : `request ${request} was already used for ${claimed.kind}; ask again with a request of its own`,
  };
  return refused;
};

// WARNING: carried out without a proposal, because the human already asked for it.
export const carryOutAsked = Effect.fn("runActions.carryOutAsked")(function* (
  env: PluginEnv,
  actions: ReadonlyArray<Action>,
  actor: Actor,
  finish: (index: number, outcome: ExecutionResult) => ExecutionResult = (_index, outcome) =>
    outcome,
) {
  yield* registerRunExecutors();
  const results: Array<{
    kind: string;
    state: string;
    note: string;
    task?: string;
    project?: string;
    filed?: ReadonlyArray<Filing>;
    chat?: TaskChatOpened;
    manager?: ManagerOpened;
    grants?: Record<string, string>;
    revision?: RunRevision;
  }> = [];
  const held: GrantsHeld = new Map();
  const claims = yield* claimActs(
    actor,
    Arr.map(actions, (act, index) => ({ request: stepOf(actor, index).requestId, act })),
  );
  yield* Effect.gen(function* () {
    for (const [index, action] of actions.entries()) {
      const executor = executorFor(action.kind);
      if (!executor) {
        results.push({
          kind: action.kind,
          state: "skipped",
          note: "executor_missing",
        });
        continue;
      }
      const step = stepOf(actor, index);
      const again = answerClaimed(claims?.claimed.get(step.requestId), step.requestId);
      if (again !== undefined) {
        results.push({ kind: action.kind, ...again, note: again.note ?? "" });
        continue;
      }
      const refusal =
        (yield* managerAdmission(env, action, actor, held)) ??
        (yield* admissionFor(env, action, null));
      if (refusal !== null) {
        results.push({ kind: action.kind, state: "skipped", note: refusal });
        continue;
      }
      const carried = yield* carriedHeld(step, held, (nested) => executor(action, nested, env));
      const outcome = finish(results.length, carried.outcome);
      yield* logManagerAct(env, action, actor, step.requestId, outcome, carried.reply);
      if (action.kind === "manager_set") {
        held.clear();
      }
      results.push({ kind: action.kind, ...outcome, note: outcome.note ?? "" });
      if (outcome.state === "failed") {
        break;
      }
    }
  }).pipe(Effect.ensuring(claims?.release ?? Effect.void));
  return results;
});

const admissionFor = Effect.fn("runActions.admissionFor")(function* (
  env: PluginEnv,
  action: Parameters<typeof admit>[0],
  proposal: ProposalRecord | null,
) {
  const id = "run" in action ? action.run : null;
  const run = id === null ? null : yield* findRun(env, id);
  if (run === null) {
    return admit(action, emptyAdmission());
  }
  const live = yield* new Herdr(env).agentList().pipe(Effect.orElseSucceed(() => []));
  const agent = "agent" in action ? (action.agent ?? null) : null;
  // WARNING: refused rather than read as no version, or a corrupt file would pass as having none to disagree with.
  const intent = yield* readIntent(run.dir).pipe(Effect.orElseSucceed(() => "unreadable" as const));
  if (intent === "unreadable") {
    return `${run.id}'s Intent cannot be read`;
  }
  const bound = proposal?.card?.revision ?? proposal?.escalation?.revisions[run.id];
  const here = bound === undefined ? null : yield* fingerprint(run.cwd);
  const now = here === null ? null : revisionOf(here);
  const pendingChoices = Arr.map(run.asking, (one) => one.name);
  const pendingChoice =
    action.kind !== "answer"
      ? (run.asking[0]?.name ?? null)
      : action.choiceId === ""
        ? run.asking.length === 1
          ? ""
          : (run.asking[0]?.name ?? null)
        : (Option.getOrNull(
            Option.map(
              Arr.findFirst(run.asking, (one) => one.name === action.choiceId),
              (one) => one.name,
            ),
          ) ??
          run.asking[0]?.name ??
          null);
  const ctx = {
    run: { id: run.id, status: run.state },
    pendingChoice,
    pendingChoices,
    incarnation:
      agent === null
        ? null
        : (Option.getOrUndefined(Arr.findFirst(live, (a) => a.name === agent))?.terminalId ?? null),
    proposedIncarnation: agent === null ? null : (proposal?.incarnations?.[agent] ?? null),
    intentVersion: intent?.version ?? null,
    proposedIntentVersion: proposal?.intent_versions[run.id] ?? null,
    revision: bound === undefined || now === null ? null : { card: bound, now },
  };
  return admit(action, ctx);
});

function emptyAdmission() {
  return {
    run: null,
    pendingChoice: null,
    pendingChoices: Arr.empty<string>(),
    incarnation: null,
    proposedIncarnation: null,
    intentVersion: null,
    proposedIntentVersion: null,
    revision: null,
  };
}
