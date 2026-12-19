import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { Clock, Effect, FileSystem } from "effect";
import type { Types } from "effect";
import type {
  Flow,
  FlowLane,
  FlowLink,
  FlowLinkCheck,
  FlowLinkMr,
  FlowLinkStep,
  FlowLinkWait,
  FlowNode,
  FlowRun,
  MrState,
} from "./board-model";
import { mrLabel, mrRefOf, mrUrlOf } from "./board-model";
import { lastAudit, whoActed } from "./audit";
import type { PluginEnv } from "./env";
import { currentOf, laneOf, linkSaid, linkState, releaseRow } from "./flow";
import type { ChildFact, LaneWait } from "./flow";
import { readLaunches } from "./launches";
import { runTitle } from "./naming";
import { machineName } from "./peers";
import type { RunFacts, RunState } from "./runs";
import { readStepLines } from "./steps";
import { readStepSteering } from "./step-steering";
import { stepTimesByWorkflow, usualStepTimes } from "./step-durations";
import { readRunLinks } from "./run-links";
import { settledSaid, settleFlow } from "./flow-timing";
import { epochMs } from "./time";
import { readProofsByRunOf, readProofsOf } from "./verify";
import type { Proof } from "./verify-model";
import { changeDisplayName } from "./plan";

const executionOfState = (state: RunState) => {
  switch (state) {
    case "running":
      return "running";
    case "waiting":
      return "suspended";
    case "succeeded":
    case "ended":
      return "completed";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
  }
};

export interface LaneContext {
  readonly children: ReadonlyArray<ChildFact>;
  readonly toCome: ReadonlyArray<{ readonly repo: string; readonly wave: number }>;
  readonly wait: LaneWait | null;
  readonly offer: { readonly id: string; readonly title: string; readonly run?: string } | null;
  readonly readiness: string | null;
}

const ALONE: LaneContext = { children: [], toCome: [], wait: null, offer: null, readiness: null };

const machineOf = (env: PluginEnv) => env.machine ?? machineName();

const requestedLink: (notice: {
  readonly run: string;
  readonly workflow: string;
  readonly machine: { readonly name: string; readonly installation: string };
  readonly state: FlowRun["state"];
  readonly said: string | null;
  readonly at: string | null;
  readonly canResume?: boolean;
}) => FlowRun = (notice) => ({
  id: `run:${notice.machine.installation}:${notice.run}`,
  title: `${Option.getOrUndefined(Option.map(Option.fromNullishOr(notice.workflow[0]), (present) => Str.toUpperCase(present))) ?? ""}${pipe_(notice.workflow, Str.slice(1))} on ${notice.machine.name}`,
  kind: "link",
  description: "",
  role: null,
  declared: false,
  state: notice.state,
  said: notice.said,
  wait: null,
  produces: null,
  offPath: false,
  place: null,
  started: null,
  ended: null,
  attempts: [],
  ranOn: null,
  questions: [],
  link: {
    run: notice.run,
    machine: notice.machine.name,
    state: notice.state,
    said: notice.said,
    asOf: notice.at,
    canResume: notice.canResume,
  },
});

export const laneFor = Effect.fn("Flow.lane")(function* (
  env: PluginEnv,
  run: RunFacts,
  context: LaneContext = ALONE,
  usual?: ReadonlyMap<string, number>,
  proofs?: ReadonlyArray<Proof>,
) {
  const fs = yield* FileSystem.FileSystem;
  const launches = yield* Effect.forEach(yield* readLaunches(run.id), (launch) =>
    fs.exists(launch.output).pipe(
      Effect.orElseSucceed(() => false),
      Effect.map((done) => ({ launch, done })),
    ),
  );
  const stop =
    run.state === "stopped"
      ? Option.getOrUndefined(
          yield* lastAudit(run.dir, ["stop"]).pipe(Effect.orElseSucceed(() => Option.none())),
        )
      : undefined;
  return laneOf({
    run: {
      id: run.id,
      workflow: run.workflow,
      title: runTitle(run),
      state: run.state,
      requestedBy: run.requestedBy ?? null,
      execution: run.engine?.execution ?? executionOfState(run.state),
      note: run.note,
    },
    machine: machineOf(env),
    lines: yield* readStepLines(run.dir),
    steering: yield* readStepSteering(run.dir),
    usual: usual ?? (yield* usualStepTimes(run.workflow)),
    launches,
    questions: run.engine?.questions ?? [],
    verifications: proofs ?? (yield* readProofsOf([run.evidence])),
    ...context,
    wakes: run.engine?.wakes ?? null,
    stoppedBy: run.state === "stopped" && stop !== undefined ? whoActed(stop.actor) : null,
    now: yield* Clock.currentTimeMillis,
  });
});

