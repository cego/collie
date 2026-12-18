import type { Verification } from "./verify-model";
import { Artefacts, projectOwner } from "./artefacts";
import type { Owner } from "./artefacts";

import * as Arr from "effect/Array";
import * as Str from "effect/String";
import type { PlatformServices } from "./platform";
import type { Exit, PubSub } from "effect";
import { Context, Deferred, Effect, Option, Path, Schema, Semaphore, Stream } from "effect";
import { RunModel } from "./run-model";
import { MovedFacts } from "./store-writes";
import type { Records } from "./records";
import { FINISHED_STEPS, recordChanges, recordFlow } from "./record";
import { Foreground } from "./foreground";
import { Host } from "./sdk";
import {
  terminalStatus,
  Registry,
  Reliance,
  runDir,
  evidenceDir,
  STOP,
  revisionOf,
} from "./engine";
import type { HostServices, RunView } from "./engine";
import { ModuleRevisions } from "./module-revisions";
import { CheckProcesses } from "./check-processes";
import { lastLinesOf } from "./checks";
import { faceOf, fullOf } from "./card-face";
import { Collecting } from "./collecting";
import { runLog } from "./agent-end";
import { healParks, recoverParks } from "./park-recovery";
import { Notifier } from "./notify";
import { machineMemory } from "./memory";
import { Usage } from "./usage";
import { HarnessCatalogues } from "./catalogue";
import { Schedules } from "./schedules";
import { askerKey, once, readAudit, recordAudit, trimAudit } from "./audit";
import { isSettled } from "./herdr";
import { taskOffers } from "./offers";
import type { Offer } from "./offers";
import { ownedMrs } from "./board";
import { mrOf, readForge } from "./merges";
import type { MrPanels } from "./merges";
import { mrIdIn, projectHere, shell } from "./mr";
import { takeUp } from "./take-up";
import { ForgeHttp } from "./forge/http";
import {
  Controlled,
  mrIdProject,
  HostRefused,
  StaleAct,
  PROTOCOL,
  readinessOfRun,
  readMrRef,
  ProposalRefused,
  RequestConflict,
  Started,
} from "./board-model";
import type { Disposition, RunRevision, Toasted, FrontDoor, Where } from "./board-model";
import { publishBoard } from "./publication";
import { refRuns, qualifiedRuns } from "./disposition";
import { machineHerd } from "./steering";
import {
  AllowUnstartedProposalResume,
  answeredBy,
  journalOf,
  speaksForHuman,
  read as readProposals,
} from "./proposals";
import type { ProposalLine, ProposalRecord, Asker, Picked } from "./proposals";
import { createSuggested } from "./run-actions";
import type { carryOut } from "./run-actions";
import type { TaskRuns } from "./backlog";
import { readTask } from "./task";
import { readProject } from "./project";
import { reason } from "./naming";
import { SESSION_STORES } from "./own-words";
import { configValue, readConfig } from "./config";
import { machineName, peersOf } from "./peers";
import { operationsOf } from "./launches";
import { factsOfView } from "./runs";
import type { RunFacts } from "./runs";
import { Store } from "./store";
import { liveHerds } from "./herds";
import { stringifyJson } from "./json";

import {
  ACT_REVISIONS_KEPT,
  BOARD_OUTBOX_BYTES,
  BUILD,
  attachedAs,
  stampIn,
  voiceIn,
} from "./host-rpcs";
import type { Declared, Development, ServedFrontDoorRpcs } from "./host-rpcs";
import { SharedBoard, recordSources } from "./host-board";
import { ASK_TIMEOUT, connectPeer } from "./host-client";

export type FrontDoorHandlerMap = Parameters<typeof ServedFrontDoorRpcs.of>[0];

export const CLEANUP_TRAIL = 50;

export const SETTINGS_TRAIL = 50;
export const HELLE_TRAIL = 200;
export const DEFINITIONS_TRAIL = 50;
export const USAGE_TRAIL = 200;
export const FILES_TRAIL = 1000;
export const UPLOADS_TRAIL = 1000;
export const Written = Schema.Struct({ path: Schema.String, bytes: Schema.Int });
export const Edited = Schema.Struct({ path: Schema.String, replaced: Schema.Int });

// WARNING: A Herd's key names one directory under the state directory, never above it.
export const isHerdName = (herd: string) => herd !== "." && herd !== ".." && /^[^/\\]+$/.test(herd);

