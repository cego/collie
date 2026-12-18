import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import { descriptionSources } from "./project-sources";
import * as Rec from "effect/Record";
import { withdrawStepNote } from "./step-steering";
import { Clock, Effect, Option, Queue, Path, Schema } from "effect";
import { Host } from "./sdk";
import { REFUSED_INPUT, PinnedPublishHead, runDir } from "./engine";
import { RequestedBy } from "./board-model";
import { removedNotice, scrub, scrubJson } from "./redact";
import { startCheckout } from "./agent-start";
import { Agents } from "./agents";
import { startedOf } from "./automode";
import { once, recordAudit, trimAudit, whoActed, actorOf } from "./audit";
import { canonical } from "./canonical";
import { shell } from "./mr";
import { ForgeHttp } from "./forge/http";
import { forgeOf } from "./forge/forge";
import {
  Answered,
  HostRefused,
  readMrRef,
  ProposalRefused,
  RequestConflict,
  Started,
  SteerOutcome,
} from "./board-model";
import { ActionSchema, decodeEscalation, refusedAction } from "./actions";
import { err, request } from "./operations";
import { REJECTED } from "./envelope";
import { herdDir } from "./steering";
import {
  actorName,
  answeredBy,
  guidanceListing,
  projectAbout,
  journalOf,
  read as readProposals,
  reconcileStep,
  stepResults,
  voiceOf,
} from "./proposals";
import type { ProposalRecord } from "./proposals";
import {
  archiveRefusal,
  projectArchiveRefusal,
  carryOut,
  carryOutAsked,
  completeEscalationAnswer,
  declineEscalation,
  taskChatWhere,
  handOverReady,
} from "./run-actions";
import { registeredNamed } from "./registry";
import { readTask } from "./task";
import { reason } from "./naming";
import { machineName } from "./peers";
import { cancelQueued } from "./delivery-queue";
import { launchDir } from "./launches";

import {
  ACTED_KINDS,
  SteerUnanswered,
  isCommitIn,
  outcomeOf,
  outcomeSaying,
  pinOf,
  saying,
} from "./host-rpcs";
import { targetOf } from "./host-board";
import { HELLE_TRAIL, isHerdName } from "./host-handlers-context";
import type { FrontDoorContext, FrontDoorHandlerMap } from "./host-handlers-context";

