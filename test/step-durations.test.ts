import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { RunRecords } from "../src/run-records";
import { Store } from "../src/store";
import { stepTimesByWorkflow, usualStepTimes } from "../src/step-durations";
import { laneOf } from "../src/flow";
import { encodeStepLine, STEPS_FILE } from "../src/steps";
import type { StepLine } from "../src/steps";
import { epochMs } from "../src/time";
import { memoryRecords, runEffect } from "./support/effect";

const at = (minute: number) => `2026-10-01T00:${Str.padStart(2, "0")(String(minute))}:00.000Z`;
const meta = (id: string) => ({
  id,
  title: "",
  description: "",
  kind: "agent" as const,
  role: null,
  produces: null,
});

const ran = (run: string, workflow: string, lines: ReadonlyArray<StepLine>) =>
  Effect.gen(function* () {
    yield* (yield* Store).admit({
      request: run,
      run,
      workflow,
      project: "/work",
      input: {},
      provenance: {},
      options: {},
      generation: `${workflow}@1`,
      execution: `execution-${run}`,
      task: null,
      parent: null,
    });
    yield* (yield* RunRecords).append(run, STEPS_FILE, Arr.map(lines, encodeStepLine));
  });

const took = (step: string, from: number, to: number, key = step) => {
  const returned: ReadonlyArray<StepLine> = [
    { kind: "enter", key, step: meta(step), place: null, at: at(from) },
    { kind: "leave", key, at: at(to) },
  ];
  return returned;
};

test("a Step's usual time is the median of its latest ten runs, from first entry to last leaving", () =>
  runEffect(
    Effect.gen(function* () {
      yield* ran("r0", "implement", [
        ...took("build", 20, 23),
        { kind: "enter", key: "build", step: meta("build"), place: null, at: at(24) },
        { kind: "leave", key: "build", at: at(28) },
      ]);
      for (const n of Arr.range(1, 11)) {
        yield* ran(`r${n}`, "implement", took("build", 10, 10 + n));
      }
      yield* ran("other", "review", took("build", 0, 59));
      yield* ran("few", "review", took("read", 0, 1));

      expect((yield* usualStepTimes("implement")).get("build")).toBe(7.5 * 60_000);
      expect((yield* stepTimesByWorkflow).get("review")).toEqual(new Map());
    }).pipe(Effect.provide(memoryRecords)),
  ));

test("a Step's usual time counts each run of it once, by its key", () =>
  runEffect(
    Effect.gen(function* () {
      yield* ran("r1", "plan", [
        ...took("draft", 0, 2, "draft"),
        ...took("draft", 0, 4, "draft~2"),
      ]);
      yield* ran("r2", "plan", took("draft", 0, 6));
      expect((yield* usualStepTimes("plan")).get("draft")).toBe(4 * 60_000);
    }).pipe(Effect.provide(memoryRecords)),
  ));

test("a 23-hour hold/park/wait-inflated sample is excluded from usual median baselines", () =>
  runEffect(
    Effect.gen(function* () {
      yield* ran("r1", "implement", took("build", 0, 4));
      yield* ran("r2", "implement", took("build", 0, 5));
      yield* ran("r3", "implement", took("build", 0, 6));
      yield* ran("r4", "implement", [
        {
          kind: "enter",
          key: "build",
          step: meta("build"),
          place: null,
          at: "2026-10-01T00:00:00.000Z",
        },
        { kind: "leave", key: "build", at: "2026-10-01T23:00:00.000Z" },
      ]);
      yield* ran("r5", "implement", [
        {
          kind: "enter",
          key: "build",
          step: meta("build"),
          place: null,
          at: "2026-10-02T00:00:00.000Z",
        },
        { kind: "leave", key: "build", at: "2026-10-02T23:00:00.000Z" },
      ]);
      yield* ran("r6", "implement", [
        {
          kind: "enter",
          key: "build",
          step: meta("build"),
          place: null,
          at: "2026-10-03T00:00:00.000Z",
        },
        { kind: "leave", key: "build", at: "2026-10-03T23:00:00.000Z" },
      ]);

      expect((yield* usualStepTimes("implement")).get("build")).toBe(5 * 60_000);
    }).pipe(Effect.provide(memoryRecords)),
  ));

test("a composite workflow fan-out Step omits single-step usual baselines while agent Steps keep them", () => {
  const workflowStep = {
    id: "repo-runs",
    title: "Change runs",
    description: "",
    kind: "workflow" as const,
    role: null,
    produces: null,
  };
  const agentStep = {
    id: "plan",
    title: "Plan",
    description: "",
    kind: "agent" as const,
    role: null,
    produces: null,
  };
  const lane = laneOf({
    usual: new Map([
      ["plan", 4 * 60_000],
      ["repo-runs", 23 * 60 * 60_000],
    ]),
    run: {
      id: "r1",
      workflow: "implement",
      title: "Implement",
      state: "running",
      requestedBy: null,
      execution: "running",
      note: null,
    },
    machine: "vm-mk",
    lines: [
      { kind: "forecast", steps: [agentStep, workflowStep], at: at(0) },
      { kind: "enter", key: "plan", step: agentStep, place: null, at: at(0) },
      { kind: "leave", key: "plan", at: at(4) },
      { kind: "enter", key: "repo-runs", step: workflowStep, place: null, at: at(4) },
    ],
    launches: [],
    questions: [],
    children: [],
    toCome: [],
    wait: null,
    offer: null,
    readiness: null,
    wakes: null,
    stoppedBy: null,
    now: epochMs(at(10)),
  });

  const planNode = Option.getOrUndefined(Arr.findFirst(lane.nodes, (one) => one.id === "plan"));
  const fanNode = Option.getOrUndefined(Arr.findFirst(lane.nodes, (one) => one.id === "repo-runs"));
  expect(planNode?.usual).toBe(4 * 60_000);
  expect(fanNode?.usual).toBeNull();
  expect(fanNode?.long).toBe(false);
});
