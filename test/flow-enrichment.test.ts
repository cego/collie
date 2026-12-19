import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { Effect, FileSystem, Result, Schema, Stream, flow as fnFlow } from "effect";
import * as Statement from "effect/sql/Statement";
import { recordIn } from "../src/board-model";
import { taskFlowOf } from "../src/board";
import { flowInputsFor, taskFlowFor } from "../src/flow-read";
import { readEnv } from "../src/env";
import { frontDoor, socketOf } from "../src/host";
import { recordLaunch } from "../src/launches";
import { recordsReadLayer } from "../src/records";
import { RunRecords } from "../src/run-records";
import { appendStepLine, readStepLines } from "../src/steps";
import { writeTask } from "../src/task";
import { readTaskRuns } from "../src/task-record";
import { epochMs } from "../src/time";
import { appendVerification } from "../src/verify";
import { checked } from "./board.test-utils";
import { runEffect } from "./support/effect";
import { until } from "./support/host";
import { launchesAt, madeRun } from "./support/records";
import { collie, proves } from "./support/world";

const stepMeta = (
  id: string,
  title: string,
  kind: "agent" | "workflow" | "check" | "question" = "agent",
) => ({
  id,
  title,
  description: "",
  kind,
  role: null,
  produces: null,
});

const writePlan = (
  planDir: string,
  tickets: ReadonlyArray<{ readonly file: string; readonly body: string }>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${planDir}/issues`, { recursive: true });
    for (const ticket of tickets) {
      yield* fs.writeFileString(`${planDir}/issues/${ticket.file}`, ticket.body);
    }
  });

test("multi-Wave DetailFlow embeds enriched child Change FlowLinks with clean names, metadata, and dynamic steps[]", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-flow-enrich-" });
      const project = `${dir}/project`;
      yield* fs.makeDirectory(`${project}/.git`, { recursive: true });
      yield* fs.makeDirectory(`${project}/api/.git`, { recursive: true });
      const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: project });

      const parent = yield* madeRun(dir, {
        id: "r-parent",
        workflow: "implement",
        task: "task-waves",
        cwd: project,
        state: "running",
        created: "2026-10-23T09:00:00.000Z",
      });
      yield* writePlan(`${parent.dir}/plan`, [
        {
          file: "01-security.md",
          body: "# Security\n**Blocked by:** None\n**Repo:** .\n**Change:** security\n",
        },
        {
          file: "02-api-schema.md",
          body: "# API Schema\n**Blocked by:** None\n**Repo:** api\n**Change:** schema\n",
        },
        {
          file: "03-consolidation.md",
          body: "# Consolidation\n**Blocked by:** 01, 02\n**Repo:** .\n**Change:** consolidation\n",
        },
      ]);

      const security = yield* madeRun(dir, {
        id: "r-security",
        workflow: "implement",
        task: "task-waves",
        parent: parent.id,
        cwd: project,
        repo: ".",
        change: "security",
        branch: "feat/flow--security",
        state: "waiting",
        created: "2026-10-23T09:01:00.000Z",
        asking: [
          {
            name: "q-review",
            prompt: "Confirm token rotation policy?",
            options: [{ id: "rotate", title: "Rotate", detail: "Rotate tokens" }],
          },
        ],
        engine: {
          execution: "suspended",
          wakes: null,
          questions: [
            {
              name: "q-review",
              asked: "2026-10-23T09:06:00.000Z",
              answered: null,
              by: null,
              open: true,
              text: "Confirm token rotation policy?",
            },
          ],
        },
      });

      const apiSchema = yield* madeRun(dir, {
        id: "r-api-schema",
        workflow: "implement",
        task: "task-waves",
        parent: parent.id,
        cwd: `${project}/api`,
        repo: "api",
        change: "schema",
        branch: "feat/flow--schema",
        mr: "https://gitlab.example.com/team/api/-/merge_requests/412",
        state: "succeeded",
        created: "2026-10-23T09:01:00.000Z",
        finished: "2026-10-23T09:09:00.000Z",
        summary: "Schema migration complete",
      });

      const fanStep = stepMeta("repo-runs", "Change runs", "workflow");
      const buildStep = stepMeta("build", "Build", "agent");
      const reviewStep = stepMeta("review", "Review", "agent");
      const checksStep = stepMeta("checks", "Checks", "check");

      yield* appendStepLine(parent.dir, {
        kind: "forecast",
        steps: [fanStep],
        at: "2026-10-23T09:00:00.000Z",
      });
      yield* appendStepLine(parent.dir, {
        kind: "enter",
        key: "repo-runs@.--security",
        step: fanStep,
        place: { item: ".--security", items: [".--security", "api--schema", ".--consolidation"] },
        at: "2026-10-23T09:01:00.000Z",
      });
      yield* appendStepLine(parent.dir, {
        kind: "child",
        key: "repo-runs@.--security",
        run: security.id,
        at: "2026-10-23T09:01:01.000Z",
      });
      yield* appendStepLine(parent.dir, {
        kind: "enter",
        key: "repo-runs@api--schema",
        step: fanStep,
        place: { item: "api--schema", items: [".--security", "api--schema", ".--consolidation"] },
        at: "2026-10-23T09:01:02.000Z",
      });
      yield* appendStepLine(parent.dir, {
        kind: "child",
        key: "repo-runs@api--schema",
        run: apiSchema.id,
        at: "2026-10-23T09:01:03.000Z",
      });

      yield* appendStepLine(security.dir, {
        kind: "forecast",
        steps: [buildStep, reviewStep, checksStep],
        at: "2026-10-23T09:01:00.000Z",
      });
      yield* appendStepLine(security.dir, {
        kind: "enter",
        key: "build",
        step: buildStep,
        place: null,
        at: "2026-10-23T09:01:00.000Z",
      });
      yield* appendStepLine(security.dir, {
        kind: "leave",
        key: "build",
        at: "2026-10-23T09:05:00.000Z",
      });
      yield* appendStepLine(security.dir, {
        kind: "enter",
        key: "review",
        step: reviewStep,
        place: null,
        at: "2026-10-23T09:05:00.000Z",
      });
      yield* appendStepLine(security.dir, {
        kind: "question",
        key: "review",
        name: "q-review",
        at: "2026-10-23T09:06:00.000Z",
      });

      yield* recordLaunch({
        runId: security.id,
        operation: "review",
        role: "reviewer",
        workflow: "implement",
        agent: "reviewer-sec",
        harness: "claude",
        model: "claude-opus-4",
        reused: false,
        output: `${security.dir}/review-out.json`,
        at: epochMs("2026-10-23T09:05:05.000Z"),
        step: { step: "review", place: null, key: "review" },
      });

      yield* appendStepLine(apiSchema.dir, {
        kind: "forecast",
        steps: [buildStep, checksStep],
        at: "2026-10-23T09:01:00.000Z",
      });
      yield* appendStepLine(apiSchema.dir, {
        kind: "enter",
        key: "build",
        step: buildStep,
        place: null,
        at: "2026-10-23T09:01:00.000Z",
      });
      yield* appendStepLine(apiSchema.dir, {
        kind: "leave",
        key: "build",
        at: "2026-10-23T09:06:00.000Z",
      });
      yield* appendStepLine(apiSchema.dir, {
        kind: "enter",
        key: "checks",
        step: checksStep,
        place: null,
        at: "2026-10-23T09:06:00.000Z",
      });
      yield* appendStepLine(apiSchema.dir, {
        kind: "leave",
        key: "checks",
        at: "2026-10-23T09:09:00.000Z",
      });

      const flow = yield* taskFlowOf(
        {
          env,
          runs: [parent, security, apiSchema],
          tasks: [],
          registered: [],
          proposals: [],
          mrStates: new Map([["gitlab.example.com/team/api!412", "open"]]),
        },
        parent.id,
      );

      expect(flow).not.toBeNull();
      const parentLane = Option.getOrUndefined(
        Arr.findFirst(flow!.lanes, (one) => one.run === parent.id),
      );
      expect(parentLane).toBeDefined();
      const fanNode = Option.getOrUndefined(
        Arr.findFirst(parentLane!.nodes, (one) => one.id === "repo-runs"),
      );
      expect(fanNode).toBeDefined();

      const secRun = Option.getOrUndefined(
        Arr.findFirst(fanNode!.runs, (one) => one.link?.run === security.id),
      );
      expect(secRun?.title).toBe("security");
      expect(secRun?.wave).toBe(1);
      expect(secRun?.link).toMatchObject({
        run: security.id,
        name: "security",
        branch: "feat/flow--security",
        model: "claude/claude-opus-4",
        agent: "reviewer-sec",
        started: epochMs("2026-10-23T09:01:00.000Z"),
        wait: "decision",
        attention: "Confirm token rotation policy?",
      });
      expect(secRun?.link?.heartbeat).toBeTruthy();
      expect(secRun?.link?.steps).toEqual([
        {
          id: "build",
          label: "Build",
          state: "done",
          started: epochMs("2026-10-23T09:01:00.000Z"),
          ended: epochMs("2026-10-23T09:05:00.000Z"),
        },
        {
          id: "review",
          label: "Review",
          state: "needs-you",
          started: epochMs("2026-10-23T09:05:00.000Z"),
          wait: "decision",
        },
        {
          id: "checks",
          label: "Checks",
          state: "expected",
        },
      ]);

      const apiRun = Option.getOrUndefined(
        Arr.findFirst(fanNode!.runs, (one) => one.link?.run === apiSchema.id),
      );
      expect(apiRun?.title).toBe("api/schema");
      expect(apiRun?.wave).toBe(1);
      expect(apiRun?.link).toMatchObject({
        run: apiSchema.id,
        name: "api/schema",
        branch: "feat/flow--schema",
        started: epochMs("2026-10-23T09:01:00.000Z"),
        ended: epochMs("2026-10-23T09:09:00.000Z"),
        mr: {
          id: "!412",
          url: "https://gitlab.example.com/team/api/-/merge_requests/412",
          state: "open",
        },
      });
      expect(apiRun?.link?.steps).toEqual([
        {
          id: "build",
          label: "Build",
          state: "done",
          started: epochMs("2026-10-23T09:01:00.000Z"),
          ended: epochMs("2026-10-23T09:06:00.000Z"),
        },
        {
          id: "checks",
          label: "Checks",
          state: "done",
          started: epochMs("2026-10-23T09:06:00.000Z"),
          ended: epochMs("2026-10-23T09:09:00.000Z"),
        },
      ]);

      const queued = Option.getOrUndefined(
        Arr.findFirst(fanNode!.runs, (one) => one.id === "repo:.--consolidation"),
      );
      expect(queued?.title).toBe("consolidation");
      expect(queued?.wave).toBe(2);
      expect(queued?.link?.name).toBe("consolidation");
    }),
  ));

test("a custom non-implement workflow with a workflow fan-out Step projects enriched Wave FlowLinks without workflow-name branching", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-flow-custom-" });
      const project = `${dir}/project`;
      yield* fs.makeDirectory(project, { recursive: true });
      const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: project });

      const parent = yield* madeRun(dir, {
        id: "r-custom-parent",
        workflow: "audit-fleet",
        task: "task-custom",
        cwd: project,
        state: "running",
        created: "2026-10-23T10:00:00.000Z",
      });
      const worker = yield* madeRun(dir, {
        id: "r-custom-worker",
        workflow: "audit-unit",
        task: "task-custom",
        parent: parent.id,
        cwd: project,
        repo: ".",
        change: "billing",
        branch: "audit/billing",
        state: "running",
        created: "2026-10-23T10:01:00.000Z",
      });

      const fanStep = stepMeta("dispatch-units", "Dispatch units", "workflow");
      const alphaStep = stepMeta("compile-spec", "Compile Spec", "agent");
      const betaStep = stepMeta("audit-drift", "Audit Drift", "check");
      const gammaStep = stepMeta("publish-bundle", "Publish Bundle", "agent");

      yield* appendStepLine(parent.dir, {
        kind: "forecast",
        steps: [fanStep],
        at: "2026-10-23T10:00:00.000Z",
      });
      yield* appendStepLine(parent.dir, {
        kind: "enter",
        key: "dispatch-units@.--billing",
        step: fanStep,
        place: { item: ".--billing", items: [".--billing"] },
        at: "2026-10-23T10:01:00.000Z",
      });
      yield* appendStepLine(parent.dir, {
        kind: "child",
        key: "dispatch-units@.--billing",
        run: worker.id,
        at: "2026-10-23T10:01:01.000Z",
      });

      yield* appendStepLine(worker.dir, {
        kind: "forecast",
        steps: [alphaStep, betaStep, gammaStep],
        at: "2026-10-23T10:01:00.000Z",
      });
      yield* appendStepLine(worker.dir, {
        kind: "enter",
        key: "compile-spec",
        step: alphaStep,
        place: null,
        at: "2026-10-23T10:01:00.000Z",
      });
      yield* appendStepLine(worker.dir, {
        kind: "leave",
        key: "compile-spec",
        at: "2026-10-23T10:03:00.000Z",
      });
      yield* appendStepLine(worker.dir, {
        kind: "enter",
        key: "audit-drift",
        step: betaStep,
        place: null,
        at: "2026-10-23T10:03:00.000Z",
      });

      const flow = yield* taskFlowOf(
        {
          env,
          runs: [parent, worker],
          tasks: [],
          registered: [],
          proposals: [],
          mrStates: new Map(),
        },
        parent.id,
      );

      expect(flow).not.toBeNull();
      const parentLane = Option.getOrUndefined(
        Arr.findFirst(flow!.lanes, (one) => one.run === parent.id),
      );
      const fanNode = Option.getOrUndefined(
        Arr.findFirst(parentLane!.nodes, (one) => one.id === "dispatch-units"),
      );
      expect(fanNode?.runs.length).toBe(1);
      expect(fanNode?.runs[0]?.title).toBe("billing");
      expect(fanNode?.runs[0]?.link).toMatchObject({
        run: worker.id,
        name: "billing",
        branch: "audit/billing",
        steps: [
          {
            id: "compile-spec",
            label: "Compile Spec",
            state: "done",
            started: epochMs("2026-10-23T10:01:00.000Z"),
            ended: epochMs("2026-10-23T10:03:00.000Z"),
          },
          {
            id: "audit-drift",
            label: "Audit Drift",
            state: "running",
            started: epochMs("2026-10-23T10:03:00.000Z"),
          },
          {
            id: "publish-bundle",
            label: "Publish Bundle",
            state: "expected",
          },
        ],
      });
    }),
  ));

test("readTaskRuns tags parallel child Change runs with parent, wave, and clean change while standalone and superseded Runs omit parent", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-task-runs-" });
      const project = `${dir}/project`;
      yield* fs.makeDirectory(`${project}/.git`, { recursive: true });
      yield* fs.makeDirectory(`${project}/api/.git`, { recursive: true });

      yield* writeTask({
        id: "task-runs",
        workspace: "w-task-runs",
        label: "collie | task-runs",
        cwd: project,
        created_at: "2026-10-23T08:00:00.000Z",
      });

      const oldRun = yield* madeRun(dir, {
        id: "r-old",
        workflow: "implement",
        task: "task-runs",
        cwd: project,
        state: "stopped",
        created: "2026-10-23T08:00:00.000Z",
        finished: "2026-10-23T08:10:00.000Z",
      });
      const parent = yield* madeRun(dir, {
        id: "r-parent",
        workflow: "implement",
        task: "task-runs",
        cwd: project,
        state: "running",
        created: "2026-10-23T09:00:00.000Z",
      });
      yield* writePlan(`${parent.dir}/plan`, [
        {
          file: "01-security.md",
          body: "# Security\n**Blocked by:** None\n**Repo:** .\n**Change:** security\n",
        },
        {
          file: "02-api-schema.md",
          body: "# API Schema\n**Blocked by:** None\n**Repo:** api\n**Change:** schema\n",
        },
        {
          file: "03-consolidation.md",
          body: "# Consolidation\n**Blocked by:** 01, 02\n**Repo:** .\n**Change:** consolidation\n",
        },
      ]);

      const sec = yield* madeRun(dir, {
        id: "r-sec",
        workflow: "implement",
        task: "task-runs",
        parent: parent.id,
        cwd: project,
        repo: ".",
        change: "security",
        state: "succeeded",
        created: "2026-10-23T09:01:00.000Z",
        finished: "2026-10-23T09:05:00.000Z",
      });
      const api = yield* madeRun(dir, {
        id: "r-api",
        workflow: "implement",
        task: "task-runs",
        parent: parent.id,
        cwd: `${project}/api`,
        repo: "api",
        change: "schema",
        state: "running",
        created: "2026-10-23T09:01:05.000Z",
      });
      const consolidation = yield* madeRun(dir, {
        id: "r-consolidation",
        workflow: "implement",
        task: "task-runs",
        parent: parent.id,
        cwd: project,
        repo: ".",
        change: "consolidation",
        state: "running",
        created: "2026-10-23T09:10:00.000Z",
      });

      const read = yield* readTaskRuns({
        installation: "inst-1",
        machine: "vm-mk",
        runs: Effect.succeed([oldRun, parent, sec, api, consolidation]),
        known: () => Effect.succeed([]),
        evidence: () => Effect.succeed([]),
        task: "task-runs",
      });

      expect(read).not.toBeNull();
      const byId = new Map(Arr.map(read!.record.runs, (one) => [one.run, one]));

      expect("parent" in byId.get("r-old")!).toBe(false);
      expect("wave" in byId.get("r-old")!).toBe(false);
      expect("change" in byId.get("r-old")!).toBe(false);

      expect("parent" in byId.get("r-parent")!).toBe(false);
      expect("wave" in byId.get("r-parent")!).toBe(false);
      expect("change" in byId.get("r-parent")!).toBe(false);

      expect(byId.get("r-sec")).toMatchObject({
        parent: "r-parent",
        wave: 1,
        change: "security",
      });
      expect(byId.get("r-api")).toMatchObject({
        parent: "r-parent",
        wave: 1,
        change: "api/schema",
      });
      expect(byId.get("r-consolidation")).toMatchObject({
        parent: "r-parent",
        wave: 2,
        change: "consolidation",
      });
    }),
  ));

const encodeJson = fnFlow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);
const runIdOf = fnFlow(
  Schema.decodeUnknownResult(Schema.Struct({ runId: Schema.String })),
  Result.getOrThrow,
);

test("a running workflow Step with queued expected later-Wave runs offers pause and halts cleanly before the next Wave enters", () =>
  proves(
    "collie-wave-pause-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${world.home}/outputs.json`, encodeJson([null, null]));
        const start = yield* collie(world, ["run", "start", "wave-pause", "--input", "goal=waves"]);
        expect(start.envelope.ok).toBe(true);
        const { runId } = runIdOf(start.envelope.data);
        const first = (yield* until(
          () => launchesAt(world.state, runId),
          (rows) => rows.length === 1,
        ))[0]!;

        const door = yield* frontDoor(socketOf(world.state));
        const waveNode = () =>
          door.runDetail({ runId, tail: false, pages: 1, refreshMr: false }).pipe(
            Stream.map(recordIn),
            Stream.runHead,
            Effect.map((head) =>
              Option.getOrUndefined(
                Option.flatMap(head, (present) =>
                  Option.flatMap(Option.fromNullishOr(present?.flow), (flow) =>
                    Option.flatMap(Option.fromNullishOr(flow.lanes[0]), (lane) =>
                      Arr.findFirst(lane.nodes, (node) => node.id === "wave-runs"),
                    ),
                  ),
                ),
              ),
            ),
          );

        const running = (yield* until(waveNode, (node) => node?.state === "running"))!;
        expect(running.actions).toContain("pause");
        expect(running.pauseTarget).toBe("wave-runs");

        const armed = yield* collie(world, ["run", "hold", runId, "--before", "wave-runs"]);
        expect(armed.envelope.ok).toBe(true);

        yield* fs.writeFileString(first.output, encodeJson("done"));
        const held = (yield* until(waveNode, (node) => node?.wait === "hold"))!;
        expect(held.wait).toBe("hold");
        expect((yield* launchesAt(world.state, runId)).length).toBe(1);

        const released = yield* collie(world, ["run", "release", runId]);
        expect(released.envelope.ok).toBe(true);
        const second = yield* until(
          () => launchesAt(world.state, runId),
          (rows) => rows.length === 2,
        );
        expect(second[1]?.operation).toBe("wave2");
      }),
    ["wave-pause.workflow.ts"],
  ));

