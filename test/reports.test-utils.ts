import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import { hostRecords, registeredAt } from "./support/records";
import { expect } from "bun:test";
import { shardedTest } from "./support/sharded";
import { Effect, FileSystem, Option, Schema, Stream, flow, Result } from "effect";
import { writeConfigValue } from "../src/config";
import { connect, frontDoor, socketOf, ownerOf } from "../src/host";
import { readEnv } from "../src/env";
import { Herdr } from "../src/herdr";
import { peersOf } from "../src/peers";
import { holderLives } from "../src/lock";
import { readTask } from "../src/task";
import { runEffect } from "./support/effect";
import { exec } from "./support/command";
import { stopHost, until } from "./support/host";
import { twoMachines } from "./support/peers";
import { recordIn } from "../src/board-model";

export const SHARES = 3;

export const register = (share: number) => {
  const test = shardedTest(share, SHARES);

  const encode = flow(
    Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
    Result.getOrThrow,
  );
  const result = {
    answer: "The Machines page uses the last peer build.",
    cause: "The peer's bundle is never rebuilt after it changes.",
    summary: "The Machines page uses the last peer build.",
    findings: [
      {
        severity: "major",
        title: "The cached build is stale",
        file: "desktop/src/shared/in-sync.ts",
        basis: "fact",
        evidence: "the page shows the bundle's first build",
        suggested: "fix",
      },
    ],
  };
  const root = new URL("../", import.meta.url).pathname;

  type Case =
    | "delivered"
    | "gone"
    | "away"
    | "away-close"
    | "restart"
    | "upstream"
    | "stale"
    | "sibling"
    | "failed"
    | "cli-path";
  const story = (mode: Case, harness = "claude") =>
    runEffect(
      twoMachines(
        "collie-report-",
        (first, second) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const remote = `${first.world.home}/repository.git`;
            yield* exec(["git", "init", "--bare", "-q", remote]);
            for (const side of [first, second]) {
              yield* fs.writeFileString(`${side.world.project}/source.txt`, side.name);
              yield* exec(["git", "add", "source.txt"], { cwd: side.world.project });
              yield* exec(
                [
                  "git",
                  "-c",
                  "user.name=Test",
                  "-c",
                  "user.email=test@example.test",
                  "commit",
                  "-qm",
                  "Initial checkout",
                ],
                { cwd: side.world.project },
              );
              yield* exec(["git", "remote", "add", "origin", "git@github.com:cego/collie.git"], {
                cwd: side.world.project,
              });
              yield* exec(
                ["git", "config", `url.${remote}.insteadOf`, "git@github.com:cego/collie.git"],
                { cwd: side.world.project },
              );
              yield* fs.writeFileString(
                `${Str.split(side.env.PATH!, ":")[0]}/claude`,
                "#!/bin/sh\necho 2.1.300\n",
                { mode: 0o755 },
              );
              yield* writeConfigValue(side.world.config, "projects.root", side.world.project);
            }
            yield* exec(["git", "switch", "-qc", "shared-topic"], { cwd: second.world.project });
            yield* exec(["git", "push", "-q", "origin", "shared-topic"], {
              cwd: second.world.project,
            });
            yield* fs.copyFile(
              `${root}workflows/investigate.workflow.ts`,
              `${first.world.install}/workflows/investigate.workflow.ts`,
            );
            for (const name of ["investigate.md", "measuring.ts", "measuring.md", "selected.ts"]) {
              yield* fs.copyFile(
                `${root}workflows/${name}`,
                `${first.world.install}/workflows/${name}`,
              );
            }
            yield* fs.makeDirectory(`${first.world.install}/personas`, { recursive: true });
            yield* fs.copyFile(
              `${root}personas/investigator.md`,
              `${first.world.install}/personas/investigator.md`,
            );
            if (mode === "failed") {
              yield* fs.writeFileString(
                `${first.world.install}/workflows/investigate.workflow.ts`,
                `import {defineWorkflow,WorkflowError} from "collie"; import {Effect,Schema} from "effect";
export default defineWorkflow({id:"investigate",title:"Failed investigation",description:"Fails before launch",input:Schema.Struct({goal:Schema.String}),hints:{goal:"goal"},checkout:"branch",closes:"reported",run:()=>Effect.fail(new WorkflowError({reason:"The laptop cannot reproduce this goal"}))});`,
              );
            }
            const reportText =
              mode === "failed" ? "The laptop cannot reproduce this goal" : result.summary;
            const releaseClose =
              mode === "away-close" ? first.core.hold("terminal.kill") : () => undefined;
            const boot = {};
            const launch =
              mode === "restart" ? { ...boot, COLLIE_HOST_CRASH_AT: "reported" } : boot;
            if (mode === "upstream") {
              yield* exec(["git", "remote", "rename", "origin", "upstream"], {
                cwd: first.world.project,
              });
              yield* exec(["git", "remote", "add", "origin", "git@github.com:mk/fork.git"], {
                cwd: first.world.project,
              });
            }
            if (mode === "stale") {
              yield* exec(["git", "branch", "shared-topic"], { cwd: first.world.project });
            }
            const localOutputs = `${first.world.home}/outputs.json`;
            const farOutputs = `${second.world.home}/outputs.json`;
            yield* fs.writeFileString(localOutputs, encode([null]));
            const built = { verdict: "done" };
            const openedSession = {
              writes: [],
              sh: 'printf ses_requester > "${PROMPT_PATH%.prompt.md}.session"',
              output: built,
            };
            yield* fs.writeFileString(
              farOutputs,
              encode([harness === "opencode" ? openedSession : built]),
            );
            expect(
              (yield* first.cli(["machine", "list"], {
                ...launch,
              })).envelope.ok,
            ).toBe(true);
            const requesterStart = yield* second.cli([
              "run",
              "start",
              "attended",
              "--harness",
              harness,
              "--model",
              "default",
              "--input",
              "work=ask a laptop",
            ]);
            const { runId: requesterRun } = yield* Schema.decodeUnknownEffect(
              Schema.Struct({ runId: Schema.String }),
            )(requesterStart.envelope.data).pipe(Effect.orDie);
            const secondHost = yield* connect(second.world.state);
            yield* until(
              () => secondHost.run({ runId: requesterRun }),
              (view) => Arr.some(view?.waiting ?? [], (one) => one.answer === null),
            );
            const requester = Option.getOrUndefined(
              Arr.findFirst(
                yield* registeredAt(second.world.state),
                (one) => one.runId === requesterRun,
              ),
            )!;
            yield* first.lists([second]);
            expect((yield* first.cli(["--machine", "second", "board"])).envelope).toMatchObject({
              ok: true,
            });
            const [peer] = yield* peersOf(second.world.state);
            const caller = `${second.world.home}/caller-only`;
            if (mode === "cli-path") {
              yield* fs.makeDirectory(caller);
            }
            const asked =
              mode === "cli-path"
                ? yield* second.cli(
                    [
                      "--machine",
                      peer!.name,
                      "run",
                      "start",
                      "investigate",
                      "--input",
                      `workspace=${first.world.project}`,
                      "--input",
                      "branch=shared-topic",
                      "--input",
                      "goal=Why is the Machines page behind?",
                    ],
                    {
                      COLLIE_CWD: caller,
                      COLLIE_RUN: requesterRun,
                      COLLIE_AGENT: requester.agent,
                    },
                  )
                : yield* second.cli(
                    [
                      "tools",
                      "call",
                      "collie_do",
                      "--input",
                      encode({
                        actions: [
                          {
                            kind: "start",
                            workflow: "investigate",
                            machine: peer!.name,
                            workspace: "cego/collie",
                            inputs: {
                              goal: "Why is the Machines page behind?",
                              branch: "shared-topic",
                            },
                          },
                        ],
                      }),
                    ],
                    { COLLIE_RUN: requesterRun, COLLIE_AGENT: requester.agent },
                  );
            const text =
              mode === "cli-path"
                ? asked.envelope.ok
                  ? `start: applied; started ${(yield* Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String }))(asked.envelope.data).pipe(Effect.orDie)).runId}`
                  : encode(asked.envelope)
                : (yield* Schema.decodeUnknownEffect(Schema.Struct({ text: Schema.String }))(
                    asked.envelope.data,
                  ).pipe(Effect.orDie)).text;
            if (mode === "stale") {
              expect(text).toContain("differs from the fetched revision");
              expect(
                (yield* exec(["git", "rev-parse", "shared-topic"], { cwd: first.world.project }))
                  .stdout,
              ).toBe(
                (yield* exec(["git", "rev-parse", "HEAD"], { cwd: first.world.project })).stdout,
              );
              expect(yield* registeredAt(first.world.state)).toHaveLength(0);
              return;
            }
            expect(text).toContain("start: applied");
            const runId = /started (run-[a-z0-9]+)/.exec(text)?.[1];
            expect(runId).toBeDefined();
            if (runId === undefined) {
              return;
            }
            const firstHost = yield* connect(first.world.state);
            const view = yield* until(
              () => firstHost.run({ runId }),
              (view) => view !== null,
            );
            expect(view).toMatchObject({
              project: first.world.project,
              branch: "shared-topic",
              requestedBy: {
                run: requesterRun,
                agent: requester.agent,
                machine: { name: "second" },
              },
              closes: "reported",
            });
            expect(view!.cwd).not.toBe(first.world.project);
            expect(
              Str.trim((yield* exec(["git", "rev-parse", "HEAD"], { cwd: view!.cwd })).stdout),
            ).toBe(
              Str.trim(
                (yield* exec(["git", "rev-parse", "HEAD"], {
                  cwd: second.world.project,
                })).stdout,
              ),
            );
            expect(
              Str.trim(
                (yield* exec(
                  [
                    "git",
                    "rev-parse",
                    `${mode === "upstream" ? "upstream" : "origin"}/shared-topic`,
                  ],
                  { cwd: first.world.project },
                )).stdout,
              ),
            ).toBe(
              Str.trim(
                (yield* exec(["git", "rev-parse", "HEAD"], {
                  cwd: second.world.project,
                })).stdout,
              ),
            );
            const ready = yield* until(
              () =>
                Effect.all({
                  rows: registeredAt(first.world.state),
                  view: firstHost.run({ runId }),
                }),
              (read) =>
                Arr.some(read.rows, (one) => one.runId === runId) ||
                read.view?.status.status === "failed" ||
                read.view?.parked != null,
            );
            const entry = Option.getOrUndefined(
              Arr.findFirst(ready.rows, (one) => one.runId === runId),
            );
            if (entry === undefined && mode !== "failed") {
              return yield* Effect.die(
                new Error(
                  encode({
                    view: ready.view,
                    log: yield* fs
                      .readFileString(`${first.world.state}/agents/${runId}/agents.log`)
                      .pipe(Effect.orElseSucceed(() => "")),
                  }),
                ),
              );
            }
            const task = yield* hostRecords(first.world.state, readTask(view!.task!)).pipe(
              Effect.orDie,
            );
            let sibling: string | undefined;
            if (mode === "sibling") {
              yield* fs.writeFileString(
                localOutputs,
                encode([{ writes: [], output: null, owed: true }, { verdict: "done" }]),
              );
              const started = yield* first.cli(
                [
                  "run",
                  "start",
                  "completed-agent",
                  "--task",
                  task!.id,
                  "--input",
                  "goal=keep planner",
                ],
                { ...boot },
              );
              expect(started.envelope.ok).toBe(true);
              const other = (yield* Schema.decodeUnknownEffect(
                Schema.Struct({ runId: Schema.String }),
              )(started.envelope.data).pipe(Effect.orDie)).runId;
              yield* until(
                () => firstHost.run({ runId: other }),
                (row) => row?.status.status === "complete",
              );
              sibling = Option.getOrUndefined(
                Arr.findFirst(yield* registeredAt(first.world.state), (one) => one.runId === other),
              )?.paneId;
              expect(sibling).toBeDefined();
            }
            // WARNING: stopped, not killed: core starts a running Run's lost agent again.
            if (mode === "gone") {
              expect((yield* second.cli(["run", "stop", requesterRun])).envelope.ok).toBe(true);
            }
            if (mode === "away" || mode === "away-close") {
              yield* stopHost(second.world.state);
            }
            const before = mode === "restart" ? yield* ownerOf(first.world.state) : null;
            if (mode !== "failed") {
              yield* fs.writeFileString(
                `${first.world.state}/agents/${runId}/investigate.json`,
                encode(result),
              );
            }
            if (mode === "restart") {
              yield* until(
                () => fs.readFileString(second.coreLog),
                (log) => pipe_(log, Str.includes(` of ${runId} on `)),
              );
              yield* until(
                () => (before === null ? Effect.succeed(false) : holderLives(before)),
                (alive) => !alive,
              );
              expect((yield* first.cli(["machine", "list"], { ...boot })).envelope.ok).toBe(true);
            }
            const linkedLines = () =>
              fs.readFileString(`${first.world.state}/host.log`).pipe(
                Effect.map(
                  (log) =>
                    Arr.filter(Str.split(log, "\n"), (line) =>
                      pipe_(line, Str.includes("second is linked: ")),
                    ).length,
                ),
                Effect.orElseSucceed(() => 0),
              );
            if (mode === "away-close") {
              yield* until(
                () => fs.readFileString(first.coreLog),
                (log) => pipe_(log, Str.includes('"cmd":"terminal.kill"')),
              );
              const linkedBefore = yield* linkedLines();
              yield* second.cli(["board"]);
              yield* until(linkedLines, (count) => count > linkedBefore);
              releaseClose();
            }
            const readReport = () =>
              firstHost.run({ runId }).pipe(Effect.map((view) => view?.report ?? null));
            const report = yield* until(
              readReport,
              (report) =>
                report?.closed === true && (mode !== "away-close" || report.state === "delivered"),
            ).pipe(
              Effect.catchCause(() =>
                Effect.gen(function* () {
                  throw new Error(
                    encode({
                      report: yield* readReport(),
                      view: yield* firstHost.run({ runId }),
                      log: yield* fs
                        .readFileString(`${first.world.state}/agents/${runId}/agents.log`)
                        .pipe(Effect.orElseSucceed(() => "")),
                      host: yield* fs
                        .readFileString(`${first.world.state}/host.log`)
                        .pipe(Effect.orElseSucceed(() => "")),
                      calls: Str.split(yield* fs.readFileString(first.coreLog), "\n").slice(-15),
                    }),
                  );
                }),
              ),
            );

            expect(report!.state).toBe(
              mode === "gone" || mode === "away" ? "undelivered" : "delivered",
            );
            if (report!.state === "undelivered") {
              expect(report!.note.length).toBeGreaterThan(0);
            }
            const live = yield* new Herdr(readEnv(first.env)).agentList();
            expect(Arr.some(live, (one) => one.paneId === entry?.paneId)).toBe(false);
            if (sibling !== undefined) {
              expect(Arr.some(live, (one) => one.paneId === sibling)).toBe(true);
            }
            const reports = Arr.filter(
              Str.split(yield* fs.readFileString(second.coreLog), "\n"),
              (line) => pipe_(line, Str.includes(`From ${entry?.agent ?? "host"} of ${runId} on `)),
            );
            expect(reports).toHaveLength(mode === "gone" || mode === "away" ? 0 : 1);
            if (reports[0] !== undefined) {
              const kept = /Their message is in (\S+)\. Read it whole/.exec(reports[0])?.[1] ?? "";
              const report = yield* fs.readFileString(kept);
              expect(report).toContain(reportText);
              expect(report).toContain(`collie run show ${runId}`);
              expect(report).toContain(mode === "failed" ? "failed" : "complete");
            }
            const door = yield* frontDoor(socketOf(first.world.state));
            if (mode === "delivered") {
              const source = Option.getOrUndefined(
                Arr.findFirst(
                  (yield* door.artefacts({ runId, refresh: true })).items,
                  (one) => one.role === "report",
                ),
              );
              expect(source).toBeDefined();
              const parent = yield* secondHost.run({ runId: requesterRun });
              const linked = Option.getOrUndefined(
                Arr.findFirst(parent?.narratives ?? [], (one) => one.address?.run === runId),
              );
              expect(linked?.address).toMatchObject({
                installation: source!.installation,
                run: runId,
                id: source!.id,
                revision: 1,
                step: "investigate",
              });
              const read = yield* door.artefactRead({
                runId,
                id: source!.id,
                revision: 1,
                offset: 0,
              });
              expect(Buffer.from(read.content, "base64").toString()).toContain(
                "The cached build is stale",
              );
              const parentDoor = yield* frontDoor(socketOf(second.world.state));
              expect(
                Arr.filter(
                  (yield* parentDoor.artefacts({ runId: requesterRun, refresh: true })).items,
                  (one) => one.role === "report",
                ),
              ).toEqual([]);
            }
            const detail = yield* door
              .runDetail({ runId, tail: false, pages: 1, refreshMr: false })
              .pipe(Stream.map(recordIn), Stream.runHead);
            expect(Option.getOrNull(detail)).toMatchObject({
              requestedBy: { run: requesterRun, agent: requester.agent },
              report: { state: report!.state, closed: true },
            });
            const shown = yield* first.cli(["run", "show", runId]);
            expect(shown.envelope.data).toMatchObject({
              run: {
                requestedBy: { run: requesterRun, agent: requester.agent },
                report: { state: report!.state, closed: true },
              },
            });
            if (mode === "gone") {
              const before = yield* linkedLines();
              const recorded = yield* readReport();
              yield* stopHost(first.world.state);
              yield* first.cli(["board"], { ...boot });
              yield* until(linkedLines, (count) => count > before);
              expect(
                (yield* (yield* connect(first.world.state)).run({ runId }))?.report ?? null,
              ).toEqual(recorded);
              expect(
                Arr.filter(Str.split(yield* fs.readFileString(second.coreLog), "\n"), (line) =>
                  pipe_(line, Str.includes(` of ${runId} on `)),
                ),
              ).toHaveLength(0);
            }
          }),
        ["attended.workflow.ts", "completed-agent.workflow.ts"],
      ),
    );

  test("a Run started by an agent on another Machine reports back and closes", () =>
    story("delivered"));
  test("a report to a gone agent is recorded undelivered, still closes and is not sent again", () =>
    story("gone"));
  test("a report to an away Machine is bounded and recorded", () => story("away"));
  test("a report to a Machine that comes back while the Run is closing is sent again once it closes", () =>
    story("away-close"));
  test("a host restarting after delivery records one report and closes", () => story("restart"));

  for (const harness of ["codex", "pi", "opencode"]) {
    test(`a report reaches a ${harness} requester without immediate-delivery capability`, () =>
      story("delivered", harness));
  }
  test("a remote investigation cuts its checkout from upstream's fetched branch", () =>
    story("upstream"));
  test("a remote start refuses a stale local branch without replacing local work", () =>
    story("stale"));
  test("a finished sibling Run's live agent keeps the reported Run's workspace", () =>
    story("sibling"));

  test("a failed remote Run reports its reason and closes without a launched agent", () =>
    story("failed"));

  test("a direct remote CLI start fetches in its named checkout instead of the caller directory", () =>
    story("cli-path"));
};
