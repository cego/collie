// WARNING: the model is bundled for a browser and must load with no runtime to reach.
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { Effect, Schema, flow as Schemaflow, Result } from "effect";
import {
  cardActions,
  dispositionActions,
  flowActions,
  givenOfferInput,
  mrId,
  mrUrlOf,
  mrWords,
  openMrLabel,
  phased,
  primaryAction,
  PROTOCOL,
  Question,
  readMrRef,
  readinessOfRun,
  readyToRelease,
  RunDetail,
  TaskView,
} from "../src/board-model";
import { task } from "./support/task";
import { waitingOver } from "../src/board-model";
import { flowNode, mainFlow } from "./support/flow";
import type { FlowNode, TaskMr, TaskView as Task } from "../src/board-model";
import { stringifyJson, parseJson } from "../src/json";

const acting = (node: Partial<FlowNode>, over: Partial<Task> = {}) => {
  const base = mainFlow();
  const flow = {
    ...base,
    lanes: [{ ...base.lanes[1]!, nodes: [flowNode("work", node)] }],
    release: null,
  };
  return flowActions(
    flow,
    task({
      run: "build-run",
      agents: [{ name: "builder", status: "working", now: null, run: "build-run" }],
      ...over,
    }),
  );
};

test.each([
  [
    "agent at work",
    { kind: "agent", state: "running", agent: "builder" },
    {},
    "terminal",
    ["tell", "note"],
  ],
  ["failed Step", { state: "failed" }, { state: "failed" }, "retry", ["note", "retry-noted"]],
  ["stopped Step", { state: "stopped" }, { state: "stopped" }, "retry", ["note", "retry-noted"]],
  [
    "open question",
    {
      kind: "question",
      state: "needs-you",
      questions: [{ name: "go", id: "go", open: true, asked: null, answered: null, by: null }],
      agent: "builder",
    },
    {},
    "answer",
    ["terminal"],
  ],
  [
    "pending proposal",
    { state: "needs-you", wait: "proposal" },
    { decision: { kind: "proposal", id: "p", hash: "h", text: "Proposed", actions: [] } },
    "proposal",
    ["note"],
  ],
  [
    "stalled agent",
    { state: "needs-you", wait: "stalled", agent: "builder" },
    {},
    "terminal",
    ["tell", "note"],
  ],
  [
    "parked agent",
    { state: "waiting", wait: "parked", agent: "builder" },
    {},
    "terminal",
    ["tell", "note"],
  ],
  ["held Step", { state: "waiting", wait: "hold" }, { held: "Held" }, "continue", ["note"]],
  ["done with agent open", { state: "done", agent: "builder" }, { state: "done" }, null, ["tell"]],
  ["release", { kind: "release", url: "https://forge/pipeline/1" }, {}, "open", []],
  [
    "merge request",
    { produces: "merge-request", url: "https://forge/mr/1" },
    {},
    "open",
    ["pause", "note"],
  ],
  [
    "linked Run",
    {
      kind: "link",
      link: { run: "child", machine: "laptop", state: "failed", said: null, canResume: true },
    },
    {},
    "open",
    ["retry"],
  ],
  [
    "primary offer",
    { id: "offer:next", kind: "offer" },
    { offer: { id: "next", title: "Next" } },
    "start",
    [],
  ],
] as const)("the Flow offers only what works for %s", (_title, node, over, primary, actions) => {
  const offered = acting(node, over).lanes[0]!.nodes[0]!;
  expect(offered.primary).toBe(primary);
  expect(offered.actions).toEqual([...actions]);
});

test.each([
  ["running cannot retry", { state: "failed" }, {}, ["note"]],
  ["agent gone", { state: "running", agent: "gone" }, {}, ["note"]],
  ["no hold", { state: "waiting", wait: "hold" }, {}, ["note"]],
  [
    "answered question",
    {
      kind: "question",
      state: "done",
      questions: [{ name: "go", id: "go", open: false, asked: null, answered: "then", by: "mk" }],
    },
    {},
    [],
  ],
  ["memory", { state: "waiting", wait: "memory", agent: "builder" }, {}, ["note"]],
  ["usage", { state: "waiting", wait: "usage", agent: "builder" }, {}, ["note"]],
  ["timer", { state: "waiting", wait: "timer" }, {}, ["note"]],
  ["check", { state: "waiting", wait: "check" }, {}, ["note"]],
  ["expected", { state: "expected", agent: "builder" }, {}, ["pause", "note"]],
  ["not run", { state: "not-run" }, {}, []],
] as const)("the Flow takes away actions when %s", (_title, node, over, actions) => {
  expect(acting(node, over).lanes[0]!.nodes[0]!).toMatchObject({
    primary: null,
    actions: [...actions],
  });
});