test("host records waited leave stamps and excludes step_times for hold, park, and watch while keeping clean Steps", () =>
  proves(
    "collie-step-waits-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${world.home}/outputs.json`, encodeJson([null, null]));
        const readLines = (runId: string) =>
          readStepLines(`${world.state}/runs/${runId}`).pipe(
            Effect.provide(recordsReadLayer(world.state)),
          );
        const workSamples = () =>
          RunRecords.use((records) => records.stepSamples).pipe(
            Effect.map((rows) =>
              Arr.filter(rows, (row) => row.workflow === "step-waits" && row.step === "work"),
            ),
            Effect.provide(recordsReadLayer(world.state)),
          );

        const cleanStart = yield* collie(world, [
          "run",
          "start",
          "step-waits",
          "--input",
          "mode=clean",
        ]);
        expect(cleanStart.envelope.ok).toBe(true);
        const cleanRun = runIdOf(cleanStart.envelope.data).runId;
        const cleanLaunch = (yield* until(
          () => launchesAt(world.state, cleanRun),
          (rows) => rows.length === 1,
        ))[0]!;
        yield* fs.writeFileString(cleanLaunch.output, encodeJson("done"));
        const cleanLines = yield* until(
          () => readLines(cleanRun),
          (lines) => Arr.some(lines, (line) => line.kind === "leave" && line.key === "work"),
        );
        const cleanLeave = Option.getOrUndefined(
          Arr.findFirst(cleanLines, (line) => line.kind === "leave" && line.key === "work"),
        );
        expect(cleanLeave?.kind === "leave" ? cleanLeave.waited : undefined).toBeUndefined();
        expect((yield* workSamples()).length).toBe(1);

        const holdStart = yield* collie(world, [
          "run",
          "start",
          "step-waits",
          "--input",
          "mode=hold",
        ]);
        expect(holdStart.envelope.ok).toBe(true);
        const holdRun = runIdOf(holdStart.envelope.data).runId;
        const holdLaunch = (yield* until(
          () => launchesAt(world.state, holdRun),
          (rows) => rows.length === 1,
        ))[0]!;
        const held = yield* collie(world, ["run", "hold", holdRun]);
        expect(held.envelope.ok).toBe(true);
        const released = yield* collie(world, ["run", "release", holdRun]);
        expect(released.envelope.ok).toBe(true);
        yield* fs.writeFileString(holdLaunch.output, encodeJson("done"));
        const holdLines = yield* until(
          () => readLines(holdRun),
          (lines) => Arr.some(lines, (line) => line.kind === "leave" && line.key === "work"),
        );
        expect(Arr.some(holdLines, (line) => line.kind === "wait" && line.cause === "hold")).toBe(
          true,
        );
        const holdLeave = Option.getOrUndefined(
          Arr.findFirst(holdLines, (line) => line.kind === "leave" && line.key === "work"),
        );
        expect(holdLeave?.kind === "leave" ? holdLeave.waited : undefined).toBe(true);
        expect((yield* workSamples()).length).toBe(1);

        const parkStart = yield* collie(world, [
          "run",
          "start",
          "step-waits",
          "--input",
          "mode=park",
        ]);
        expect(parkStart.envelope.ok).toBe(true);
        const parkRun = runIdOf(parkStart.envelope.data).runId;
        const parkLines = yield* until(
          () => readLines(parkRun),
          (lines) => Arr.some(lines, (line) => line.kind === "leave" && line.key === "work"),
        );
        expect(Arr.some(parkLines, (line) => line.kind === "wait" && line.cause === "park")).toBe(
          true,
        );
        const parkLeave = Option.getOrUndefined(
          Arr.findFirst(parkLines, (line) => line.kind === "leave" && line.key === "work"),
        );
        expect(parkLeave?.kind === "leave" ? parkLeave.waited : undefined).toBe(true);
        expect((yield* workSamples()).length).toBe(1);

        const watchStart = yield* collie(world, [
          "run",
          "start",
          "step-waits",
          "--input",
          "mode=watch",
        ]);
        expect(watchStart.envelope.ok).toBe(true);
        const watchRun = runIdOf(watchStart.envelope.data).runId;
        const watchLines = yield* until(
          () => readLines(watchRun),
          (lines) =>
            Arr.some(
              lines,
              (line) => line.kind === "wait" && line.cause === "wait" && line.key === "work",
            ),
        );
        expect(
          Arr.some(
            watchLines,
            (line) => line.kind === "wait" && line.cause === "wait" && line.key === "work",
          ),
        ).toBe(true);
        yield* collie(world, ["run", "stop", watchRun]);
      }),
    ["step-waits.workflow.ts"],
  ));

