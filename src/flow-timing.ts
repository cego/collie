import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import type { Flow, FlowClock, FlowLink, FlowNode, FlowRun } from "./board-model";
import { epochMs, minutes } from "./time";

export const stepElapsed = (
  node: FlowRun & { readonly runs?: ReadonlyArray<FlowRun> },
  now: number,
) => {
  const active =
    Option.getOrUndefined(
      Option.map(Option.fromNullishOr(node.runs), (present) =>
        Option.getOrUndefined(Arr.findLast(present, (one) => one.state === "running")),
      ),
    ) ?? node;
  return active.started === null ? 0 : Math.max(0, now - epochMs(active.started));
};

export const turnsLong = (flow: Flow) =>
  Arr.flatMap(
    [...Arr.flatMap(flow.lanes, (lane) => lane.nodes), ...(flow.release ?? [])],
    (node: FlowNode) => {
      if (node.state !== "running" || node.usual == null || node.long === true) {
        return [];
      }
      const active =
        Option.getOrUndefined(Arr.findLast(node.runs, (one) => one.state === "running")) ?? node;
      return active.started === null ? [] : [epochMs(active.started) + node.usual * 2 + 1];
    },
  );

export const flowNotice = (flow: Flow, now: number) => {
  const lane = Arr.findFirst(flow.lanes, (one) => one.run === flow.current?.run);
  const node = Option.getOrUndefined(
    Option.flatMap(lane, (present) =>
      Arr.findFirst(present.nodes, (one) => one.id === flow.current?.node),
    ),
  );
  return node?.long === true && node.usual != null
    ? `${node.title} is taking longer than usual: ${minutes(stepElapsed(node, now))}, usually ${pipe(minutes(node.usual), Str.replace(/ min$/, ""))}.`
    : null;
};

const MARK = "";
const MARKED = new RegExp(`${MARK}(-?[\\d.]+)${MARK}`);

export const since = (at: number) => `${MARK}${at}${MARK}`;

export const saidAt = (clock: FlowClock, now: number) =>
  `${clock.before}${minutes(now - clock.from)}${clock.after}`;

export interface Said {
  readonly said: string | null;
  readonly clock?: FlowClock;
}

export const settledSaid = (said: string | null, now: number) => {
  const found = said === null ? null : MARKED.exec(said);
  if (said === null || found === null) {
    return { said };
  }
  const clock = {
    from: Number(found[1]),
    before: Str.slice(0, found.index)(said),
    after: Str.slice(found.index + found[0].length)(said),
  };
  return { said: saidAt(clock, now), clock };
};

const isRun = (one: Said): one is Said & FlowRun => "state" in one;

const eachSaid = (flow: Flow, run: <A extends Said>(one: A) => A) => {
  const link = (one: FlowLink | undefined) => (one === undefined ? undefined : run(one));
  const ofRun = <A extends FlowRun>(one: A) => ({ ...run(one), link: link(one.link) });
  const ofNode = (node: FlowNode) => ({
    ...ofRun(node),
    runs: Arr.map(node.runs, ofRun),
    links: node.links === undefined ? undefined : Arr.map(node.links, ofRun),
  });
  const each = {
    ...flow,
    lanes: Arr.map(flow.lanes, (lane) => ({ ...lane, nodes: Arr.map(lane.nodes, ofNode) })),
    release: flow.release === null ? null : Arr.map(flow.release, ofNode),
  };
  if (flow.releases === undefined) {
    return each;
  }
  const releases = Arr.map(flow.releases, (row) => ({ ...row, nodes: Arr.map(row.nodes, ofNode) }));
  return { ...each, releases };
};

export const settleFlow = (flow: Flow, now: number) => {
  const settled = eachSaid(flow, (one) => ({ ...one, ...settledSaid(one.said, now) }));
  return { ...settled, notice: flowNotice(settled, now) };
};

export const timeless = (flow: Flow) => ({
  ...eachSaid(flow, (one) => (one.clock === undefined ? one : { ...one, said: null })),
  notice: null,
});

export const timedFlow = (flow: Flow, now: number) => {
  const timed = eachSaid(flow, (one) => {
    const said = one.clock === undefined ? one.said : saidAt(one.clock, now);
    if (!isRun(one) || one.state !== "running" || one.usual == null) {
      return { ...one, said };
    }
    const long = stepElapsed(one, now) > one.usual * 2;
    return { ...one, long, said: long && one.wait !== "hold" ? "Longer than usual" : said };
  });
  return { ...timed, notice: flowNotice(timed, now) };
};