const finishTakenOver = (stateDir: string) =>
  Effect.gen(function* () {
    const checks = yield* CheckProcesses;
    const { finishCheck, noVerdict } = yield* Effect.promise(() => import("./verify"));
    const { noteVerification } = yield* Effect.promise(() => import("./metrics"));
    const followed = new Map<string, Deferred.Deferred<Verification, HostRefused>>();
    for (const record of yield* checks.takenOver) {
      if (record.by !== "agent") {
        continue;
      }
      const done = yield* Deferred.make<Verification, HostRefused>();
      followed.set(record.id, done);
      yield* Effect.scoped(
        checks.claim(record.id).pipe(
          Effect.flatMap((running) =>
            running === null
              ? Effect.never
              : running.collected(
                  running.exit.pipe(Effect.mapError(noVerdict(record.name, "exit status", "read"))),
                ),
          ),
          Effect.flatMap((exit) => finishCheck(record.id, record.name, exit)),
        ),
      ).pipe(
        Effect.tap((verification) =>
          noteVerification(evidenceDir(stateDir, record.run), verification),
        ),
        Effect.mapError((cause) => new HostRefused({ reason: `invalid_state: ${cause.why}` })),
        Effect.exit,
        Effect.flatMap((exit) => Deferred.done(done, exit)),
        Effect.forkScoped,
      );
    }
    return followed;
  });

export const newsOwner = Effect.fn("Host.newsOwner")(function* (runId: string) {
  const run = yield* Store.use((store) => store.run(runId));
  const task = run === null || run.task === null ? null : yield* readTask(run.task);
  return task?.project ?? null;
});