test("Flow links carry explicit heartbeat, attention, check and merge request event times", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-flow-times-" });
      const project = `${dir}/project`;
      yield* fs.makeDirectory(project, { recursive: true });
      const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: project });
      const parent = yield* madeRun(dir, {
        id: "r-times-parent",
        workflow: "implement",
        task: "task-times",
        cwd: project,
        state: "running",
        created: "2026-10-23T09:00:00.000Z",
      });
      const child = yield* madeRun(dir, {
        id: "r-times-child",
        workflow: "implement",
        task: "task-times",
        parent: parent.id,
        cwd: project,
        repo: ".",
        change: "security",
        branch: "feat/flow--security",
        mr: "https://gitlab.example.com/team/api/-/merge_requests/412",
        state: "waiting",
        created: "2026-10-23T09:01:00.000Z",
        asking: [
          {
            name: "q-review",
            prompt: "Confirm token rotation policy?",
            options: [{ id: "rotate", title: "Rotate" }],
          },
        ],
        engine: {
          execution: "suspended",
          wakes: null,
          questions: [
            {
              name: "q-review",
              asked: "2026-10-23T09:06:00.000Z",
              answered: null,
              by: null,
              open: true,
              text: "Confirm token rotation policy?",
            },
          ],
        },
      });
      const fanStep = stepMeta("repo-runs", "Change runs", "workflow");
      const buildStep = stepMeta("build", "Build", "agent");
      const reviewStep = stepMeta("review", "Review", "agent");
      yield* appendStepLine(parent.dir, {
        kind: "forecast",
        steps: [fanStep],
        at: "2026-10-23T09:00:00.000Z",
      });
      yield* appendStepLine(parent.dir, {
        kind: "enter",
        key: "repo-runs@.--security",
        step: fanStep,
        place: { item: ".--security", items: [".--security"] },
        at: "2026-10-23T09:01:00.000Z",
      });
      yield* appendStepLine(parent.dir, {
        kind: "child",
        key: "repo-runs@.--security",
        run: child.id,
        at: "2026-10-23T09:01:01.000Z",
      });
      yield* appendStepLine(child.dir, {
        kind: "forecast",
        steps: [buildStep, reviewStep],
        at: "2026-10-23T09:01:00.000Z",
      });
      yield* appendStepLine(child.dir, {
        kind: "enter",
        key: "build",
        step: buildStep,
        place: null,
        at: "2026-10-23T09:01:00.000Z",
      });
      yield* appendStepLine(child.dir, {
        kind: "leave",
        key: "build",
        at: "2026-10-23T09:05:00.000Z",
      });
      yield* appendStepLine(child.dir, {
        kind: "enter",
        key: "review",
        step: reviewStep,
        place: null,
        at: "2026-10-23T09:05:00.000Z",
      });
      yield* appendStepLine(child.dir, {
        kind: "question",
        key: "review",
        name: "q-review",
        at: "2026-10-23T09:06:00.000Z",
      });
      yield* appendVerification(child.evidence, {
        ...checked("build check", "head"),
        run: child.id,
        step: "build",
        place: null,
        at: "2026-10-23T09:06:30.000Z",
      });
      const flow = yield* taskFlowOf(
        {
          env,
          runs: [parent, child],
          tasks: [],
          registered: [],
          proposals: [],
          mrStates: new Map([["gitlab.example.com/team/api!412", "open"]]),
          forge: new Map([
            [
              "gitlab.example.com/team/api!412",
              {
                checks: { state: "unknown" as const },
                head: null,
                read: "2026-10-23T09:07:00.000Z",
              },
            ],
          ]),
        },
        parent.id,
      );
      const fan = Option.getOrUndefined(
        Arr.findFirst(
          Option.getOrUndefined(Arr.findFirst(flow!.lanes, (one) => one.run === parent.id))!.nodes,
          (one) => one.id === "repo-runs",
        ),
      );
      const link = fan?.runs[0]?.link;
      expect(link?.heartbeatAt).toBe(epochMs("2026-10-23T09:06:00.000Z"));
      expect(link?.attentionAt).toBe(epochMs("2026-10-23T09:06:00.000Z"));
      expect(link?.checks?.[0]).toMatchObject({
        name: "build check",
        state: "done",
        at: epochMs("2026-10-23T09:06:30.000Z"),
      });
      expect(link?.checks?.[0]?.id).toBeTruthy();
      expect(link?.mr).toMatchObject({
        id: "!412",
        state: "open",
        at: epochMs("2026-10-23T09:07:00.000Z"),
      });
    }),
  ));

