import { submitOutput } from "./output-submit";
import { Artefact } from "./artefact-model";

import * as Arr from "effect/Array";
import { Clock, Effect, Option, Schema, Stream } from "effect";
import { recordFrames } from "./record";
import { markFirst } from "./record-marks";
import { factMoved } from "./costs";
import { timePass } from "./host-metrics";
import type { HostServices } from "./engine";
import { CardRows } from "./card-rows";
import { lastLinesOf } from "./checks";
import { detailOf } from "./card-face";
import { recordAudit, trimAudit, actorOf } from "./audit";
import { taskFlowOf } from "./board";
import { mrOf, watchedMr } from "./merges";
import { shell } from "./mr";
import { ForgeHttp } from "./forge/http";
import { forgeOf } from "./forge/forge";
import { fetchRef, followDetail } from "./run-detail";
import { buildRunDetail } from "./views";
import { OFFERED, HostRefused, PART_BYTES } from "./board-model";
import { sha256Hex } from "./attachments";
import { editString, globFiles, grepFiles, readPart, writeWhole } from "./host-files";
import { receive, uploadsDir } from "./uploads";
import { factsOfView } from "./runs";
import { stringifyJson, parseJson } from "./json";

import { awaitingEvents } from "./host-rpcs";
import { agentsWriting } from "./host-board";
import { Edited, UPLOADS_TRAIL, Written } from "./host-handlers-context";
import type { FrontDoorContext, FrontDoorHandlerMap } from "./host-handlers-context";