export const proposalsHandlers = (ctx: FrontDoorContext) => {
  const {
    dir,
    installation,
    declared,
    stamp,
    registry,
    hosted,
    env,
    bun,
    nudged,
    nudges,
    shared,
    taskRuns,
    forgeHttp,
    record,
    revisionOfAct,
    serve,
    stepStill,
    whoOf,
    parkHealedBy,
    carriedBy,
    carryProposal,
    controls,
    askerEnv,
    trail,
    askersHerd,
    fresh,
    attachedFor,
    known,
    offersOn,
    auditedControl,
    plainly,
    answeredOnce,
    takeUpRun,
  } = ctx;
  return {
    declare: (
      { frontDoor, session: _herdrSession, from, stamp: stamped, step, ...voice },
      { client },
    ) => {
      // WARNING: Which Machine a channel came from is said by this host's own link, never by the channel.
      if (from?.machine !== undefined && stamped !== stamp) {
        return Effect.fail(
          new HostRefused({
            reason: "a channel cannot say which Machine it came from",
          }),
        );
      }
      if (frontDoor === "host" && stamped !== stamp) {
        return Effect.fail(new HostRefused({ reason: "only a host's own link is host" }));
      }
      const already = declared.get(client.id);
      if (frontDoor === "schedule") {
        return Effect.fail(
          new HostRefused({
            reason: "only the host starts a Run as a Schedule",
          }),
        );
      }
      if (frontDoor === "collie") {
        return Effect.fail(
          new HostRefused({
            reason: "only the host acts as Collie on its own",
          }),
        );
      }
      if (already !== undefined && already.frontDoor !== frontDoor) {
        return Effect.fail(
          new HostRefused({
            reason: `this channel is already ${already.frontDoor}`,
          }),
        );
      }
      return Effect.gen(function* () {
        let where = from;
        const spoken = voiceOf(voice);
        const manager = frontDoor === "agent" && from === undefined && spoken.project !== undefined;
        if (frontDoor === "agent" && from?.machine === undefined && !manager) {
          const entry =
            from?.agent === undefined ? undefined : (yield* registeredNamed([from.agent])).at(-1);
          if (entry === undefined || (from?.run !== undefined && from.run !== entry.runId)) {
            return yield* new HostRefused({
              reason: "this agent's Run could not be named from its registration",
            });
          }
          where = {
            ...from,
            run: entry.runId,
            agent: entry.agent,
            machine: { installation, name: machineName() },
          };
        }
        const voices = new Map(already?.voices);
        if (spoken.conversation !== undefined) {
          voices.set(spoken.conversation, spoken);
        }
        const voiced = frontDoor === "chat" || manager ? { voice: spoken, voices } : {};
        if (already !== undefined) {
          declared.set(client.id, { ...already, ...voiced });
          return;
        }
        declared.set(client.id, {
          frontDoor,
          from: where,
          ...voiced,
          ...(step !== undefined && { step }),
        });
      }).pipe(
        Effect.mapError((cause) =>
          Schema.is(HostRefused)(cause) ? cause : new HostRefused({ reason: reason(cause) }),
        ),
        Effect.provideContext(bun),
      );
    },
    start: (
      {
        project,
        id,
        request,
        inferred,
        root,
        options,
        task,
        parent,
        verify,
        attachments,
        ...given
      },
      { client },
    ) => {
      const scrubbed = scrubJson(given);
      const { input, text, taskLabel, intent } = scrubbed.value;
      return attachedFor(attachments, (asked) =>
        fresh(
          (started) => started.runId,
          {
            operation: "start",
            request,
            ...whoOf(client),
            asked,
            result: Started,
          },
          startCheckout(
            env,
            project,
            options,
            whoOf(client).from?.machine !== undefined &&
              whoOf(client).from?.machine?.installation !== installation,
            root,
          ).pipe(
            Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
            Effect.flatMap((placed) =>
              "error" in placed
                ? Effect.fail(
                    new HostRefused({
                      reason: `${REFUSED_INPUT}: ${placed.error}`,
                    }),
                  )
                : Effect.all([
                    registry.resolve({ project: placed.project, id }),
                    Effect.succeed(task),
                  ]).pipe(
                    Effect.flatMap(([generation, task]) =>
                      registry.start({
                        generation,
                        by: actorName({ ...whoOf(client), requestId: request }),
                        caller: canonical({
                          origin: whoOf(client).origin,
                          from: whoOf(client).from,
                        }),
                        started: startedOf(whoOf(client).origin, whoOf(client).said, input, text),
                        requestedBy:
                          whoOf(client).origin === "agent"
                            ? Option.getOrUndefined(
                                Schema.decodeUnknownOption(RequestedBy)(whoOf(client).from),
                              )
                            : undefined,
                        project: placed.project,
                        request,
                        input,
                        text,
                        inferred,
                        root: placed.root ?? root,
                        options: placed.options,
                        branchBase: placed.branchBase,
                        task,
                        taskLabel,
                        parent,
                        intent,
                        verify,
                        attachments,
                      }),
                    ),
                    Effect.tap((started) =>
                      Effect.gen(function* () {
                        const view = yield* registry.view(started.runId);
                        if (
                          view?.requestedBy === undefined ||
                          view.requestedBy.machine.installation === installation
                        ) {
                          return;
                        }
                        const { notifyRunLink } = yield* Effect.promise(
                          () => import("./run-link-delivery"),
                        );
                        yield* notifyRunLink(
                          { ...env, hostStamp: stamp },
                          installation,
                          view,
                          "admitted",
                        );
                      }).pipe(Effect.ignore({ log: "Unhandled" }), Effect.forkIn(controls)),
                    ),
                    Effect.map(saying(scrubbed.removed)),
                  ),
            ),
          ),
        ),
      );
    },
    answer: ({ runId, decision, value: given, request }, { client }) => {
      const { text: value, removed } = scrub(given);
      return serve(
        fresh(
          () => runId,
          {
            operation: "answer",
            request,
            ...whoOf(client),
            result: Answered,
          },
          registry
            .answer({ runId, decision, value, request, by: whoOf(client) })
            .pipe(Effect.map(saying(removed))),
        ),
      );
    },
    control: ({ runId, control, set, request, reason, before, shown }, { client }) =>
      serve(
        Effect.andThen(
          stepStill(runId, before, shown),
          auditedControl(
            runId,
            `${set ? "" : "un"}${control}${before === undefined ? "" : `:before:${before}`}`,
            request,
            whoOf(client),
            reason,
          )(() =>
            registry.control({
              runId,
              control,
              set,
              before,
              by: whoActed(actorOf(whoOf(client), request)),
            }),
          ),
        ),
      ),
    publish: (
      {
        runId,
        title,
        file,
        onto,
        pushOnly,
        skipCi,
        replaceDescription,
        forceWithLease,
        head,
        branch,
        request,
      },
      { client },
    ) =>
      Effect.gen(function* () {
        const cwd = (yield* known(runId)).cwd;
        if ((head === undefined) !== (branch === undefined)) {
          return yield* new HostRefused({
            reason: "a publish names its commit and its branch together, or neither",
          });
        }
        const pin =
          head === undefined || branch === undefined ? yield* pinOf(cwd) : { head, branch };
        if (pin === null) {
          return yield* new HostRefused({
            reason: "the commit this Run's checkout is at could not be read",
          });
        }
        if (head !== undefined && !(yield* isCommitIn(cwd, head))) {
          return yield* new HostRefused({
            reason: `${head} is not a full commit id`,
          });
        }
        const asked = {
          title,
          file,
          onto: onto ?? null,
          pushOnly: pushOnly ?? false,
          skipCi: skipCi ?? false,
          head: pin.head,
          branch: pin.branch,
        };
        return yield* once(
          runDir(dir, runId),
          {
            operation: "publish",
            request,
            ...whoOf(client),
            asked: {
              ...asked,
              ...(replaceDescription && { replaceDescription }),
              ...(forceWithLease && { forceWithLease }),
            },
            result: Schema.Struct({ url: Schema.String }),
          },
          Effect.gen(function* () {
            const published = yield* (yield* Host)
              .publish({
                runId,
                title,
                file,
                onto,
                pushOnly,
                skipCi,
                replaceDescription,
                forceWithLease,
                branch: pin.branch,
              })
              .pipe(
                Effect.provideService(PinnedPublishHead, pin.head),
                Effect.mapError((error) => new HostRefused({ reason: error.reason })),
              );
            if (!pushOnly) {
              yield* registry.mergeRequest(runId, published.url);
            }
            // WARNING: a push reaches its card on the forge syncer's next round, not its next minute.
            if (published.url !== "") {
              nudged.set(published.url, yield* Clock.currentTimeMillis);
              Queue.offerUnsafe(nudges, undefined);
            }
            return published;
          }),
        );
      }).pipe(Effect.provideContext(hosted)),
    withdrawNote: ({ runId, note, request }, { client }) =>
      once(
        runDir(dir, runId),
        {
          operation: "withdraw_note",
          request,
          ...whoOf(client),
          asked: { note },
          result: Schema.Boolean,
        },
        Effect.andThen(known(runId), withdrawStepNote(runDir(dir, runId), note)).pipe(
          Effect.flatMap((removed) =>
            removed
              ? cancelQueued(launchDir(dir, runId), note).pipe(Effect.ignore, Effect.as(true))
              : Effect.fail(
                  new HostRefused({
                    reason: `Note ${note} has already been read or is absent`,
                  }),
                ),
          ),
        ),
      ).pipe(Effect.provideContext(hosted)),
    endAgent: ({ runId, agent, request }, { client }) =>
      once(
        runDir(dir, runId),
        {
          operation: "end_agent",
          request,
          ...whoOf(client),
          asked: { agent },
          result: Schema.Struct({ ended: Schema.Boolean }),
        },
        Effect.andThen(
          known(runId),
          Effect.flatMap(Agents, (agents) => agents.endOne(runId, agent)),
        ).pipe(
          Effect.mapError((failure) =>
            failure._tag === "AgentKept" ? new HostRefused({ reason: failure.reason }) : failure,
          ),
          Effect.map((ended) => ({ ended })),
        ),
      ).pipe(Effect.provideContext(hosted)),
    resume: ({ runId, request }, { client }) =>
      auditedControl(
        runId,
        "resume",
        request,
        whoOf(client),
      )((view) =>
        Effect.flatMap(parkHealedBy(client), (healing) => takeUpRun(view, undefined, healing)),
      ),
    offers: ({ runId }) => serve(offersOn(runId)),
    invoke: ({ runId, offer, input: given, request, attachments, head, reviewed }, { client }) => {
      const { value: input, removed } = scrubJson(given);
      return attachedFor(attachments, (asked) =>
        fresh(
          () => runId,
          { operation: "invoke", request, ...whoOf(client), asked, result: Started },
          Effect.gen(function* () {
            let started = startedOf(whoOf(client).origin, whoOf(client).said, input, undefined);
            if (reviewed !== undefined) {
              const card = Arr.findFirst((yield* shared.latest).views, (one) =>
                one.runs.includes(runId),
              );
              const members = Option.getOrUndefined(card)?.releaseSet?.members ?? [];
              if (
                Rec.keys(reviewed).length < 2 ||
                !Arr.some(
                  members,
                  (one) =>
                    one.run === runId && one.offer === offer && reviewed[one.mr] === one.head,
                ) ||
                !Rec.every(reviewed, (sha, mr) =>
                  Arr.some(members, (one) => one.mr === mr && one.head === sha),
                )
              ) {
                return yield* new HostRefused({
                  reason: "The release set changed. Review the ready heads again.",
                });
              }
              if (started !== undefined) {
                const approvers: Record<string, ReadonlyArray<string>> = {};
                yield* Effect.forEach(
                  Rec.keys(reviewed),
                  (mr) =>
                    Effect.gen(function* () {
                      const ref = readMrRef(mr);
                      if (ref === null) {
                        return;
                      }
                      const read = yield* forgeOf(ref).readReview(ref, env.cwd, shell);
                      if (read.ok && read.state === "open" && read.head === reviewed[mr]) {
                        approvers[mr] = read.approvers;
                      }
                    }),
                  { concurrency: 4, discard: true },
                ).pipe(Effect.provideService(ForgeHttp, forgeHttp));
                started = { ...started, reviewed, approvers };
              }
            }
            return yield* registry.invoke({
              runId,
              offer,
              input,
              request,
              attachments,
              head,
              by: actorName({ ...whoOf(client), requestId: request }),
              caller: canonical({ origin: whoOf(client).origin, from: whoOf(client).from }),
              reviewed,
              started,
            });
          }).pipe(Effect.map(saying(removed))),
        ),
      );
    },
    claimedInHelle: ({ slug, request }, { client }) =>
      plainly(
        Effect.gen(function* () {
          const who = whoOf(client);
          const helleTrail = (yield* Path.Path).join(env.stateDir, "helle");
          const dropped = yield* once(
            helleTrail,
            {
              operation: "helle_claimed",
              request,
              ...who,
              asked: { slug },
              result: Schema.Array(Schema.String),
            },
            Effect.gen(function* () {
              const runs = yield* registry.forgetClaim(slug);
              for (const runId of runs) {
                yield* recordAudit(trail(runId), {
                  operation: "helle_claimed",
                  request,
                  ...who,
                  asked: { slug },
                  result: Schema.String,
                  value: slug,
                }).pipe(Effect.orDie);
              }
              return runs;
            }),
          );
          yield* trimAudit(helleTrail, HELLE_TRAIL).pipe(Effect.orDie);
          return dropped;
        }),
      ),
    confirm: ({ proposal, hash, request, text, skip, ...pick }, { client }) =>
      answeredOnce(proposal, hash, request, "confirmed", whoOf(client), pick, (file, lines) =>
        lines === null
          ? carryProposal(proposal, request, pick, () =>
              carryOut(
                askerEnv(client),
                proposal,
                hash,
                { ...whoOf(client), requestId: request },
                false,
                text,
                skip,
                taskRuns,
                pick,
              ),
            )
          : Effect.suspend(
              () =>
                carriedBy(proposal, request, pick) ??
                Effect.gen(function* () {
                  const now = yield* readProposals(file);
                  const results = stepResults(now, proposal);
                  const hasIncomplete = Arr.some(
                    results,
                    (step) => step.state === "unknown" || step.note === "not_run",
                  );
                  if (hasIncomplete) {
                    return yield* carryProposal(proposal, request, pick, () =>
                      carryOut(
                        askerEnv(client),
                        proposal,
                        hash,
                        { ...whoOf(client), requestId: request },
                        false,
                        text,
                        skip,
                        taskRuns,
                        pick,
                      ),
                    );
                  }
                  const found = Option.getOrUndefined(
                    Arr.findFirst(
                      now,
                      (line): line is ProposalRecord =>
                        line.kind === "proposal" && line.id === proposal,
                    ),
                  );
                  const prior = answeredBy(now, request);
                  if (found !== undefined && prior !== undefined) {
                    yield* completeEscalationAnswer(env, file, found, prior, results);
                  }
                  return { proposal, results };
                }),
            ),
      ),
    guidance: ({ project }) => guidanceListing(project),
    projectAbout: ({ project }) =>
      projectAbout(project).pipe(
        Effect.filterOrFail(
          Predicate.isNotNull,
          () => new HostRefused({ reason: `No Project "${project}" here.` }),
        ),
      ),
    projectDescriptionSources: ({ project, repository }) =>
      descriptionSources(env, { project, repository }).pipe(
        Effect.mapError((cause) => new HostRefused({ reason: reason(cause) })),
        Effect.filterOrFail(
          Predicate.isNotNull,
          () => new HostRefused({ reason: `No Project "${project}" here.` }),
        ),
        Effect.map((sources) => ({ sources })),
        Effect.provideContext(bun),
      ),
    decline: ({ proposal, hash, request }, { client }) =>
      answeredOnce(proposal, hash, request, "declined", whoOf(client), {}, (file, lines) =>
        lines === null
          ? declineEscalation(env, file, proposal, {
              ...whoOf(client),
              requestId: request,
            }).pipe(
              Effect.flatMap((done) =>
                done.refused === null
                  ? Effect.succeed({ proposal })
                  : Effect.fail(
                      new ProposalRefused({
                        refused: done.refused,
                        detail: done.detail,
                      }),
                    ),
              ),
            )
          : Effect.gen(function* () {
              const now = yield* readProposals(file);
              const found = Option.getOrUndefined(
                Arr.findFirst(
                  now,
                  (line): line is ProposalRecord =>
                    line.kind === "proposal" && line.id === proposal,
                ),
              );
              const prior = answeredBy(now, request);
              if (found !== undefined && prior !== undefined) {
                yield* completeEscalationAnswer(env, file, found, prior, []);
              }
              return { proposal };
            }),
      ),
    propose: ({ herd, request: requestId, ...given }, { client }) => {
      const scrubbed = scrubJson(given);
      const { interpretation, actions, escalate, why, evidence } = scrubbed.value;
      const removed = scrubbed.removed;
      return Effect.gen(function* () {
        const asker = askerEnv(client);
        const decoded = Schema.decodeUnknownOption(Schema.Array(ActionSchema))(actions);
        if (Option.isNone(decoded)) {
          return outcomeOf(err("invalid_input", `${refusedAction(actions)}.`));
        }
        const waiting = escalate === undefined ? undefined : decodeEscalation(escalate);
        if (waiting !== undefined && Option.isNone(waiting)) {
          return outcomeOf(
            err(
              "invalid_input",
              "Name a Task or give an Escalation with a question and options with valid actions.",
            ),
          );
        }
        if (herd !== null && !isHerdName(herd)) {
          return outcomeOf(err("invalid_input", `"${herd}" is not a Herd.`));
        }
        const key = herd ?? (yield* askersHerd(client));
        if (key === null) {
          return outcomeOf(err("invalid_state", "No Herd to keep the request in."));
        }
        const actor = { ...whoOf(client), requestId, why, evidence };
        return yield* once(
          yield* herdDir(env.stateDir, key),
          {
            operation: "propose",
            request: requestId,
            ...whoOf(client),
            reason: why,
            asked:
              escalate === undefined
                ? { interpretation, actions }
                : { interpretation, actions, escalate },
            result: SteerOutcome,
          },
          // WARNING: A refusal is not kept against its request, so it can be asked again corrected.
          request(asker, key, {
            interpretation,
            actions: decoded.value,
            actor,
            escalate: waiting?.value,
          }).pipe(
            Effect.flatMap((result) =>
              !result.ok && REJECTED.includes(result.error.code)
                ? Effect.fail(new SteerUnanswered({ outcome: outcomeOf(result) }))
                : Effect.succeed(outcomeSaying(removed, outcomeOf(result))),
            ),
          ),
        );
      }).pipe(
        Effect.catch((cause) =>
          Effect.succeed(
            Schema.is(SteerUnanswered)(cause)
              ? outcomeSaying(removed, cause.outcome)
              : Schema.is(RequestConflict)(cause)
                ? outcomeOf(err("invalid_input", cause.reason))
                : outcomeOf(err("operation_failed", `Collie could not do it: ${reason(cause)}.`)),
          ),
        ),
        Effect.provideContext(bun),
        Effect.provideContext(hosted),
      );
    },
    act: ({ actions: given, request, shown, why, evidence }, { client }) => {
      const scrubbed = Arr.map(given, (one) => scrubJson(one));
      const actions = Arr.map(scrubbed, (one) => one.value);
      const targets = Arr.map(actions, (one) => Option.getOrUndefined(targetOf(one)));
      const checked = Effect.forEach(
        targets,
        (target) =>
          target === undefined
            ? Effect.void
            : stepStill(target.run, target.step ?? target.before, shown),
        { discard: true },
      );
      return serve(
        checked.pipe(
          Effect.andThen(
            plainly(
              Schema.decodeUnknownEffect(Schema.Array(ActionSchema))(actions).pipe(
                Effect.mapError(
                  () =>
                    new HostRefused({
                      reason: `${REFUSED_INPUT}: ${refusedAction(actions)}`,
                    }),
                ),
                Effect.tap((decoded) =>
                  Effect.forEach(decoded, (action) =>
                    Effect.gen(function* () {
                      if (action.kind === "task_chat") {
                        if ((yield* readTask(action.task)) === null) {
                          return yield* new HostRefused({
                            reason: `${REFUSED_INPUT}: No Task "${action.task}" here; \`collie task list\` names them.`,
                          });
                        }
                        const where = yield* taskChatWhere(askerEnv(client), action.workspace).pipe(
                          Effect.orElseSucceed(() => null),
                        );
                        if (where !== null && "error" in where) {
                          return yield* new HostRefused({
                            reason: `${REFUSED_INPUT}: ${where.error}`,
                          });
                        }
                      } else if (action.kind === "task_start") {
                        const ready = yield* handOverReady(askerEnv(client), action).pipe(
                          Effect.orElseSucceed(() => null),
                        );
                        if (ready !== null && "error" in ready) {
                          return yield* new HostRefused({
                            reason: `${REFUSED_INPUT}: ${ready.error}`,
                          });
                        }
                      } else if (
                        action.kind === "task_archive" ||
                        action.kind === "project_archive"
                      ) {
                        const refused = yield* action.kind === "task_archive"
                          ? archiveRefusal(whoOf(client), action.task)
                          : projectArchiveRefusal(whoOf(client));
                        if (refused !== null) {
                          return yield* new HostRefused({
                            reason: refused,
                          });
                        }
                      }
                    }),
                  ),
                ),
                Effect.flatMap((decoded) => {
                  const proposed = Arr.filter(decoded, (action) => !ACTED_KINDS.has(action.kind));
                  return proposed.length > 0
                    ? Effect.fail(
                        new HostRefused({
                          reason: `${REFUSED_INPUT}: ${Arr.join([...new Set(Arr.map(proposed, (a) => a.kind))], ", ")} is carried out through propose, so it is on the record as asked for`,
                        }),
                      )
                    : carryOutAsked(
                        askerEnv(client),
                        decoded,
                        {
                          ...whoOf(client),
                          requestId: request,
                          why,
                          evidence,
                        },
                        (index, result) => {
                          const notice = removedNotice(scrubbed[index]?.removed ?? []);
                          const run = targets[index]?.run;
                          const revised =
                            record === undefined || run === undefined
                              ? result
                              : {
                                  ...result,
                                  revision: revisionOfAct(
                                    request,
                                    index,
                                    record.model.revision(run),
                                  ),
                                };
                          return notice === null
                            ? revised
                            : {
                                ...revised,
                                note: Arr.join(
                                  Arr.filter([result.note ?? "", notice], Boolean),
                                  "; ",
                                ),
                              };
                        },
                      ).pipe(
                        Effect.flatMap((results) =>
                          Option.match(
                            Arr.findFirstIndex(
                              results,
                              (result) =>
                                (result.kind === "task_archive" ||
                                  result.kind === "project_archive") &&
                                result.state === "failed",
                            ),
                            {
                              onNone: () => Effect.succeed(results),
                              onSome: (index) =>
                                Effect.fail(
                                  new HostRefused({
                                    reason:
                                      index === 0
                                        ? results[index]!.note
                                        : `${results[index]!.note} Before it, ${Arr.join(
                                            Arr.map(
                                              results.slice(0, index),
                                              (one) =>
                                                `${one.kind} was ${one.state === "applied" ? "carried out" : one.state}${one.note === "" ? "" : ` (${one.note})`}`,
                                            ),
                                            "; ",
                                          )}.`,
                                  }),
                                ),
                            },
                          ),
                        ),
                      );
                }),
              ),
            ),
          ),
        ),
      );
    },
    reconcile: ({ proposal, index, as, request }, { client }) =>
      plainly(
        Effect.gen(function* () {
          const file = yield* journalOf(proposal);
          if (file === null) {
            return yield* new ProposalRefused({
              refused: "not_found",
              detail: `no proposal "${proposal}"`,
            });
          }
          const path = yield* Path.Path;
          return yield* once(
            path.dirname(file),
            {
              operation: "reconcile",
              request,
              ...whoOf(client),
              asked: { proposal, index, as },
              result: Schema.Struct({ proposal: Schema.String }),
            },
            Effect.gen(function* () {
              const done = yield* reconcileStep(file, proposal, index, as, {
                ...whoOf(client),
                requestId: request,
              });
              if (done.refused !== null) {
                return yield* new ProposalRefused({
                  refused: done.refused,
                  detail: done.detail,
                });
              }
              return { proposal };
            }),
          );
        }),
      ),
  } satisfies Pick<
    FrontDoorHandlerMap,
    | "declare"
    | "start"
    | "answer"
    | "control"
    | "publish"
    | "withdrawNote"
    | "endAgent"
    | "resume"
    | "offers"
    | "invoke"
    | "claimedInHelle"
    | "confirm"
    | "guidance"
    | "projectAbout"
    | "projectDescriptionSources"
    | "decline"
    | "propose"
    | "act"
    | "reconcile"
  >;
};