test("Flow links date failed Steps by their fail event and leave undated failure messages without one", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-flow-failed-" });
      const project = `${dir}/project`;
      yield* fs.makeDirectory(project, { recursive: true });
      const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: project });
      const parent = yield* madeRun(dir, {
        id: "r-failed-parent",
        workflow: "implement",
        task: "task-failed",
        cwd: project,
        state: "running",
        created: "2026-10-23T09:00:00.000Z",
      });
      const child = yield* madeRun(dir, {
        id: "r-failed-child",
        workflow: "implement",
        task: "task-failed",
        parent: parent.id,
        cwd: project,
        repo: ".",
        change: "broken",
        branch: "feat/flow--broken",
        state: "failed",
        created: "2026-10-23T09:01:00.000Z",
        finished: null,
      });
      const fanStep = stepMeta("repo-runs", "Change runs", "workflow");
      const buildStep = stepMeta("build", "Build", "agent");
      yield* appendStepLine(parent.dir, {
        kind: "forecast",
        steps: [fanStep],
        at: "2026-10-23T09:00:00.000Z",
      });
      yield* appendStepLine(parent.dir, {
        kind: "enter",
        key: "repo-runs@.--broken",
        step: fanStep,
        place: { item: ".--broken", items: [".--broken"] },
        at: "2026-10-23T09:01:00.000Z",
      });
      yield* appendStepLine(parent.dir, {
        kind: "child",
        key: "repo-runs@.--broken",
        run: child.id,
        at: "2026-10-23T09:01:01.000Z",
      });
      yield* appendStepLine(child.dir, {
        kind: "forecast",
        steps: [buildStep],
        at: "2026-10-23T09:01:00.000Z",
      });
      yield* appendStepLine(child.dir, {
        kind: "enter",
        key: "build",
        step: buildStep,
        place: null,
        at: "2026-10-23T09:01:00.000Z",
      });
      yield* appendStepLine(child.dir, {
        kind: "fail",
        key: "build",
        why: "Tests failed",
        at: "2026-10-23T09:08:30.000Z",
      });
      const flow = yield* taskFlowOf(
        {
          env,
          runs: [parent, child],
          tasks: [],
          registered: [],
          proposals: [],
          mrStates: new Map(),
        },
        parent.id,
      );
      const fan = Option.getOrUndefined(
        Arr.findFirst(
          Option.getOrUndefined(Arr.findFirst(flow!.lanes, (one) => one.run === parent.id))!.nodes,
          (one) => one.id === "repo-runs",
        ),
      );
      const link = fan?.runs[0]?.link;
      expect(link?.steps?.[0]).toMatchObject({
        id: "build",
        state: "failed",
        started: epochMs("2026-10-23T09:01:00.000Z"),
        ended: epochMs("2026-10-23T09:08:30.000Z"),
      });
      expect(link?.heartbeatAt).toBe(epochMs("2026-10-23T09:08:30.000Z"));
      expect(link?.attentionAt).toBe(epochMs("2026-10-23T09:08:30.000Z"));

      const silentParent = yield* madeRun(dir, {
        id: "r-failed-silent-parent",
        workflow: "implement",
        task: "task-silent",
        cwd: project,
        state: "running",
        created: "2026-10-23T09:02:00.000Z",
      });
      const noFail = yield* madeRun(dir, {
        id: "r-no-fail-child",
        workflow: "implement",
        task: "task-silent",
        parent: silentParent.id,
        cwd: project,
        repo: ".",
        change: "silent",
        branch: "feat/flow--silent",
        state: "failed",
        created: "2026-10-23T09:02:00.000Z",
        finished: null,
      });
      yield* appendStepLine(silentParent.dir, {
        kind: "forecast",
        steps: [fanStep],
        at: "2026-10-23T09:02:00.000Z",
      });
      yield* appendStepLine(silentParent.dir, {
        kind: "enter",
        key: "repo-runs@.--silent",
        step: fanStep,
        place: { item: ".--silent", items: [".--silent"] },
        at: "2026-10-23T09:02:00.000Z",
      });
      yield* appendStepLine(silentParent.dir, {
        kind: "child",
        key: "repo-runs@.--silent",
        run: noFail.id,
        at: "2026-10-23T09:02:01.000Z",
      });
      yield* appendStepLine(noFail.dir, {
        kind: "forecast",
        steps: [buildStep],
        at: "2026-10-23T09:02:00.000Z",
      });
      yield* appendStepLine(noFail.dir, {
        kind: "enter",
        key: "build",
        step: buildStep,
        place: null,
        at: "2026-10-23T09:02:00.000Z",
      });
      const undated = yield* taskFlowOf(
        {
          env,
          runs: [silentParent, noFail],
          tasks: [],
          registered: [],
          proposals: [],
          mrStates: new Map(),
        },
        silentParent.id,
      );
      const undatedFan = Option.getOrUndefined(
        Arr.findFirst(
          Option.getOrUndefined(
            Arr.findFirst(undated!.lanes, (one) => one.run === silentParent.id),
          )!.nodes,
          (one) => one.id === "repo-runs",
        ),
      );
      const undatedLink = undatedFan?.runs[0]?.link;
      expect(undatedLink?.steps?.[0]).toMatchObject({
        id: "build",
        state: "failed",
        started: epochMs("2026-10-23T09:02:00.000Z"),
      });
      expect(undatedLink?.steps?.[0]?.ended).toBeUndefined();
      expect(undatedLink?.heartbeatAt).toBeUndefined();
      expect(undatedLink?.attentionAt).toBeUndefined();
    }),
  ));