test("a Flow lane offers controls for its own state, and follow-up only on its leader", () => {
  expect(acting({ state: "running" }).lanes[0]!.actions).toEqual(["hold", "stop"]);
  expect(acting({ state: "waiting", wait: "hold" }, { held: "Held" }).lanes[0]!.actions).toEqual([
    "release",
    "stop",
  ]);
  expect(acting({ state: "failed" }, { state: "failed" }).lanes[0]!.actions).toEqual(["resume"]);
  const base = mainFlow();
  expect(flowActions(base, task({ run: "build-run", state: "done" })).lanes[0]!.actions).toEqual(
    [],
  );
  const done = {
    ...base,
    lanes: Arr.map(base.lanes, (lane) => ({ ...lane, execution: "completed" as const })),
  };
  expect(flowActions(done, task({ run: "build-run", state: "done" })).lanes[1]!.actions).toEqual([
    "follow-up",
  ]);
});

test("a terminal workflow error cannot retry a Step through resume", () => {
  const base = mainFlow();
  const flow = {
    ...base,
    lanes: [
      {
        ...base.lanes[1]!,
        execution: "failed" as const,
        nodes: [flowNode("work", { state: "failed" })],
      },
    ],
  };
  expect(
    flowActions(flow, task({ run: "build-run", state: "failed" })).lanes[0]!.nodes[0]!.primary,
  ).toBeNull();
});

test.each([
  ["ci", "failed", "https://forge/pipeline/7"],
  ["merged", "stopped", "https://forge/mr/12"],
] as const)(
  "a forge Release node %s opens its address while its Run can resume",
  (id, state, url) => {
    const base = mainFlow();
    const flow = {
      ...base,
      release: [flowNode(id, { kind: "release", declared: false, state, url })],
    };
    const offered = flowActions(flow, task({ run: "build-run", state: "stopped" }));
    expect(offered.lanes[1]!.actions).toContain("resume");
    expect(offered.release![0]!).toMatchObject({ primary: "open", actions: [] });
  },
);

test("a Release node with no forge address offers no native Retry", () => {
  const base = mainFlow();
  const offered = flowActions(
    { ...base, release: [flowNode("ci", { kind: "release", declared: false, state: "failed" })] },
    task({ run: "build-run", state: "stopped" }),
  );
  expect(offered.release![0]!).toMatchObject({ primary: null, actions: [] });
});

test("a Step's reused agent stays addressable under another Run of the Task", () => {
  const offered = acting(
    { state: "running", agent: "builder" },
    { agents: [{ name: "builder", run: "another-run", status: "working", now: null }] },
  );
  expect(offered.lanes[0]!.nodes[0]!).toMatchObject({
    primary: "terminal",
    actions: ["tell", "note"],
  });
});

const MODULE = new URL("../src/board-model.ts", import.meta.url).pathname;
const RUNTIME_ONLY = /^(bun(:|$)|node:|@effect\/platform-bun)/;

const bundled = Effect.gen(function* () {
  const reached: Array<string> = [];
  const built = yield* Effect.promise(() =>
    Bun.build({
      entrypoints: [MODULE],
      target: "browser",
      format: "iife",
      plugins: [
        {
          name: "runtime-only",
          setup(build) {
            build.onResolve({ filter: RUNTIME_ONLY }, (args) => {
              reached.push(`${args.importer} imports ${args.path}`);
              return undefined;
            });
          },
        },
      ],
    }),
  );
  const errors = Arr.filter(built.logs, (log) => log.level === "error");
  const code = built.success ? yield* Effect.promise(() => built.outputs[0]!.text()) : "";
  return { errors, reached, code };
});

test("the board model bundles for a browser without a Bun-only import", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { errors, reached, code } = yield* bundled;
      expect(errors).toEqual([]);
      expect(reached).toEqual([]);
      expect(code).not.toMatch(/\bBun\./);
    }),
  ));

test("loading the board model does nothing but define it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { code } = yield* bundled;
      // WARNING: only what a browser has: process, timers, fetch or console at load throws here.
      const sandbox = { TextEncoder, TextDecoder, console: undefined };
      expect(() => runInNewContext(code, sandbox)).not.toThrow();
      expect(Rec.keys(sandbox)).toEqual(["TextEncoder", "TextDecoder", "console"]);
    }),
  ));