export const frontDoorContext = (
  dir: string,
  installation: string,
  development: Development,
  panels: MrPanels,
  declared: Declared,
  stamp: string,
  toasted: PubSub.PubSub<Toasted>,
  reconnects: Effect.Effect<number>,
  userDirMoved: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    const layerScope = yield* Effect.scope;
    const checks = yield* CheckProcesses;
    const offerShared = Effect.asVoid(Effect.forkIn(userDirMoved, layerScope));
    const hosted = yield* Effect.context<HostServices | Registry>();
    const reliance = yield* Reliance;
    const facts = Option.getOrUndefined(yield* Effect.serviceOption(MovedFacts));
    const {
      env,
      herdr,
      bun,
      manualSweepers,
      listed,
      changed,
      writes,
      projected,
      projectsOf,
      nudged,
      nudges,
      ...shared
    } = yield* SharedBoard;
    const taskRuns: TaskRuns = (tasks) =>
      registry.scoped({ _tag: "tasks", tasks }).pipe(Effect.map(Arr.map(shared.factsOf)));
    const collecting = yield* Collecting;
    const forgeHttp = yield* ForgeHttp;
    const failedSuggestions = new Map<string, string>();
    const creating = yield* Semaphore.make(1);
    const createWaiting = createSuggested(env, failedSuggestions).pipe(
      creating.withPermits(1),
      Effect.provideContext(bun),
      Effect.ignore({ log: "Warn" }),
    );
    yield* Effect.forkScoped(
      shared.built.pipe(
        Stream.filter(({ board }) => board.suggestions.length > 0),
        Stream.runForEach(() => createWaiting),
      ),
    );
    const first = projected();
    const projectedAt = shared.noted();
    const head = liveHerds(herdr, env).pipe(
      Effect.map((sessions) => ({
        installation,
        build: BUILD,
        ...development,
        protocol: PROTOCOL,
        files: true,
        artefacts: true,
        taskChatText: true,
        herds: Arr.flatMap(sessions, ({ herd }) => (herd === null ? [] : [{ id: herd }])),
      })),
      Effect.provideContext(bun),
      Effect.orDie,
    );
    const boards = Stream.concat(
      first === null
        ? Stream.empty
        : Stream.fromEffect(
            projectsOf(first).pipe(
              Effect.provideContext(bun),
              Effect.orDie,
              // WARNING: the projection covers only what the host saw at startup, so a post-restart write waits for a real build.
              Effect.map((projects) => ({
                covers: projectedAt,
                board: { tasks: first, projects },
              })),
            ),
          ),
      shared.built.pipe(
        Stream.map(({ covers, board }) => ({
          covers,
          board: {
            tasks: board.views,
            projects: board.projects,
            suggestions: board.suggestions,
          },
        })),
      ),
    );
    const published = yield* publishBoard({
      head,
      boards,
      noted: shared.noted,
      bound: BOARD_OUTBOX_BYTES,
      prepare: (board) =>
        Effect.map(
          Effect.forEach(board.tasks, (view) => fullOf(view, lastLinesOf)),
          (tasks) => ({ ...board, tasks }),
        ),
    });
    const faces = yield* publishBoard({
      head,
      boards,
      noted: shared.noted,
      bound: BOARD_OUTBOX_BYTES,
      prepare: (board) => Effect.succeed({ ...board, tasks: Arr.map(board.tasks, faceOf) }),
    });
    const usage = yield* Usage;
    const harnesses = yield* HarnessCatalogues;
    const schedules = yield* Schedules;
    const artefacts = yield* Artefacts;
    // WARNING: Trimming rewrites the trail through one temporary file: one read records at a time.
    const recordingUsage = yield* Semaphore.make(1);
    const recordingShell = yield* Semaphore.make(1);
    // WARNING: Two doors acknowledging at once must still leave one seen line.
    const seeing = yield* Semaphore.make(1);
    // WARNING: Kept for the host's life: evict by age if a host lives for months.
    const record = yield* recordSources({ panels });
    const model = Option.getOrUndefined(yield* Effect.serviceOption(RunModel));
    const told = (paths: ReadonlyArray<string>) =>
      Effect.forEach(
        paths,
        (path) =>
          Effect.gen(function* () {
            if (Str.startsWith(`${env.stateDir}/`)(path)) {
              if (model !== undefined) {
                yield* model.invalidate(path);
              }
              return;
            }
            if (Str.startsWith(`${env.userDir}/`)(path)) {
              yield* offerShared;
            }
            const at = Str.lastIndexOf("/workflows")(path);
            if (Option.isNone(at)) {
              return;
            }
            const dir = Str.slice(0, at.value + "/workflows".length)(path);
            const rows = yield* ModuleRevisions;
            yield* rows.put(dir, yield* revisionOf(dir));
          }),
        { discard: true },
      );
    // WARNING: a retried request answers with the revision it first had; read anew it would be the Run's current one.
    const actRevisions = new Map<string, RunRevision>();
    const revisionOfAct = (request: string, index: number, now: RunRevision) => {
      const key = `${request}#${index}`;
      const first = actRevisions.get(key);
      if (first !== undefined && first.epoch === now.epoch) {
        return first;
      }
      if (actRevisions.size >= ACT_REVISIONS_KEPT) {
        const oldest = actRevisions.keys().next();
        if (oldest.done !== true) {
          actRevisions.delete(oldest.value);
        }
      }
      actRevisions.set(key, now);
      return now;
    };
    const { serve } = yield* Foreground;
    const stepStill = (run: string, step: string | undefined, shown: RunRevision | undefined) =>
      Effect.gen(function* () {
        if (shown === undefined || step === undefined || record === undefined) {
          return;
        }
        const flow = yield* recordFlow(record, run).pipe(
          Effect.provideContext(bun),
          Effect.orElseSucceed(() => null),
        );
        const node = Option.getOrUndefined(
          Option.flatMap(
            Arr.findFirst(flow?.lanes ?? [], (lane) => lane.run === run),
            (lane) => Arr.findFirst(lane.nodes, (one) => one.id === step),
          ),
        );
        if (node === undefined || !FINISHED_STEPS.has(node.state)) {
          return;
        }
        const { model } = record;
        const at = model.finishedAt(run, step, model.revision(run).seq);
        if (shown.epoch !== model.epoch || at > shown.seq) {
          return yield* new StaleAct({
            run,
            step,
            reason: `${node.title} has finished since the record you acted on was shown`,
          });
        }
      });
    const followed = yield* finishTakenOver(env.stateDir).pipe(Effect.provideContext(hosted));
    const stampOf = (client: { readonly id: number }) => stampIn(declared, client);
    const doorOf = (client: { readonly id: number }) => stampOf(client).origin;
    const askerOf: (client: { readonly id: number }) => Asker = (client) => ({
      origin: doorOf(client),
      ...voiceIn(declared, client),
    });
    const whoOf = (client: { readonly id: number }) => ({
      ...askerOf(client),
      ...stampOf(client),
    });
    const parkHealedBy = (client: { readonly id: number }) =>
      Effect.gen(function* () {
        const who = stampOf(client);
        if (who.origin !== "agent" || who.from?.run === undefined) {
          return undefined;
        }
        const view = yield* registry.view(who.from.run).pipe(Effect.orElseSucceed(() => null));
        if (view?.heals === undefined) {
          return undefined;
        }
        return Option.getOrElse(
          Schema.decodeUnknownOption(Schema.String)(view.input["park"]),
          () => "",
        );
      });
    const closedTo = (client: { readonly id: number }) =>
      whoOf(client).origin === "desktop"
        ? []
        : Arr.map(SESSION_STORES, (store) => `${env.home}/${store}`);
    // WARNING: An agent settled while Collie waits on its Output is told its verify ended, or it waits forever.
    const toldVerifyEnded = (client: { readonly id: number }, verified: Verification) => {
      const asker = whoOf(client);
      const { run, agent } = asker.from ?? {};
      if (asker.origin !== "agent" || run === undefined || agent === undefined) {
        return Effect.void;
      }
      return Effect.gen(function* () {
        if (!(yield* collecting.has(run, agent))) {
          return;
        }
        if (!isSettled(yield* herdr.agentStatus(agent).pipe(Effect.provideContext(bun)))) {
          return;
        }
        yield* registry.steer({
          runId: run,
          agent,
          mode: "boundary",
          request: `verify-${verified.id}`,
          text: `Your collie verify "${verified.name}" ended: ${verified.result} (exit ${verified.exit}) at ${verified.end.head_sha}. Its log: ${verified.log ?? "none kept"}`,
        });
      }).pipe(
        Effect.catch((cause) =>
          runLog(
            env.stateDir,
            run,
          )(`${agent}: could not be told its verify ${verified.id} ended (${reason(cause)})`).pipe(
            Effect.provideContext(bun),
            Effect.ignore,
          ),
        ),
      );
    };
    type Carrying = ReturnType<typeof carryOut>;
    type Carried = Exit.Exit<Effect.Success<Carrying>, Effect.Error<Carrying>>;
    const carrying = new Map<string, Deferred.Deferred<Carried>>();
    const carryingProposals = new Map<string, number>();
    const carryingKey = (proposal: string, request: string, pick: Picked) =>
      stringifyJson([proposal, request, pick.option ?? null, pick.words ?? null]);
    const carriedBy = (proposal: string, request: string, pick: Picked) => {
      const running = carrying.get(carryingKey(proposal, request, pick));
      return running === undefined ? null : Effect.flatten(Deferred.await(running));
    };
    const carryProposal = (proposal: string, request: string, pick: Picked, run: () => Carrying) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const running = carriedBy(proposal, request, pick);
          if (running !== null) {
            return yield* running;
          }
          const active = carryingProposals.get(proposal) ?? 0;
          if (active > 0) {
            return yield* new ProposalRefused({
              refused: "not_pending",
              detail: `"${proposal}" is already confirmed`,
            });
          }
          const allowUnstarted = true;
          carryingProposals.set(proposal, active + 1);
          const done = yield* Deferred.make<Carried>();
          carrying.set(carryingKey(proposal, request, pick), done);
          const exit = yield* Effect.exit(
            run().pipe(Effect.provideService(AllowUnstartedProposalResume, allowUnstarted)),
          );
          const remaining = (carryingProposals.get(proposal) ?? 1) - 1;
          if (remaining <= 0) {
            carryingProposals.delete(proposal);
          } else {
            carryingProposals.set(proposal, remaining);
          }
          carrying.delete(carryingKey(proposal, request, pick));
          yield* Deferred.succeed(done, exit);
          return yield* exit;
        }),
      );
    // WARNING: In the host's scope: a caller that stops waiting leaves the control running.
    const controls = yield* Effect.scope;
    const controlling = new Map<
      string,
      {
        readonly operation: string;
        readonly asked: string;
        readonly joined: Effect.Effect<typeof Controlled.Type, HostRefused | RequestConflict>;
      }
    >();
    const askerEnv = (client: { readonly id: number }) => ({
      ...env,
      hostStamp: stamp,
      asker: whoOf(client),
    });
    const trail = (runId: string) => runDir(env.stateDir, runId);
    const askersHerd = (client: { readonly id: number }) =>
      machineHerd(askerEnv(client)).pipe(Effect.orElseSucceed(() => null));
    // WARNING: A host that dies between acting and recording leaves that one unrecorded.
    const fresh = <A extends { readonly fresh: boolean }, I extends Schema.Json, E>(
      runId: (value: A) => string,
      line: {
        readonly operation: string;
        readonly request: string;
        readonly origin: FrontDoor;
        readonly from?: Where | undefined;
        readonly asked?: Schema.Json | undefined;
        readonly result: Schema.Codec<A, I>;
      },
      act: Effect.Effect<A, E, HostServices>,
    ) =>
      act.pipe(
        Effect.tap((value) =>
          value.fresh
            ? recordAudit(trail(runId(value)), { ...line, value }).pipe(Effect.orDie)
            : Effect.void,
        ),
        Effect.provideContext(hosted),
      );
    const attachedFor = <A, E, R>(
      paths: ReadonlyArray<string> | undefined,
      act: (asked: { readonly attachments: Schema.Json } | undefined) => Effect.Effect<A, E, R>,
    ) =>
      attachedAs(null, paths).pipe(
        Effect.provideContext(bun),
        Effect.flatMap((attached) =>
          act(attached === undefined ? undefined : { attachments: attached }),
        ),
      );
    const known = (runId: string) =>
      registry.view(runId).pipe(
        Effect.filterOrFail(
          (view) => view !== null,
          () => new HostRefused({ reason: `no Run ${runId}` }),
        ),
      );
    interface OwnedBy {
      readonly facts: Owner;
      readonly run: RunFacts | undefined;
      readonly trail: string;
      readonly address: { readonly owner: string; readonly run?: string };
    }
    // WARNING: a Project's artefacts are kept with its own audit, never in a Run's directory.
    const ownerAsked = (asked: { readonly runId?: string; readonly project?: string }) => {
      const { runId, project } = asked;
      if ((runId === undefined) === (project === undefined)) {
        return Effect.fail(
          new HostRefused({
            reason: "Name either a Run or a Project, not both or neither",
          }),
        );
      }
      if (runId !== undefined) {
        return Effect.map(known(runId), (view) => {
          const run = factsOfView(env.stateDir, view);
          const owned: OwnedBy = {
            facts: run,
            run,
            trail: trail(runId),
            address: { owner: runId, run: runId },
          };
          return owned;
        });
      }
      return readProject(project!).pipe(
        Effect.filterOrFail(
          (found) => found !== null,
          () => new HostRefused({ reason: `No Project "${project}" here.` }),
        ),
        Effect.map((found) => {
          const facts = projectOwner(env.stateDir, found.id);
          const owned: OwnedBy = {
            facts,
            run: undefined,
            trail: facts.dir,
            address: { owner: found.id },
          };
          return owned;
        }),
      );
    };
    const mrsOfTask = (view: RunView) =>
      Effect.gen(function* () {
        const runs =
          view.task === null ? [view] : yield* registry.scoped({ _tag: "task", task: view.task });
        return yield* ownedMrs(Arr.map(runs, (one) => factsOfView(env.stateDir, one)));
      }).pipe(Effect.provideContext(bun));
    const offersOn = Effect.fn("Host.offersOn")(function* (runId: string) {
      const own = yield* registry.offers(runId);
      const view = yield* registry.view(runId);
      const mrs = view === null ? [] : yield* mrsOfTask(view);
      if (mrs.length < 2) {
        return own;
      }
      const owned = yield* Effect.forEach(mrs, (one) =>
        registry.offers(one.owner).pipe(
          Effect.orElseSucceed(() => {
            const returned: ReadonlyArray<Offer> = [];
            return returned;
          }),
          Effect.map((offers) => ({
            run: one.owner,
            named: one.short,
            offers,
          })),
        ),
      );
      return taskOffers(runId, own, owned);
    });
    const disposedOn = (kind: Disposition["kind"], ref: string) =>
      Effect.fn("Host.disposedOn")(function* (view: RunView) {
        const asked = { run: view.runId, ref };
        const said = Str.toLowerCase(Str.trim(ref));
        if (said === "") {
          return asked;
        }
        // WARNING: for superseded, --ref names what replaced this Run (another MR/Run), never which MR of this Task to reroute onto.
        if (kind === "superseded") {
          return asked;
        }
        const mrs = yield* mrsOfTask(view);
        const id = yield* mrIdIn(ref, view.cwd, shell);
        const named = Arr.findFirst(
          mrs,
          (one) =>
            one.id === id ||
            Str.toLowerCase(one.short) === said ||
            Str.toLowerCase(one.label) === said,
        );
        if (Option.isSome(named)) {
          return { run: named.value.owner, ref: named.value.id };
        }
        const anMr = id !== null || (readMrRef(ref) ?? readMrRef(`mr:${said}`)) !== null;
        if (mrs.length === 0 || !anMr) {
          return asked;
        }
        // WARNING: for merged, an external replacement MR is allowed except on a multi-MR fan-out parent owning no MR or branch.
        if (
          kind === "merged" &&
          (mrs.length <= 1 ||
            Arr.some(mrs, (one) => one.owner === view.runId) ||
            view.branch !== null)
        ) {
          return asked;
        }
        return yield* new HostRefused({
          reason: `${ref} is not one of this Task's merge requests: ${Arr.join(
            Arr.map(mrs, (one) => one.label),
            ", ",
          )}`,
        });
      }, Effect.provideContext(bun));
    const localSuccessorOn = Effect.fn("Host.localSuccessorOn")(function* (
      view: RunView,
      ref: string,
    ) {
      const here = env.machine ?? machineName();
      const named = Arr.filter(refRuns(ref, here), (id) => id !== view.runId);
      if (named.length !== 1) {
        return undefined;
      }
      const target = yield* registry.view(named[0]!);
      if (target === null) {
        return undefined;
      }
      const ownMr = mrOf(factsOfView(dir, view));
      const own = ownMr === null ? null : yield* mrIdIn(ownMr, view.cwd, shell);
      const rawOwnRepo = own === null ? yield* projectHere(view.cwd, shell) : mrIdProject(own);
      const ownRepo = rawOwnRepo === null ? null : Str.toLowerCase(rawOwnRepo);
      const targetMrRef = mrOf(factsOfView(dir, target));
      const targetMr = targetMrRef === null ? null : yield* mrIdIn(targetMrRef, target.cwd, shell);
      const rawTargetRepo =
        targetMr === null ? yield* projectHere(target.cwd, shell) : mrIdProject(targetMr);
      const targetRepo = rawTargetRepo === null ? null : Str.toLowerCase(rawTargetRepo);
      const sameTask = (view.task ?? view.runId) === (target.task ?? target.runId);
      if (sameTask) {
        if (ownMr !== null || targetMr === null) {
          return undefined;
        }
        return {
          carrier: view.runId,
          successor: {
            machine: { installation, name: here },
            run: target.runId,
            task: target.task,
            work: { mr: targetMr, repository: targetRepo, branch: view.branch },
          },
        };
      }
      const sameMr = own !== null && own === targetMr;
      const sameBranch =
        (own === null || targetMr === null) &&
        view.branch !== null &&
        view.branch === target.branch &&
        ownRepo !== null &&
        ownRepo === targetRepo;
      if (!sameMr && !sameBranch) {
        return undefined;
      }
      return {
        carrier: view.runId,
        successor: {
          machine: { installation, name: here },
          run: target.runId,
          task: target.task,
          work: { mr: own, repository: ownRepo, branch: view.branch },
        },
      };
    }, Effect.provideContext(bun));
    const successorOn = Effect.fn("Host.successorOn")(function* (view: RunView, ref: string) {
      const here = env.machine ?? machineName();
      const short = (name: string) => Str.split(name, ".")[0];
      const refs = Arr.filter(
        qualifiedRuns(ref),
        (one) => one.machine !== here && one.machine !== short(here),
      );
      if (refs.length === 0) {
        return undefined;
      }
      if (refs.length !== 1) {
        return yield* new HostRefused({
          reason: "a handoff must name one successor",
        });
      }
      const named = refs[0]!;
      const matches = Arr.filter(
        yield* peersOf(dir),
        (peer) => peer.name === named.machine || short(peer.name) === named.machine,
      );
      if (matches.length !== 1) {
        return yield* new HostRefused({
          reason: `successor ${ref} has no unambiguous paired Machine`,
        });
      }
      const peer = matches[0]!;
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const remote = yield* connectPeer(dir, peer.name, {
            as: "host",
            client: here,
            stamp,
          });
          const identity = yield* remote.identity();
          if (
            identity.installation !== peer.installation ||
            identity.installation === installation
          ) {
            return yield* new HostRefused({
              reason: `successor ${ref} did not answer as its paired Machine`,
            });
          }
          const target = yield* remote.runWork({ runId: named.run });
          if (target === null) {
            return yield* new HostRefused({
              reason: `successor ${ref} does not exist`,
            });
          }
          const owning = Arr.findFirst(yield* mrsOfTask(view), (one) => one.id === target.work.mr);
          const helper = mrOf(factsOfView(dir, view)) === null;
          const carrier = helper && Option.isSome(owning) ? yield* known(owning.value.owner) : view;
          const ownMr = mrOf(factsOfView(dir, carrier));
          const own = ownMr === null ? null : yield* mrIdIn(ownMr, carrier.cwd, shell);
          const rawRepo = own === null ? yield* projectHere(carrier.cwd, shell) : mrIdProject(own);
          const repository = rawRepo === null ? null : Str.toLowerCase(rawRepo);
          const targetRepo =
            target.work.repository === null ? null : Str.toLowerCase(target.work.repository);
          const sameMr = own !== null && own === target.work.mr;
          const sameBranch =
            (own === null || target.work.mr === null) &&
            carrier.branch !== null &&
            carrier.branch === target.work.branch &&
            repository !== null &&
            repository === targetRepo;
          if (!sameMr && !sameBranch) {
            return yield* new HostRefused({
              reason: `successor ${ref} does not carry this Run's work`,
            });
          }
          return {
            carrier: carrier.runId,
            successor: {
              machine: { installation: peer.installation, name: peer.name },
              run: target.run,
              task: target.task,
              work: { mr: own, repository, branch: carrier.branch },
            },
          };
        }),
      ).pipe(
        Effect.timeout(ASK_TIMEOUT),
        Effect.mapError((cause) =>
          Schema.is(HostRefused)(cause)
            ? cause
            : new HostRefused({
                reason: `successor ${ref} could not be verified: ${reason(cause)}`,
              }),
        ),
        Effect.provideContext(bun),
      );
    });
    const auditedControl =
      (
        runId: string,
        operation: string,
        request: string,
        who: Asker & { readonly from?: Where | undefined },
        reason?: string,
      ) =>
      (
        act: (
          view: RunView,
        ) => Effect.Effect<typeof Controlled.Type, HostRefused | RequestConflict, HostServices>,
      ) => {
        const work = Effect.flatMap(known(runId), (view) =>
          once(
            trail(runId),
            {
              operation,
              request,
              ...who,
              reason,
              asked: { reason: reason ?? null },
              result: Controlled,
            },
            act(view),
          ),
        ).pipe(Effect.provideContext(hosted));
        const key = stringifyJson([runId, request]);
        const asked = stringifyJson([operation, reason ?? null, askerKey(who)]);
        return Effect.suspend(() => {
          const running = controlling.get(key);
          if (running !== undefined) {
            return running.asked === asked
              ? running.joined
              : Effect.fail(
                  new RequestConflict({
                    request,
                    reason: `request "${request}" is already running ${running.operation} for another asker or something else`,
                  }),
                );
          }
          const done = Deferred.makeUnsafe<typeof Controlled.Type, HostRefused | RequestConflict>();
          const joined = Deferred.await(done);
          controlling.set(key, { operation, asked, joined });
          return work.pipe(
            Effect.ensuring(Effect.sync(() => controlling.delete(key))),
            Deferred.into(done),
            Effect.forkIn(controls),
            Effect.andThen(joined),
          );
        });
      };
    const refusedPlainly = <A, E, R extends PlatformServices | Records>(
      effect: Effect.Effect<A, E, R>,
    ) =>
      effect.pipe(
        Effect.mapError((cause) =>
          Schema.is(RequestConflict)(cause) || Schema.is(HostRefused)(cause)
            ? cause
            : new HostRefused({ reason: reason(cause) }),
        ),
        Effect.provideContext(bun),
      );
    const filesOnce = <A, I extends Schema.Json, E, R>(
      line: Parameters<typeof once<A, I, E, R>>[1],
      act: Effect.Effect<A, E, R>,
    ) =>
      Effect.gen(function* () {
        const trail = (yield* Path.Path).join(env.stateDir, "files");
        const done = yield* once(trail, line, act);
        yield* trimAudit(trail, FILES_TRAIL).pipe(Effect.orDie);
        return done;
      });
    const plainly = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.mapError((cause) =>
          Schema.is(ProposalRefused)(cause) ||
          Schema.is(RequestConflict)(cause) ||
          Schema.is(HostRefused)(cause)
            ? cause
            : new HostRefused({ reason: reason(cause) }),
        ),
        Effect.provideContext(bun),
        Effect.provideContext(hosted),
      );
    const answeredOnce = <A, E, R>(
      proposal: string,
      hash: string,
      request: string,
      kind: "confirmed" | "declined",
      actor: Asker,
      answer: Picked,
      act: (
        file: string,
        lines: ReadonlyArray<ProposalLine> | null,
      ) => Effect.Effect<A, E | ProposalRefused | RequestConflict, R>,
    ) =>
      Effect.gen(function* () {
        const file = yield* journalOf(proposal);
        if (file === null) {
          return yield* new ProposalRefused({
            refused: "not_found",
            detail: `no proposal "${proposal}"`,
          });
        }
        const lines = yield* readProposals(file);
        const found = Option.getOrUndefined(
          Arr.findFirst(
            lines,
            (line): line is ProposalRecord => line.kind === "proposal" && line.id === proposal,
          ),
        );
        if (found?.content_hash !== hash) {
          return yield* new ProposalRefused({
            refused: "hash_mismatch",
            detail: `"${proposal}" is ${found?.content_hash}, not ${hash}`,
          });
        }
        if (found.escalation !== undefined && !speaksForHuman(actor)) {
          return yield* new ProposalRefused({
            refused: "operator_only",
            detail: "Only the human or chat carrying their words can answer an Escalation.",
          });
        }
        const prior = answeredBy(lines, request);
        if (prior === undefined) {
          return yield* act(file, null);
        }
        if (
          prior.kind !== kind ||
          prior.id !== proposal ||
          prior.option !== answer.option ||
          prior.words !== answer.words
        ) {
          return yield* new RequestConflict({
            request,
            reason: `request "${request}" already ${prior.kind} ${prior.id}`,
          });
        }
        return yield* act(file, lines);
      }).pipe(plainly);
    const changeOf = (runId: string, mr: string) =>
      Effect.gen(function* () {
        const changes = record === undefined ? null : yield* recordChanges(record, runId);
        const ref = readMrRef(mr) ?? readMrRef(`mr:${mr}`);
        const same = (other: string) => {
          const one = readMrRef(other);
          return one !== null && ref !== null && one.project === ref.project && one.iid === ref.iid;
        };
        if (changes === null) {
          return yield* new HostRefused({ reason: `no Run ${runId}` });
        }
        if (ref === null || !Arr.some(changes, same)) {
          return yield* new HostRefused({
            reason: `${mr} is not a change of ${runId}`,
          });
        }
        return ref;
      });
    const takeUpRun = (view: RunView, recoveryPark?: string, healing?: string) =>
      takeUp({ registry, stateDir: env.stateDir }, view, recoveryPark, healing);
    const progressFor = (runId: string) =>
      Effect.gen(function* () {
        const view = yield* registry.view(runId);
        if (view === null) {
          return null;
        }
        const board = (yield* shared.latest).views;
        const card = Option.getOrUndefined(Arr.findFirst(board, (one) => one.runs.includes(runId)));
        const mr = card?.run === runId ? card.mr : null;
        const id = mr === null ? null : yield* mrIdIn(mr, view.cwd, shell);
        const forged = id === null ? undefined : (yield* readForge(env.stateDir)).get(id);
        return {
          ready: readinessOfRun(runId, card, terminalStatus(view.status)),
          ci: forged?.checks ?? null,
          steps: yield* operationsOf(runId),
          mrs: card?.mrs,
        };
      }).pipe(Effect.provideContext(bun));
    yield* Effect.forkScoped(
      recoverParks({
        env,
        herdr,
        views: registry.scoped({ _tag: "live" }),
        reconnects,
        panels,
        targetBranch: registry.targetBranch,
        resume: (view, request, park) =>
          auditedControl(view.runId, "resume", request, { origin: "host" })((known) =>
            Effect.gen(function* () {
              if (
                (yield* machineMemory(env)).short ||
                configValue(yield* readConfig(env.userDir), "recovery.resume") === false
              ) {
                return {
                  runId: view.runId,
                  control: STOP,
                  set: false,
                  left: [],
                  applied: false,
                  detail: "Recovery waits for memory or its setting",
                };
              }
              return yield* takeUpRun(known, park);
            }).pipe(Effect.mapError((cause) => new HostRefused({ reason: reason(cause) }))),
          ),
      }).pipe(Effect.provideContext(hosted)),
    );
    yield* Effect.forkScoped(
      healParks({
        env,
        herdr,
        views: registry.scoped({ _tag: "live" }),
        start: (view, healer, request, park) =>
          Effect.gen(function* () {
            const admitted = yield* registry.start({
              generation: yield* registry.resolve({
                project: view.project,
                id: healer,
              }),
              request,
              project: view.project,
              input: { run: view.runId, park },
              task: view.task,
              heals: view.runId,
            });
            const trail = runDir(env.stateDir, admitted.runId);
            const recorded = Arr.some(
              yield* readAudit(trail).pipe(Effect.orElseSucceed(() => [])),
              (line) => line.request === request,
            );
            if (!recorded) {
              yield* recordAudit(trail, {
                operation: "start",
                request,
                origin: "host",
                result: Started,
                value: admitted,
              }).pipe(Effect.orDie);
            }
            return admitted.runId;
          }),
        notify: (runId, kind, body, key) =>
          Effect.serviceOption(Notifier).pipe(
            Effect.flatMap((notifier) =>
              Option.isNone(notifier)
                ? Effect.void
                : notifier.value.notify(runId, kind, body, { key }),
            ),
          ),
        host: Context.get(hosted, Host),
      }).pipe(Effect.provideContext(hosted)),
    );
    return {
      dir,
      installation,
      development,
      panels,
      declared,
      stamp,
      toasted,
      reconnects,
      registry,
      layerScope,
      checks,
      offerShared,
      hosted,
      reliance,
      facts,
      env,
      herdr,
      bun,
      manualSweepers,
      listed,
      changed,
      writes,
      projected,
      projectsOf,
      nudged,
      nudges,
      shared,
      taskRuns,
      collecting,
      forgeHttp,
      failedSuggestions,
      createWaiting,
      published,
      faces,
      usage,
      harnesses,
      schedules,
      artefacts,
      recordingUsage,
      recordingShell,
      seeing,
      record,
      model,
      told,
      revisionOfAct,
      serve,
      stepStill,
      followed,
      stampOf,
      doorOf,
      askerOf,
      whoOf,
      parkHealedBy,
      closedTo,
      toldVerifyEnded,
      carriedBy,
      carryProposal,
      controls,
      askerEnv,
      trail,
      askersHerd,
      fresh,
      attachedFor,
      known,
      ownerAsked,
      mrsOfTask,
      offersOn,
      disposedOn,
      localSuccessorOn,
      successorOn,
      auditedControl,
      refusedPlainly,
      filesOnce,
      plainly,
      answeredOnce,
      changeOf,
      takeUpRun,
      progressFor,
    };
  });

export type FrontDoorContext = Effect.Success<ReturnType<typeof frontDoorContext>>;