const startedIn = Effect.fn("Flow.startedIn")(function* (parent: RunFacts, child: string) {
  const lines = yield* readStepLines(parent.dir);
  const started = Option.getOrUndefined(
    Arr.findLast(lines, (line) => line.kind === "child" && line.run === child),
  );
  if (started?.kind !== "child") {
    return null;
  }
  const key = started.key;
  for (const line of lines) {
    if (line.kind === "enter" && line.key === key) {
      return line.step.id;
    }
  }
  return null;
});

export interface TaskFacts {
  readonly rows: ReadonlyArray<RunFacts>;
  readonly all: ReadonlyArray<RunFacts>;
  readonly repoRunsOf: ReadonlyMap<string, ReadonlyArray<RunFacts>>;
  readonly waves: ReadonlyArray<{
    readonly parent: string;
    readonly repo: string;
    readonly wave: number;
    readonly run: string | null;
  }>;
  readonly leader: RunFacts;
  readonly settled: boolean;
  readonly leaderOnly?: boolean;
  readonly waitOf: (run: RunFacts) => LaneWait | null;
  readonly offer: { readonly id: string; readonly title: string; readonly run?: string } | null;
  readonly mr: string | null;
  readonly merging: string;
  readonly mrState: MrState | null;
  readonly mrStates: ReadonlyMap<string, MrState>;
  readonly ci: Parameters<typeof releaseRow>[0]["ci"];
  readonly releases?:
    | ReadonlyArray<{
        readonly id: string;
        readonly short: string;
        readonly mrState: MrState | null;
        readonly ci: Parameters<typeof releaseRow>[0]["ci"];
        readonly url: string | null;
      }>
    | undefined;
  readonly readiness: string | null;
  readonly mrOf: (run: RunFacts) => string | null;
  readonly mrIdOf: (run: RunFacts) => Effect.Effect<string | null>;
  readonly mrAtOf?: (run: RunFacts) => Effect.Effect<string | null>;
}

export const flowInputsFor = Effect.fn("Flow.inputs")(function* (
  env: PluginEnv,
  all: ReadonlyArray<RunFacts>,
  knownInstallation?: string | null,
) {
  const fs = yield* FileSystem.FileSystem;
  const installation =
    knownInstallation !== undefined
      ? (knownInstallation ?? "")
      : Str.trim(
          yield* fs
            .readFileString(`${env.stateDir}/installation`)
            .pipe(Effect.orElseSucceed(() => "")),
        );
  const children = new Map<string, Array<RunFacts>>();
  const requested = new Map<string, Array<RunFacts>>();
  for (const run of all) {
    if (run.parent !== null) {
      const rows = children.get(run.parent) ?? [];
      rows.push(run);
      children.set(run.parent, rows);
    }
    if (run.requestedBy?.machine.installation === installation) {
      const rows = requested.get(run.requestedBy.run) ?? [];
      rows.push(run);
      requested.set(run.requestedBy.run, rows);
    }
  }
  return { installation, children, requested, usual: yield* stepTimesByWorkflow };
});