test("a TaskView carries its open questions, and one from an older host without them still decodes", () => {
  const question = {
    kind: "question" as const,
    run: "run-1",
    id: "c-1",
    step: "build",
    topic: "the branch",
    text: "Which branch?",
    options: [],
  };
  const older = {
    id: "task-1",
    name: "Pure board module",
    project: "/work/collie",
    state: "blocked",
    steps: [],
    sentence: "Waiting on your answer about the branch.",
    age: "2m",
    drift: null,
    held: null,
    heldBy: null,
    decision: question,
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
    run: "run-1",
    runs: ["run-1"],
    at: 1_700_000_000_000,
  };
  const decode = Schemaflow(
    Schema.decodeUnknownResult(Schema.toCodecJson(TaskView)),
    Result.getOrThrow,
  );

  expect(decode(older).questions).toBeUndefined();
  const newer = { ...older, questions: [question, { ...question, id: "c-2" }] };
  expect(decode(parseJson(Schema.Unknown, stringifyJson(newer))).questions).toEqual(
    newer.questions,
  );
  expect(decode(older).unseen).toBeUndefined();
  expect(decode({ ...older, unseen: true }).unseen).toBe(true);
});

test("a TaskView from v0.118.0 has no merge request list and still decodes; a newer one keeps its list beside the scalar, on protocol 5", () => {
  const api = "https://gitlab.cego.dk/cego/api/-/merge_requests/7";
  const older = {
    id: "task-1",
    name: "Pure board module",
    project: "/work/collie",
    state: "done",
    steps: [],
    sentence: "api!7 is open; nothing has checked it.",
    age: "2m",
    drift: null,
    held: null,
    heldBy: null,
    decision: null,
    agents: [],
    children: [],
    mr: api,
    branch: null,
    disposition: null,
    landed: false,
    ended: null,
    mrState: "open",
    planReady: false,
    offer: null,
    run: "run-1",
    runs: ["run-1"],
    at: 1_700_000_000_000,
  };
  const entry = (repo: string, iid: number) => ({
    id: `gitlab.cego.dk/cego/${repo}!${iid}`,
    mr: `https://gitlab.cego.dk/cego/${repo}/-/merge_requests/${iid}`,
    label: `cego/${repo}!${iid}`,
    short: `${repo}!${iid}`,
    url: `https://gitlab.cego.dk/cego/${repo}/-/merge_requests/${iid}`,
    run: `r-${repo}`,
    state: "open",
    checks: null,
    head: null,
    ready: false,
    disposition: null,
    waitsOn: [],
  });
  const decode = Schemaflow(
    Schema.decodeUnknownResult(Schema.toCodecJson(TaskView)),
    Result.getOrThrow,
  );

  expect(decode(older).mrs).toBeUndefined();
  expect(decode(older).mr).toBe(api);
  const newer = decode({ ...older, mrs: [entry("api", 7), entry("web", 8)] });
  expect(Arr.map(newer.mrs ?? [], (one) => one.id)).toEqual([
    "gitlab.cego.dk/cego/api!7",
    "gitlab.cego.dk/cego/web!8",
  ]);
  expect(PROTOCOL).toBe(5);
});