test("a failed Step retried on a later attempt never reuses the earlier attempt's failure time", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-flow-retried-" });
      const project = `${dir}/project`;
      yield* fs.makeDirectory(project, { recursive: true });
      const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: project });
      const parent = yield* madeRun(dir, {
        id: "r-retry-parent",
        workflow: "implement",
        task: "task-retry",
        cwd: project,
        state: "running",
        created: "2026-10-23T09:00:00.000Z",
      });
      const child = yield* madeRun(dir, {
        id: "r-retry-child",
        workflow: "implement",
        task: "task-retry",
        parent: parent.id,
        cwd: project,
        repo: ".",
        change: "retried",
        branch: "feat/flow--retried",
        state: "failed",
        created: "2026-10-23T09:00:00.000Z",
        finished: "2026-10-23T09:05:00.000Z",
      });
      const fanStep = stepMeta("repo-runs", "Change runs", "workflow");
      const buildStep = stepMeta("build", "Build", "agent");
      yield* appendStepLine(parent.dir, {
        kind: "forecast",
        steps: [fanStep],
        at: "2026-10-23T09:00:00.000Z",
      });
      yield* appendStepLine(parent.dir, {
        kind: "enter",
        key: "repo-runs@.--retried",
        step: fanStep,
        place: { item: ".--retried", items: [".--retried"] },
        at: "2026-10-23T09:00:00.000Z",
      });
      yield* appendStepLine(parent.dir, {
        kind: "child",
        key: "repo-runs@.--retried",
        run: child.id,
        at: "2026-10-23T09:00:01.000Z",
      });
      yield* appendStepLine(child.dir, {
        kind: "forecast",
        steps: [buildStep],
        at: "2026-10-23T09:00:00.000Z",
      });
      yield* appendStepLine(child.dir, {
        kind: "enter",
        key: "build",
        step: buildStep,
        place: null,
        at: "2026-10-23T09:00:00.000Z",
      });
      yield* appendStepLine(child.dir, {
        kind: "fail",
        key: "build",
        why: "Tests failed",
        at: "2026-10-23T09:02:00.000Z",
      });
      yield* appendStepLine(child.dir, {
        kind: "entry",
        cause: "restarted",
        at: "2026-10-23T09:04:00.000Z",
      });
      const flow = yield* taskFlowOf(
        {
          env,
          runs: [parent, child],
          tasks: [],
          registered: [],
          proposals: [],
          mrStates: new Map(),
        },
        parent.id,
      );
      const fan = Option.getOrUndefined(
        Arr.findFirst(
          Option.getOrUndefined(Arr.findFirst(flow!.lanes, (one) => one.run === parent.id))!.nodes,
          (one) => one.id === "repo-runs",
        ),
      );
      const link = fan?.runs[0]?.link;
      expect(link?.steps?.[0]).toMatchObject({
        id: "build",
        state: "failed",
        started: epochMs("2026-10-23T09:00:00.000Z"),
      });
      expect(link?.steps?.[0]?.ended).toBeUndefined();
      expect(link?.heartbeatAt).toBeUndefined();
      expect(link?.attentionAt).toBeUndefined();
      expect(link?.attention).toBe("Failed");
    }),
  ));