export const taskFlowFor = Effect.fn("Flow.task")(function* (
  env: PluginEnv,
  task: TaskFacts,
  given?: Effect.Success<ReturnType<typeof flowInputsFor>>,
) {
  const inputs = given ?? (yield* flowInputsFor(env, task.all));
  const { installation } = inputs;
  const rows = [...task.rows];
  const offerOwner = Option.getOrUndefined(
    Arr.findFirst(task.all, (run) => run.id === task.offer?.run),
  );
  if (offerOwner !== undefined && !Arr.some(rows, (run) => run.id === offerOwner.id)) {
    rows.push(offerOwner);
  }
  rows.sort((one, other) => pipe_(one.created, Str.localeCompare(other.created)));
  const byId = new Map(Arr.map(rows, (run) => [run.id, run]));
  const inTask = new Set(Arr.map(rows, (run) => run.id));
  const machine = machineOf(env);
  const selected = task.leaderOnly === true ? [task.leader] : rows;
  const proofRuns: Array<RunFacts> = [];
  const collected = new Set<string>();
  const collect = (run: RunFacts) => {
    if (collected.has(run.id)) {
      return;
    }
    collected.add(run.id);
    proofRuns.push(run);
  };
  for (const run of selected) {
    collect(run);
    const repos = task.repoRunsOf.get(run.id) ?? [];
    for (const child of inputs.children.get(run.id) ?? []) {
      if (!inTask.has(child.id) && !repos.includes(child)) {
        collect(child);
      }
    }
    for (const repo of repos) {
      collect(repo);
    }
    for (const child of inputs.requested.get(run.id) ?? []) {
      if (!inTask.has(child.id)) {
        collect(child);
      }
    }
  }
  const proofsByRun = yield* readProofsByRunOf(Arr.map(proofRuns, (run) => run.evidence));
  const proofsOf = (run: RunFacts) => proofsByRun.get(run.id) ?? [];
  const lane = (run: RunFacts, context: LaneContext = ALONE) =>
    laneFor(env, run, context, inputs.usual.get(run.workflow) ?? new Map(), proofsOf(run));

  const firstNonEmptyLine = (text: string | null | undefined) => {
    if (text == null) {
      return undefined;
    }
    const line = Str.trim(Str.split(text, "\n")[0] ?? "");
    return line === "" ? undefined : line;
  };

  const linkMrNumber = (mr: string) => {
    const label = mrLabel(mr);
    const bang = Option.getOrElse(pipe_(label, Str.lastIndexOf("!")), () => -1);
    const hash = Option.getOrElse(pipe_(label, Str.lastIndexOf("#")), () => -1);
    const at = Math.max(bang, hash);
    return at < 0 ? label : pipe_(label, Str.slice(at));
  };

  const linkMrState = (state: MrState | null) => {
    switch (state) {
      case "merged":
      case "on-stage":
      case "in-prod":
        return "merged" as const;
      case "closed":
        return "closed" as const;
      case "open":
      case null:
        return "open" as const;
    }
  };

  const stepWaitOf = (node: FlowNode) => {
    const returned: FlowLinkWait | undefined =
      node.wait === "hold"
        ? "hold"
        : node.wait === "proposal"
          ? "approval"
          : Arr.some(node.questions, (one) => one.open === true) ||
              (node.state === "needs-you" && node.wait === null)
            ? "decision"
            : undefined;
    return returned;
  };

  const linkWaitOf = (child: RunFacts, childWait: LaneWait | null, linked: FlowLane) => {
    if (childWait?.wait === "hold" || child.held) {
      return "hold" as const;
    }
    if (childWait?.wait === "proposal") {
      return "approval" as const;
    }
    if (
      child.asking.length > 0 ||
      Arr.some(linked.nodes, (node) => Arr.some(node.questions, (one) => one.open === true))
    ) {
      return "decision" as const;
    }
    for (const node of linked.nodes) {
      const wait = stepWaitOf(node);
      if (wait !== undefined) {
        return wait;
      }
    }
    return undefined;
  };

  const linkAttentionOf = (child: RunFacts, childWait: LaneWait | null, linked: FlowLane) => {
    const openQuestion =
      firstNonEmptyLine(child.asking[0]?.prompt) ??
      firstNonEmptyLine(
        Option.getOrUndefined(
          Arr.findFirst(
            Arr.flatMap(linked.nodes, (node) => node.questions),
            (one) => one.open === true,
          ),
        )?.text,
      );
    if (openQuestion !== undefined) {
      return openQuestion;
    }
    if (childWait?.needsYou === true) {
      return firstNonEmptyLine(childWait.said);
    }
    if (child.state === "failed") {
      const failed = Option.getOrUndefined(
        Arr.findLast(linked.nodes, (node) => node.state === "failed"),
      );
      return firstNonEmptyLine(failed?.why ?? child.note) ?? "Failed";
    }
    return undefined;
  };

  const linkStepsOf = (linked: FlowLane) =>
    Arr.map(linked.nodes, (node) => {
      const started = node.started === null ? undefined : epochMs(node.started);
      const ended = node.ended === null ? undefined : epochMs(node.ended);
      const wait = stepWaitOf(node);
      const step: Types.Mutable<FlowLinkStep> = {
        id: node.id,
        label: node.title,
        state: node.state,
      };
      if (started !== undefined && Number.isFinite(started)) {
        step.started = started;
      }
      if (ended !== undefined && Number.isFinite(ended)) {
        step.ended = ended;
      }
      if (wait !== undefined) {
        step.wait = wait;
      }
      return step;
    });

  const linkOf = Effect.fn("Flow.link")(function* (child: RunFacts, displayName: string) {
    const childWait = task.waitOf(child);
    const linked = yield* lane(child, { ...ALONE, wait: childWait });
    const at = currentOf(linked);
    const activeNode =
      at === null
        ? undefined
        : Option.getOrUndefined(Arr.findFirst(linked.nodes, (node) => node.id === at.node));
    const now = yield* Clock.currentTimeMillis;
    const mr = task.mrOf(child);
    const mrId = yield* task.mrIdOf(child);
    const mrState = mrId === null ? null : (task.mrStates.get(mrId) ?? null);
    const mrRead = task.mrAtOf === undefined ? null : yield* task.mrAtOf(child);
    const proofs = proofsOf(child);
    const mrRef = mr === null ? null : mrRefOf(mr);
    const mrUrl = mrRef === null ? undefined : (mrUrlOf(mrRef) ?? undefined);
    const model =
      activeNode?.ranOn ??
      Option.getOrUndefined(Arr.findLast(linked.nodes, (node) => node.ranOn !== null))?.ranOn ??
      undefined;
    const agent =
      activeNode?.agent ??
      Option.getOrUndefined(Arr.findLast(linked.nodes, (node) => node.agent != null))?.agent ??
      undefined;
    const branch = child.branch ?? child.worktree?.branch ?? undefined;
    const started = epochMs(child.created);
    const ended = child.finished === null ? undefined : epochMs(child.finished);
    const wait = linkWaitOf(child, childWait, linked);
    const attention = linkAttentionOf(child, childWait, linked);
    const activeClock = activeNode?.said == null ? undefined : settledSaid(activeNode.said, now);
    const activeSaid = activeClock?.said ?? null;
    const heartbeat =
      child.state === "running" || child.state === "waiting"
        ? activeNode !== undefined
          ? activeSaid !== null
            ? `${activeNode.title} · ${activeSaid}`
            : `${activeNode.title} running`
          : firstNonEmptyLine(child.summary ?? child.note)
        : child.state === "failed"
          ? (attention ?? "Failed")
          : child.state === "stopped"
            ? "Stopped"
            : (firstNonEmptyLine(child.summary) ??
              (mr !== null ? `${linkMrNumber(mr)} ${linkMrState(mrState)}` : "Done"));
    const steps = linkStepsOf(linked);
    const failedNode = Option.getOrUndefined(
      Arr.findLast(linked.nodes, (node) => node.state === "failed"),
    );
    const openAsked =
      Option.getOrUndefined(
        Arr.findFirst(child.engine?.questions ?? [], (one) => one.open && one.asked !== null),
      )?.asked ??
      Option.getOrUndefined(
        Arr.findFirst(
          Arr.flatMap(linked.nodes, (node) => node.questions),
          (one) => one.open === true && one.asked !== null,
        ),
      )?.asked ??
      null;
    const timeOf = (iso: string | null | undefined) => {
      if (iso == null) {
        return undefined;
      }
      const at = epochMs(iso);
      return Number.isFinite(at) ? at : undefined;
    };
    const failedAt = timeOf(failedNode?.ended);
    const finishedAt = timeOf(child.finished);
    const heartbeatAt =
      child.state === "running" || child.state === "waiting"
        ? activeClock?.clock?.from
        : child.state === "failed"
          ? (failedAt ?? finishedAt)
          : finishedAt;
    const attentionAt = timeOf(openAsked) ?? failedAt;
    const checks: Array<Types.Mutable<FlowLinkCheck>> = Arr.map(proofs, (proof, index) => {
      const at = epochMs(proof.at);
      const check: Types.Mutable<FlowLinkCheck> = {
        id: `${proof.step ?? "check"}:${proof.name}:${index}`,
        name: proof.name,
        state: proof.result === "pass" ? "done" : proof.result === "fail" ? "failed" : "needs-you",
      };
      if (Number.isFinite(at)) {
        check.at = at;
      }
      return check;
    });
    const link: Types.Mutable<FlowLink> = {
      run: child.id,
      machine,
      canResume:
        child.engine?.execution !== "failed" &&
        child.engine?.execution !== "completed" &&
        (child.state === "stopped" || child.parked !== null || child.undriven),
      state: linkState(child.state),
      said: linkSaid({
        state: child.state,
        created: child.created,
        finished: child.finished,
        note: child.note,
        mr,
        mrState,
        current: activeNode?.said ?? null,
      }),
    };
    if (displayName !== "") {
      link.name = displayName;
    }
    if (branch != null && branch !== "") {
      link.branch = branch;
    }
    if (linked.title !== "") {
      link.title = linked.title;
    }
    if (model != null && model !== "") {
      link.model = model;
    }
    if (agent != null && agent !== "") {
      link.agent = agent;
    }
    if (heartbeat !== undefined) {
      link.heartbeat = heartbeat;
    }
    if (heartbeatAt !== undefined) {
      link.heartbeatAt = heartbeatAt;
    }
    if (Number.isFinite(started)) {
      link.started = started;
    }
    if (ended !== undefined && Number.isFinite(ended)) {
      link.ended = ended;
    }
    if (wait !== undefined) {
      link.wait = wait;
    }
    if (attention !== undefined) {
      link.attention = attention;
    }
    if (attentionAt !== undefined) {
      link.attentionAt = attentionAt;
    }
    if (mr !== null) {
      const linkMr: Types.Mutable<FlowLinkMr> = {
        id: linkMrNumber(mr),
        state: linkMrState(mrState),
      };
      if (mrUrl !== undefined) {
        linkMr.url = mrUrl;
      }
      const mrAt = mrRead === null ? Number.NaN : epochMs(mrRead);
      if (Number.isFinite(mrAt)) {
        linkMr.at = mrAt;
      }
      link.mr = linkMr;
    }
    if (checks.length > 0) {
      link.checks = checks;
    }
    if (steps.length > 0) {
      link.steps = steps;
    }
    return link;
  });

  const lanes: Array<FlowLane> = [];
  for (const run of selected) {
    const repos = task.repoRunsOf.get(run.id) ?? [];
    const own = Arr.filter(
      inputs.children.get(run.id) ?? [],
      (one) => !inTask.has(one.id) && !repos.includes(one),
    );
    const children: Array<ChildFact> = [];
    for (const child of own) {
      const displayName = pipe_(child.id, Str.startsWith(`${run.id}.`))
        ? pipe_(child.id, Str.slice(run.id.length + 1))
        : child.id;
      children.push({
        id: child.id,
        title: displayName,
        created: child.created,
        link: yield* linkOf(child, displayName),
        wave: null,
      });
    }
    const waves = Arr.filter(task.waves, (one) => one.parent === run.id);
    const planned = (repo: RunFacts) => {
      const at = Option.getOrElse(
        Arr.findFirstIndex(waves, (one) => one.run === repo.id),
        () => -1,
      );
      return at === -1 ? waves.length : at;
    };
    for (const repo of [...repos].sort((one, other) => planned(one) - planned(other))) {
      const displayName =
        repo.repo === null ? repo.id : changeDisplayName({ path: repo.repo, change: repo.change });
      children.push({
        id: repo.id,
        title: displayName,
        created: repo.created,
        link: yield* linkOf(repo, displayName),
        wave: Option.getOrUndefined(Arr.findFirst(waves, (one) => one.run === repo.id))?.wave ?? 1,
      });
    }
    const ownLane = yield* lane(run, {
      children,
      toCome: Arr.filter(waves, (one) => one.run === null),
      wait: task.waitOf(run),
      offer: run.id === (task.offer?.run ?? task.leader.id) ? task.offer : null,
      readiness: run.id === task.merging ? task.readiness : null,
    });
    const links = Arr.map(yield* readRunLinks(run.dir), (one) => ({
      step: one.step,
      node: requestedLink(one),
    }));
    const requested = Arr.filter(inputs.requested.get(run.id) ?? [], (one) => !inTask.has(one.id));
    if (requested.length > 0) {
      const launches = yield* readLaunches(run.id);
      for (const child of requested) {
        const launch = Option.getOrUndefined(
          Arr.findLast(
            launches,
            (one) =>
              one.agent === child.requestedBy?.agent &&
              (one.at === undefined || one.at <= epochMs(child.created)),
          ),
        );
        const link = yield* linkOf(child, child.id);
        links.push({
          step: launch?.step?.step ?? null,
          node: requestedLink({
            run: child.id,
            workflow: child.workflow,
            machine: { installation, name: machine },
            state: link.state,
            said: link.said,
            at: null,
            canResume: link.canResume,
          }),
        });
      }
    }
    const nodes: Array<FlowNode> = Arr.map(ownLane.nodes, (node) => {
      const own = Arr.filter(links, (one) => one.step === node.id);
      const mr = mrRefOf(task.mrOf(run) ?? task.mr);
      return {
        ...node,
        links: own.length === 0 ? node.links : Arr.map(own, (one) => one.node),
        url:
          node.produces === "merge-request" && mr !== null ? (mrUrlOf(mr) ?? undefined) : node.url,
      };
    });
    for (const link of Arr.filter(
      links,
      (one) => !Arr.some(nodes, (node) => node.id === one.step),
    )) {
      nodes.push({ ...link.node, offPath: true, runs: [] });
    }
    const linked = { ...ownLane, nodes };
    const parent = run.parent === null ? undefined : byId.get(run.parent);
    lanes.push(
      parent === undefined
        ? linked
        : { ...linked, startedBy: { run: parent.id, step: yield* startedIn(parent, run.id) } },
    );
  }
  const leading = Option.getOrUndefined(
    Arr.findFirst(lanes, (lane) => lane.run === task.leader.id),
  );
  const flow: Flow = {
    lanes,
    current: task.settled || leading === undefined ? null : currentOf(leading),
    release:
      task.mr === null
        ? null
        : releaseRow({
            mrState: task.mrState,
            ci: task.ci,
            mrUrl: mrRefOf(task.mr) === null ? null : mrUrlOf(mrRefOf(task.mr)!),
          }),
  } satisfies Flow;
  const now = yield* Clock.currentTimeMillis;
  if (task.releases === undefined) {
    return settleFlow(flow, now);
  }
  const releases = Arr.map(task.releases, (one) => ({
    mr: one.id,
    short: one.short,
    nodes: releaseRow({ mrState: one.mrState, ci: one.ci, mrUrl: one.url }),
  }));
  return settleFlow({ ...flow, release: releases[0]?.nodes ?? flow.release, releases }, now);
});