test("a TaskView and a RunDetail survive a round trip through JSON", () => {
  const view: TaskView = {
    id: "task-1",
    name: "Pure board module",
    project: "/work/collie",
    state: "blocked",
    steps: [{ name: "build", state: "blocked" }],
    sentence: "Waiting on your answer about the branch.",
    age: "2m",
    drift: null,
    held: null,
    heldBy: null,
    decision: {
      kind: "question",
      run: "run-1",
      id: "c-1",
      step: "build",
      topic: "the branch",
      text: "Which branch?",
      options: [{ id: "main", title: "main", subtitle: null }],
    },
    agents: [{ name: "implementer", status: "working", now: null, run: "run-1" }],
    children: [{ repo: "api", run: null, state: "todo", mr: null }],
    mr: null,
    branch: "mk/board",
    disposition: null,
    landed: false,
    ended: null,
    mrState: "on-stage",
    planReady: false,
    offer: { id: "implement", title: "Implement it" },
    run: "run-1",
    runs: ["run-1"],
    at: 1_700_000_000_000,
  };
  const json = Schema.toCodecJson(TaskView);
  expect(
    Schemaflow(
      Schema.decodeUnknownResult(json),
      Result.getOrThrow,
    )(parseJson(Schema.Unknown, stringifyJson(view))),
  ).toEqual(view);

  const detail: RunDetail = {
    id: "run-1",
    dir: "/state/runs/run-1",
    title: "Pure board module",
    status: "running",
    inputs: [{ name: "plan", value: "/plans/x", source: "flag" }],
    steps: [{ id: "build", status: "running", note: "", took: null, agents: ["implementer"] }],
    handoffs: [],
    intent: { goal: "One module", constraints: [] },
    review: { _tag: "None", reason: "no review yet" },
    plan: {
      spec: { _tag: "Text", text: "# Spec", truncated: false },
      tickets: [{ file: "01-a.md", title: "A", done: false }],
    },
    outputs: [{ step: "build", where: "out.json", state: "missing", text: "" }],
    tail: null,
    attention: { category: "none", reason: "running", explanation: "", actions: [] },
    outcome: {
      kind: null,
      gaps: [],
      obstacle: null,
      next: null,
      delivered: null,
      metrics: {
        timeToFirstEvidence: null,
        verifications: { pass: 0, fail: 0, unstable: 0, byCollie: 0 },
        slices: { done: 0, total: 1 },
        rework: 0,
        peakContext: null,
        halts: [],
        obstacles: [],
      },
    },
    finishedAt: 0,
    mr: { _tag: "Unavailable", reason: "no glab" },
    findings: [{ severity: "major", title: "Off by one", file: "a.ts", line: 3, detail: null }],
    verifications: [
      { id: "v1", name: "test", result: "pass", expect: "pass", exit: 0, at: "t", by: "collie" },
    ],
    steering: [],
    evidence: [{ name: "shot.png", bytes: 3 }],
    diff: {
      base: "abc",
      live: true,
      files: [{ path: "a.ts", status: "modified", added: 1, removed: null }],
    },
  };
  expect(
    Schemaflow(
      Schema.decodeUnknownResult(Schema.toCodecJson(RunDetail)),
      Result.getOrThrow,
    )(parseJson(Schema.Unknown, stringifyJson(detail))),
  ).toEqual(detail);
});

const LAB = "gitlab.cego.dk/cego/app";
const HUB = "github.com/cego/collie";
const GITLAB_42 = {
  ref: { project: LAB, iid: "42" },
  target: `mr:${LAB}!42`,
  label: "cego/app!42",
  short: "app!42",
  url: `https://${LAB}/-/merge_requests/42`,
  noun: "merge request",
  checks: "pipeline",
  sign: "!",
};
const GITHUB_30 = {
  ref: { project: HUB, iid: "30" },
  target: `mr:${HUB}#30`,
  label: "cego/collie#30",
  short: "collie#30",
  url: `https://${HUB}/pull/30`,
  noun: "pull request",
  checks: "checks",
  sign: "#",
};

test.each([
  ["a GitLab target", `mr:${LAB}!42`, undefined, GITLAB_42],
  ["a GitLab URL", `https://${LAB}/-/merge_requests/42/diffs?tab=x`, undefined, GITLAB_42],
  ["a GitLab URL without its scheme", `${LAB}/-/merge_requests/42`, undefined, GITLAB_42],
  ["a typed !iid", "!42", { project: LAB }, GITLAB_42],
  ["a typed iid", " 42 ", { project: LAB }, GITLAB_42],
  ["a typed #iid in a GitLab checkout", "#42", { project: LAB }, GITLAB_42],
  ["a GitHub target", `mr:${HUB}#30`, undefined, GITHUB_30],
  ["a GitHub URL", `https://${HUB}/pull/30/files`, undefined, GITHUB_30],
  ["a typed #number", "#30", { project: HUB }, GITHUB_30],
  ["a typed number", "30", { project: HUB }, GITHUB_30],
  [
    "the old bare target",
    "mr:42",
    undefined,
    {
      ref: { project: null, iid: "42" },
      target: "mr:42",
      label: "42",
      short: "!42",
      url: null,
      noun: "merge request",
      checks: "pipeline",
      sign: "!",
    },
  ],
  ["GitHub's owner/repo#n", "cego/collie#30", undefined, GITHUB_30],
])("%s reads as one merge request and writes back", (_, text, typedIn, want) => {
  const ref = readMrRef(text, typedIn);
  expect(ref).toEqual(want.ref);
  const { ref: _ref, ...words } = want;
  expect(mrWords(ref!)).toEqual(words);
});