export const filesHandlers = (ctx: FrontDoorContext) => {
  const {
    installation,
    panels,
    toasted,
    registry,
    facts,
    env,
    bun,
    changed,
    writes,
    shared,
    forgeHttp,
    published,
    faces,
    artefacts,
    record,
    told,
    whoOf,
    closedTo,
    controls,
    ownerAsked,
    refusedPlainly,
    filesOnce,
    changeOf,
    progressFor,
  } = ctx;
  return {
    upload: (part, { client }) =>
      refusedPlainly(
        Effect.gen(function* () {
          const got = yield* receive(env.stateDir, part);
          if (got.path !== null && (got.complete || part.offset === 0)) {
            yield* recordAudit(uploadsDir(env.stateDir), {
              operation: "upload",
              request: part.sha256,
              ...whoOf(client),
              asked: {
                name: part.name,
                size: part.size,
                sha256: part.sha256,
              },
              result: Schema.String,
              value: got.path,
            }).pipe(
              Effect.andThen(trimAudit(uploadsDir(env.stateDir), UPLOADS_TRAIL)),
              Effect.orDie,
            );
          }
          return { path: got.path };
        }),
      ),
    readFile: ({ path, offset, length }, { client }) =>
      readPart(path, offset, length, closedTo(client)).pipe(Effect.provideContext(bun)),
    glob: ({ pattern, path }, { client }) =>
      refusedPlainly(globFiles(pattern, path ?? env.home, undefined, closedTo(client))),
    grep: ({ path, ...asked }, { client }) =>
      refusedPlainly(grepFiles({ ...asked, path: path ?? env.home }, undefined, closedTo(client))),
    writeFile: ({ path, content, request }, { client }) =>
      refusedPlainly(
        filesOnce(
          {
            operation: "write",
            request,
            ...whoOf(client),
            asked: {
              path,
              sha256: sha256Hex(content),
            },
            result: Written,
          },
          writeWhole(path, content, env.stateDir),
        ),
      ),
    editFile: ({ path, oldString, newString, replaceAll, request }, { client }) =>
      refusedPlainly(
        filesOnce(
          {
            operation: "edit",
            request,
            ...whoOf(client),
            asked: {
              path,
              oldString,
              newString,
              replaceAll: replaceAll ?? false,
            },
            result: Edited,
          },
          editString({ path, oldString, newString, replaceAll }, env.stateDir),
        ),
      ),
    artefacts: ({ runId, project, refresh }) =>
      ownerAsked({ runId, project }).pipe(
        Effect.flatMap(({ facts, run }) =>
          run === undefined
            ? Effect.map(artefacts.list(facts.id), (items) => ({
                items: Arr.filter(items, (item) => item.removed === undefined),
              }))
            : refresh === true
              ? timePass("reconcile_artefacts", artefacts.reconcile(run))
              : artefacts
                  .cached(run)
                  .pipe(Effect.tap(() => artefacts.schedule(run).pipe(Effect.forkIn(controls)))),
        ),
        Effect.provideContext(bun),
      ),
    artefactSearch: (asked) => artefacts.search(asked),
    artefactRead: ({ runId, project, id, revision, offset }) =>
      ownerAsked({ runId, project }).pipe(
        Effect.flatMap(({ facts }) => artefacts.read(facts, id, revision, offset)),
        Effect.provideContext(bun),
      ),
    submitOutput: ({ runId, output }, { client }) => {
      const who = whoOf(client);
      return who.origin === "agent" && who.from?.run === runId && who.from.agent !== undefined
        ? submitOutput(runId, who.from.agent, output).pipe(
            Effect.mapError(
              (cause) =>
                new HostRefused({
                  reason: `Your Output could not be written: ${cause.message}`,
                }),
            ),
            Effect.provideContext(bun),
          )
        : Effect.fail(
            new HostRefused({
              reason: `Only an agent of ${runId} submits its Output.`,
            }),
          );
    },
    artefactRegister: ({ runId, project, request, ...input }, { client }) =>
      ownerAsked({ runId, project }).pipe(
        Effect.flatMap((owner) =>
          artefacts
            .register(owner.facts, installation, input, request, actorOf(whoOf(client), request))
            .pipe(
              Effect.tap((answer) =>
                answer.fresh
                  ? recordAudit(owner.trail, {
                      operation: "artefact-register",
                      request,
                      ...whoOf(client),
                      asked: parseJson(Schema.Json, stringifyJson(input)),
                      result: Artefact,
                      value: answer.item,
                    }).pipe(Effect.orDie)
                  : Effect.void,
              ),
              Effect.map(({ item }) => ({
                address: { installation, ...owner.address, id: item.id },
                item,
                retained: {
                  revision: item.revision,
                  digest: item.digest,
                  size: item.size,
                },
              })),
            ),
        ),
        Effect.provideContext(bun),
      ),
    artefactSeen: ({ runId, project, id, revision, request }, { client }) =>
      ownerAsked({ runId, project }).pipe(
        Effect.flatMap((owner) =>
          artefacts
            .seen(owner.facts.id, id, revision, request, actorOf(whoOf(client), request))
            .pipe(
              Effect.tap((answer) =>
                answer.fresh
                  ? recordAudit(owner.trail, {
                      operation: "artefact-seen",
                      request,
                      ...whoOf(client),
                      asked: { id, revision },
                      result: Artefact,
                      value: answer.item,
                    }).pipe(Effect.orDie)
                  : Effect.void,
              ),
            ),
        ),
        Effect.map((answer) => answer.item),
        Effect.provideContext(bun),
      ),
    runFile: ({ runId, ref, offset, length }) =>
      registry.view(runId).pipe(
        Effect.flatMap((view) =>
          view === null
            ? Effect.fail(new HostRefused({ reason: `no Run ${runId}` }))
            : fetchRef(
                factsOfView(env.stateDir, view),
                ref,
                { offset: offset ?? 0, length: length ?? PART_BYTES },
                env.cwd,
              ),
        ),
        Effect.provideContext(bun),
        Effect.provideService(ForgeHttp, forgeHttp),
      ),
    changeDiff: ({ runId, mr, head }) =>
      changeOf(runId, mr).pipe(
        Effect.flatMap((ref) => forgeOf(ref).changeDiff(ref, head, env.cwd)),
        Effect.provideContext(bun),
        Effect.provideService(ForgeHttp, forgeHttp),
      ),
    changeThreads: ({ runId, mr }) =>
      changeOf(runId, mr).pipe(
        Effect.flatMap((ref) => forgeOf(ref).changeThreads(ref, env.cwd)),
        Effect.provideContext(bun),
        Effect.provideService(ForgeHttp, forgeHttp),
      ),
    changeThreadWrite: ({ runId, mr, write }) =>
      changeOf(runId, mr).pipe(
        Effect.flatMap((ref) => forgeOf(ref).writeThread(ref, write, env.cwd)),
        Effect.provideContext(bun),
        Effect.provideService(ForgeHttp, forgeHttp),
      ),
    runDetail: (key) => {
      const { runId, tail, pages, refreshMr } = key;
      // WARNING: whole records say their minutes as of their read, so they follow the tick.
      if (record !== undefined) {
        return recordFrames(record, key, key.parts === true ? writes : changed).pipe(
          markFirst("host:emit", runId),
          Stream.provideContext(bun),
          Stream.orDie,
        );
      }
      let fresh = refreshMr;
      const detail = Effect.gen(function* () {
        const view = yield* registry.view(runId);
        if (view === null) {
          return null;
        }
        const run = factsOfView(env.stateDir, view);
        const target = mrOf(run);
        const mr =
          target === null
            ? null
            : yield* watchedMr({
                stateDir: env.stateDir,
                panels,
                target,
                cwd: env.cwd,
                run: shell,
                now: yield* Clock.currentTimeMillis,
                fresh,
                revive: CardRows.use((rows) => rows.revive([run.task ?? run.id])),
              });
        fresh = false;
        const runs = Arr.map(yield* registry.scoped({ _tag: "related", run: runId }), (one) =>
          factsOfView(env.stateDir, one),
        );
        const hosted = yield* Effect.context<HostServices>();
        const flow = yield* taskFlowOf(
          {
            env,
            runs,
            alive: yield* shared.alive,
            offers: (id) =>
              registry.offers(id).pipe(
                Effect.provideContext(hosted),
                Effect.orElseSucceed(() => []),
              ),
          },
          runId,
        ).pipe(Effect.orElseSucceed(() => null));
        return yield* buildRunDetail({
          env,
          runId,
          runs,
          mr,
          tail,
          pages,
          flow,
        });
      }).pipe(Effect.provideContext(bun));
      return followDetail(detail, changed).pipe(Stream.orDie);
    },
    progress: ({ runId }) => progressFor(runId),
    wrote: ({ paths, fromHook }) =>
      Effect.andThen(
        Effect.sync(() => {
          if (fromHook === true) {
            factMoved("notice");
            facts?.tell({
              runs: [],
              agents: agentsWriting(env.stateDir, paths),
            });
          }
        }),
        told(paths),
      ).pipe(Effect.provideContext(bun)),
    toasts: () => awaitingEvents(Stream.fromPubSub(toasted)),
    board: () => published.subscribe,
    boardFresh: () => published.fresh,
    faces: () => faces.subscribe,
    capabilities: () => Effect.succeed(OFFERED),
    cardDetail: ({ task, held }) =>
      Effect.gen(function* () {
        const view = Option.getOrUndefined(
          Arr.findFirst((yield* shared.latest).views, (one) => one.id === task),
        );
        if (view === undefined) {
          return null;
        }
        const detail = yield* detailOf(view, lastLinesOf);
        return detail.revision === held
          ? { _tag: "Unchanged" as const, revision: detail.revision }
          : detail;
      }),
  } satisfies Pick<
    FrontDoorHandlerMap,
    | "upload"
    | "readFile"
    | "glob"
    | "grep"
    | "writeFile"
    | "editFile"
    | "artefacts"
    | "artefactSearch"
    | "artefactRead"
    | "submitOutput"
    | "artefactRegister"
    | "artefactSeen"
    | "runFile"
    | "changeDiff"
    | "changeThreads"
    | "changeThreadWrite"
    | "runDetail"
    | "progress"
    | "wrote"
    | "toasts"
    | "board"
    | "boardFresh"
    | "faces"
    | "capabilities"
    | "cardDetail"
  >;
};