test("Flow links read all linked Runs' verifications in one batched projection", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-flow-proofs-" });
      const project = `${dir}/project`;
      yield* fs.makeDirectory(project, { recursive: true });
      const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: project });
      const parent = yield* madeRun(dir, {
        id: "r-proof-parent",
        workflow: "implement",
        task: "task-proof",
        cwd: project,
        state: "running",
        created: "2026-10-23T09:00:00.000Z",
      });
      const first = yield* madeRun(dir, {
        id: "r-proof-first",
        workflow: "implement",
        task: "task-proof",
        parent: parent.id,
        cwd: project,
        repo: ".",
        change: "first",
        branch: "feat/flow--first",
        state: "succeeded",
        created: "2026-10-23T09:01:00.000Z",
        finished: "2026-10-23T09:05:00.000Z",
      });
      const second = yield* madeRun(dir, {
        id: "r-proof-second",
        workflow: "implement",
        task: "task-proof",
        parent: parent.id,
        cwd: `${project}/api`,
        repo: "api",
        change: "second",
        branch: "feat/flow--second",
        state: "succeeded",
        created: "2026-10-23T09:01:05.000Z",
        finished: "2026-10-23T09:06:00.000Z",
      });
      const fanStep = stepMeta("fan", "Fan", "workflow");
      const buildStep = stepMeta("build", "Build", "agent");
      yield* appendStepLine(parent.dir, {
        kind: "forecast",
        steps: [fanStep],
        at: "2026-10-23T09:00:00.000Z",
      });
      for (const [index, run] of [first, second].entries()) {
        const item = index === 0 ? ".--first" : "api--second";
        const at = index === 0 ? "2026-10-23T09:01:00.000Z" : "2026-10-23T09:01:02.000Z";
        yield* appendStepLine(parent.dir, {
          kind: "enter",
          key: `fan@${item}`,
          step: fanStep,
          place: { item, items: [".--first", "api--second"] },
          at,
        });
        yield* appendStepLine(parent.dir, {
          kind: "child",
          key: `fan@${item}`,
          run: run.id,
          at,
        });
        yield* appendStepLine(run.dir, {
          kind: "forecast",
          steps: [buildStep],
          at: "2026-10-23T09:01:00.000Z",
        });
        yield* appendStepLine(run.dir, {
          kind: "enter",
          key: "build",
          step: buildStep,
          place: null,
          at: "2026-10-23T09:01:00.000Z",
        });
        yield* appendStepLine(run.dir, {
          kind: "leave",
          key: "build",
          at: "2026-10-23T09:04:00.000Z",
        });
      }
      yield* appendVerification(parent.evidence, {
        ...checked("parent check", "head"),
        run: parent.id,
        step: "fan",
        place: null,
        at: "2026-10-23T09:04:10.000Z",
      });
      yield* appendVerification(first.evidence, {
        ...checked("first check", "head"),
        run: first.id,
        step: "build",
        place: null,
        at: "2026-10-23T09:04:20.000Z",
      });
      yield* appendVerification(second.evidence, {
        ...checked("second check", "head"),
        run: second.id,
        step: "build",
        place: null,
        at: "2026-10-23T09:04:30.000Z",
      });
      const proofTask = {
        rows: [parent],
        all: [parent, first, second],
        repoRunsOf: new Map([[parent.id, [first, second]]]),
        waves: [],
        leader: parent,
        settled: false,
        waitOf: () => null,
        offer: null,
        mr: null,
        merging: "",
        mrState: null,
        mrStates: new Map(),
        ci: null,
        readiness: null,
        mrOf: () => null,
        mrIdOf: () => Effect.succeed(null),
      };
      const inputs = yield* flowInputsFor(env, proofTask.all);
      let verificationQueries = 0;
      const flow = yield* taskFlowFor(env, proofTask, inputs).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Effect.sync(() => {
            const sql = statement.compile()[0] ?? "";
            if (Str.includes("CASE WHEN l.kind = 'fail' THEN b.body END AS tail")(sql)) {
              verificationQueries += 1;
            }
            return statement;
          }),
        ),
      );
      expect(verificationQueries).toBe(1);
      const parentLane = Option.getOrUndefined(
        Arr.findFirst(flow.lanes, (one) => one.run === parent.id),
      );
      const fan = Option.getOrUndefined(
        Arr.findFirst(parentLane!.nodes, (one) => one.id === "fan"),
      );
      expect(fan?.evidence).toBe(1);
      const links = Arr.map(fan?.runs ?? [], (one) => one.link);
      const firstLink = Option.getOrUndefined(Arr.findFirst(links, (one) => one?.run === first.id));
      const secondLink = Option.getOrUndefined(
        Arr.findFirst(links, (one) => one?.run === second.id),
      );
      expect(Arr.map(firstLink?.checks ?? [], (one) => one.name)).toEqual(["first check"]);
      expect(Arr.map(secondLink?.checks ?? [], (one) => one.name)).toEqual(["second check"]);
    }),
  ));