test.each([
  ["a URL on neither forge", "https://bitbucket.org/cego/app/pull-requests/3"],
  ["a pull URL off github.com", "https://example.com/cego/app/pull/3"],
  ["a GitHub URL that is not a pull request", `https://${HUB}/issues/3`],
  ["a target with no number", `mr:${LAB}`],
  ["a GitHub target written as GitLab's", `mr:${HUB}!30`],
  ["a GitLab target written as GitHub's", `mr:${LAB}#42`],
  ["a typed number nobody said was typed", "42"],
  ["a branch", "branch:main...x"],
])("%s is not a merge request", (_, text) => {
  expect(readMrRef(text)).toBeNull();
});

const SPILNU = "gitlab.cego.dk/spilnu/app";

test.each([
  [
    "a GitLab URL",
    "https://GitLab.cego.dk/Spilnu/App/-/merge_requests/42",
    undefined,
    `${SPILNU}!42`,
  ],
  [
    "a GitHub URL",
    "https://github.com/Cego/Collie/pull/300/files",
    undefined,
    "github.com/cego/collie#300",
  ],
  [
    "a GitLab URL with the default HTTPS port, as claims recorded it",
    "https://gitlab.cego.dk:443/spilnu/app/-/merge_requests/42",
    undefined,
    "gitlab.cego.dk:443/spilnu/app!42",
  ],
  ["an mr: target", "mr:gitlab.cego.dk/SPILNU/app!42", undefined, `${SPILNU}!42`],
  ["GitHub's owner/repo#n", "Cego/Collie#300", undefined, "github.com/cego/collie#300"],
  ["a typed !n", "!42", { project: "gitlab.cego.dk/Spilnu/App" }, `${SPILNU}!42`],
  ["an MR id", `${SPILNU}!42`, undefined, `${SPILNU}!42`],
  ["a legacy bare mr: target in its checkout", "mr:42", { project: SPILNU }, `${SPILNU}!42`],
  ["a hostless label in its checkout", "Spilnu/App!42", { project: SPILNU }, `${SPILNU}!42`],
  ["a short label in its checkout", "app!42", { project: SPILNU }, `${SPILNU}!42`],
  ["a bare !n with no project", "!42", undefined, null],
  ["a bare !n typed nowhere", "!42", { project: null }, null],
  ["a legacy bare mr: target read anywhere", "mr:42", undefined, null],
  ["a hostless label read anywhere", "spilnu/app!42", undefined, null],
  ["a hostless label of another checkout", "spilnu/web!42", { project: SPILNU }, null],
  ["a label that only ends like its checkout", "pnu/app!42", { project: SPILNU }, null],
  ["anything else", "branch:main...x", undefined, null],
])("%s has the MR id it names", (_, text, typedIn, id) => {
  expect(mrId(text, typedIn)).toBe(id);
});

test.each([
  {
    mr: "https://github.com/cego/collie/pull/30",
    url: "https://github.com/cego/collie/pull/30",
    open: ["Open PR", "Open pull request"],
    ref: "collie#30",
  },
  {
    mr: "https://gitlab.cego.dk/cego/collie/-/merge_requests/151",
    url: "https://gitlab.cego.dk/cego/collie/-/merge_requests/151",
    open: ["Open MR", "Open merge request"],
    ref: "collie!151",
  },
])("a card offers to open $mr, and disposing of it records $ref", ({ mr, url, open, ref }) => {
  const waiting = task({ state: "done", landed: false, mr });
  const action = primaryAction(waiting);
  expect(action?.kind).toBe("open-mr");
  if (action?.kind !== "open-mr") {
    return;
  }
  expect(mrUrlOf(action.mr)).toBe(url);
  expect([openMrLabel(action.mr, true), openMrLabel(action.mr, false)]).toEqual([...open]);
  expect(Arr.some(cardActions(waiting), (one) => one.kind === "open-mr")).toBe(true);
  expect(primaryAction({ ...waiting, mrState: "closed" })).toEqual({
    kind: "dispose",
    disposition: "superseded",
    ref,
  });
});

const entryOf: (repo: string, iid: number, over?: Partial<TaskMr>) => TaskMr = (
  repo,
  iid,
  over = {},
) => ({
  id: `gitlab.cego.dk/cego/${repo}!${iid}`,
  mr: `https://gitlab.cego.dk/cego/${repo}/-/merge_requests/${iid}`,
  label: `cego/${repo}!${iid}`,
  short: `${repo}!${iid}`,
  url: `https://gitlab.cego.dk/cego/${repo}/-/merge_requests/${iid}`,
  run: `r-${repo}`,
  state: "open",
  checks: null,
  head: null,
  ready: false,
  disposition: null,
  waitsOn: [],
  ...over,
});
const APP12 = entryOf("app", 12);
const API7 = entryOf("api", 7);
const appRef = { project: "gitlab.cego.dk/cego/app", iid: "12" };
const apiRef = { project: "gitlab.cego.dk/cego/api", iid: "7" };

test("a card of several merge requests opens and disposes of each by its own MR id", () => {
  const view = task({ state: "done", landed: false, mr: APP12.mr, mrs: [APP12, API7] });

  const opens = Arr.filter(cardActions(view), (one) => one.kind === "open-mr");
  expect(opens).toEqual([
    { kind: "open-mr", mr: appRef, named: "app!12" },
    { kind: "open-mr", mr: apiRef, named: "api!7" },
  ]);
  expect(Arr.map(opens, (one) => openMrLabel(one.mr, false, one.named))).toEqual([
    "Open MR app!12",
    "Open MR api!7",
  ]);

  const disposals = dispositionActions(view);
  expect(disposals).toEqual([
    { kind: "dispose", disposition: "merged", ref: APP12.id, named: "app!12" },
    { kind: "dispose", disposition: "abandoned", ref: APP12.id, named: "app!12" },
    { kind: "dispose", disposition: "merged", ref: API7.id, named: "api!7" },
    { kind: "dispose", disposition: "abandoned", ref: API7.id, named: "api!7" },
  ]);
});

test("the primary action of several merge requests is about the first one waiting on the human", () => {
  const closed = task({
    state: "done",
    landed: false,
    mr: APP12.mr,
    mrState: "open",
    mrs: [APP12, { ...API7, state: "closed" }],
  });
  expect(primaryAction(closed)).toEqual({
    kind: "dispose",
    disposition: "superseded",
    ref: API7.id,
    named: "api!7",
  });
  expect(
    Arr.filter(dispositionActions(closed), (one) => one.kind === "dispose" && one.ref === API7.id),
  ).toHaveLength(3);

  const said = task({
    ...closed,
    mrs: [
      APP12,
      { ...API7, state: "closed", disposition: "abandoned" },
      entryOf("web", 8, { ready: true }),
    ],
  });
  expect(primaryAction(said)).toEqual({
    kind: "open-mr",
    mr: { project: "gitlab.cego.dk/cego/web", iid: "8" },
    named: "web!8",
  });
});

test("a card of one merge request has the actions and labels it always had", () => {
  const view = task({ state: "done", landed: false, mr: APP12.mr, mrs: [APP12] });
  expect(cardActions(view)).toEqual([
    { kind: "go-to-tab" },
    { kind: "open-mr", mr: appRef },
    { kind: "offers" },
    { kind: "follow-up" },
  ]);
  expect(primaryAction(view)).toEqual({ kind: "open-mr", mr: appRef });
  expect(openMrLabel(appRef, true)).toBe("Open MR");
  expect(openMrLabel(appRef, false)).toBe("Open merge request");
  const closed = {
    ...view,
    mrState: "closed" as const,
    mrs: [{ ...APP12, state: "closed" as const }],
  };
  expect(primaryAction(closed)).toEqual({
    kind: "dispose",
    disposition: "superseded",
    ref: "app!12",
  });
  const disposals = dispositionActions(closed);
  expect(disposals).toEqual([
    { kind: "dispose", disposition: "merged", ref: "app!12" },
    { kind: "dispose", disposition: "abandoned", ref: "" },
    { kind: "dispose", disposition: "superseded", ref: "app!12" },
  ]);
});

const MR = "mr:gitlab.example.com/mk/project!7";
const HEAD = "1a2b3c4d5e6f";
const mergeableNow = {
  now: 1_000_000,
  read: 1_000_000,
  head: HEAD,
  readHead: HEAD,
  succeeded: true,
  mr: MR,
  mrState: "open",
  draft: false,
  checks: { state: "passed", at: HEAD },
  ci: { state: "passed" },
  blocking: 0,
  mergeable: { state: "mergeable", said: "mergeable" },
} as const;

test("ready to release is mergeable now, and nothing is missing", () => {
  expect(readyToRelease(mergeableNow)).toEqual({ ready: true, missing: [] });
  expect(readyToRelease({ ...mergeableNow, ci: { state: "none" } }).ready).toBe(true);
});

test("freshness revokes ready to release when a forge answer ages or belongs to another head", () => {
  const now = 1_000_000;
  for (const freshness of [
    { now, read: now - 11 * 60_000, head: HEAD, readHead: HEAD },
    { now, read: now, head: HEAD, readHead: "another-head" },
    { now, read: null, head: HEAD, readHead: HEAD },
  ]) {
    const ready = readyToRelease({ ...mergeableNow, ...freshness });
    expect(ready.ready).toBe(false);
    expect(ready.missing).toContainEqual(
      expect.objectContaining({ fact: "mergeable", settling: true }),
    );
  }
});

test("stale readiness still decodes through protocol 5's missing-fact vocabulary", () => {
  const previous = Schema.Struct({
    ready: Schema.Boolean,
    missing: Schema.Array(
      Schema.Struct({
        fact: Schema.Literals([
          "succeeded",
          "leads",
          "mr-open",
          "not-draft",
          "checks",
          "ci",
          "review",
          "mergeable",
        ]),
        said: Schema.String,
        settling: Schema.Boolean,
      }),
    ),
  });
  const stale = readyToRelease({ ...mergeableNow, read: 0 });
  expect(stale.ready).toBe(false);
  expect(Schema.is(previous)(stale)).toBe(true);
});

test("each fact ready to release needs is named when it is missing, and whether it may yet come", () => {
  const missing = (over: Partial<Parameters<typeof readyToRelease>[0]>) =>
    Arr.map(readyToRelease({ ...mergeableNow, ...over }).missing, ({ fact, settling }) => [
      fact,
      settling,
    ]);
  expect(missing({ succeeded: false })).toEqual([["succeeded", false]]);
  expect(missing({ mr: null })).toEqual([["mr-open", false]]);
  expect(missing({ mrState: "merged" })).toEqual([["mr-open", false]]);
  expect(missing({ mrState: null })).toEqual([["mr-open", true]]);
  expect(missing({ draft: true })).toEqual([["not-draft", false]]);
  expect(missing({ checks: { state: "failed", name: "check", at: HEAD } })).toEqual([
    ["checks", false],
  ]);
  expect(missing({ checks: { state: "running" } })).toEqual([["checks", true]]);
  expect(missing({ checks: { state: "unchecked" } })).toEqual([["checks", false]]);
  expect(missing({ ci: { state: "failed", name: "lint" } })).toEqual([["ci", false]]);
  expect(missing({ ci: { state: "running" } })).toEqual([["ci", true]]);
  expect(missing({ ci: null })).toEqual([["ci", true]]);
  expect(missing({ ci: { state: "unknown" } })).toEqual([["ci", false]]);
  expect(missing({ blocking: 2 })).toEqual([["review", false]]);
  expect(missing({ mergeable: { state: "blocked", said: "not_approved" } })).toEqual([
    ["mergeable", false],
  ]);
  expect(missing({ mergeable: { state: "unknown", said: "checking" } })).toEqual([
    ["mergeable", true],
  ]);
  expect(missing({ mergeable: null })).toEqual([["mergeable", true]]);

  const said = Arr.map(
    readyToRelease({
      ...mergeableNow,
      ci: { state: "failed", name: "lint" },
      mergeable: { state: "blocked", said: "conflict" },
    }).missing,
    (one) => one.said,
  );
  expect(said).toEqual(["lint failed in CI", "the forge says it cannot merge: conflict"]);
});

test("one Run is ready only where it leads its card, and a Run on no card says whether one may come", () => {
  const ready = { ready: true, missing: [] };
  const card = task({ run: "r2", runs: ["r1", "r2"], ready: true, readiness: ready });
  expect(readinessOfRun("r2", card, true)).toEqual(ready);
  expect(readinessOfRun("r1", card, true)).toEqual({
    ready: false,
    missing: [{ fact: "leads", said: "r2 leads its Task now", settling: false }],
  });
  expect(Arr.map(readinessOfRun("r3", undefined, false).missing, (one) => one.settling)).toEqual([
    true,
  ]);
  expect(Arr.map(readinessOfRun("r3", undefined, true).missing, (one) => one.settling)).toEqual([
    false,
  ]);
});

test("an offer's text arguments are read as it declares them, null included, and none is added", () => {
  const drawn = {
    type: "object",
    properties: {
      note: { type: "string" },
      count: { anyOf: [{ type: "integer" }, { type: "null" }] },
      flag: { type: "boolean" },
    },
    required: ["note", "count", "flag"],
  };
  expect(givenOfferInput(drawn, { note: "null", count: "null" })).toEqual({
    note: "null",
    count: null,
  });
  expect(givenOfferInput(drawn, { count: "2", extra: "7" })).toEqual({ count: 2, extra: "7" });
});

test("an offer's list arguments use JSON outside the form, preserving invalid text for refusal", () => {
  const drawn = {
    properties: { reviewers: { type: "array", items: { type: "string" } } },
  };
  expect(givenOfferInput(drawn, { reviewers: '["alice","bob"]' })).toEqual({
    reviewers: ["alice", "bob"],
  });
  expect(givenOfferInput(drawn, { reviewers: "[]" })).toEqual({ reviewers: [] });
  expect(givenOfferInput(drawn, { reviewers: "alice\nbob" })).toEqual({
    reviewers: "alice\nbob",
  });
  expect(givenOfferInput(drawn, { reviewers: '["alice"' })).toEqual({
    reviewers: '["alice"',
  });
});

test("a Question decodes with every questionnaire key kept, and without any of them", () => {
  const decode = Schemaflow(Schema.decodeUnknownResult(Question), Result.getOrThrow);
  const asked = {
    kind: "question" as const,
    run: "run-1",
    id: "next",
    step: "implement",
    topic: "next",
    text: "A criteria hand-back reported a blocker",
    options: [{ id: "hand-back", title: "Hand back", subtitle: null }],
  };
  expect(decode(asked)).toEqual(asked);
  const questionnaire = {
    ...asked,
    options: [
      {
        id: "hand-back",
        title: "Hand back",
        subtitle: "Re-run the criteria check after you amend the ticket.",
        detail: "Re-run the criteria check after you amend the ticket.",
        recommended: true,
      },
      { id: "stop", title: "Stop", subtitle: null, recommended: false },
    ],
    hold: { offered: false, why: "Run already held" },
    steer: { agent: null, why: "no agent of this Run is live to redirect" },
    shortfall: "this workflow recommended none",
  };
  expect(decode(questionnaire)).toEqual(questionnaire);
});

test("a Task's phase is where its work is, and needs marks blockers and ready shipping Gos", () => {
  const nothingBuilt = { branch: null, mr: null };
  const onlyMr = { branch: null, mr: "https://gitlab.cego.dk/content/app/-/merge_requests/7" };
  const cases: ReadonlyArray<readonly [string, Partial<Task>, string]> = [
    ["queued with no branch", { ...nothingBuilt, queued: true, state: "quiet" }, "unspecified"],
    ["queued with a merge request", { ...onlyMr, queued: true, state: "quiet" }, "unspecified"],
    ["plan ready", { ...nothingBuilt, state: "done", landed: false, planReady: true }, "feature"],
    ["working with a merge request", { ...onlyMr, state: "active" }, "feature"],
    ["blocked on a question with a branch", { state: "blocked" }, "feature"],
    ["blocked on a question with nothing built", { ...nothingBuilt, state: "blocked" }, "feature"],
    ["Waiting on you with a merge request", { ...onlyMr, state: "done", landed: false }, "feature"],
    ["Ready to ship", { ...onlyMr, state: "blocked", shipping: "merge" }, "feature"],
    ["Finished", { ...onlyMr, state: "done", landed: true }, "feature"],
  ];

  const read = Arr.map(cases, ([name, over, outcome]) => {
    const view = phased(task(over), outcome);
    return `${name}: ${view.phase}${view.needs === true ? ", needs you" : ""}`;
  });

  expect(read).toEqual([
    "queued with no branch: planning",
    "queued with a merge request: review",
    "plan ready: planning",
    "working with a merge request: building",
    "blocked on a question with a branch: review, needs you",
    "blocked on a question with nothing built: building, needs you",
    "Waiting on you with a merge request: review",
    "Ready to ship: review, needs you",
    "Finished: done",
  ]);
});

test("an agent-only Thread wait is drawn on a working card and never moves it out of Working", () => {
  const waits = new Map([
    ["working", "Waiting on Task chat"],
    ["blocked", "Waiting on Project Manager"],
  ]);
  const [working, blocked, idle] = waitingOver(
    [
      phased(task({ id: "working", state: "active" }), ""),
      phased(task({ id: "blocked", state: "blocked" }), ""),
      phased(task({ id: "idle", state: "quiet" }), ""),
    ],
    waits,
  );
  expect(working!.waiting).toBe("Waiting on Task chat");
  expect(working!.phase).toBe("building");
  expect(working!.needs).toBeUndefined();
  expect(blocked!.waiting).toBeUndefined();
  expect(blocked!.needs).toBe(true);
  expect(idle!.waiting).toBeUndefined();
});
