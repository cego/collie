import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { connect, frontDoor, socketOf } from "../src/host";
import { handoverText } from "../src/commitments";
import type { Commitment } from "../src/commitments";
import { epochMs } from "../src/time";
import { proves } from "./support/world";
import { stopHost } from "./support/host";

const count = (text: string, part: string) => Str.split(text, part).length - 1;

test("a Project's commitments outlive its host: read by their source, a reply recorded once, a fulfilled one closed onto its Task", () =>
  proves(
    "collie-handover-",
    (world) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const first = yield* frontDoor(socketOf(world.state));
        const [made] = yield* first.act({
          actions: [{ kind: "project_create" as const, name: "Payments" }],
          request: "project-1",
        });
        const project = made?.project ?? "";
        const queue = (instruction: string, request: string) =>
          first
            .act({ actions: [{ kind: "create_task" as const, instruction, project }], request })
            .pipe(Effect.map((done) => done[0]?.task ?? ""));
        const refunds = yield* queue("Handle duplicate refunds", "task-1");
        const ci = yield* queue("Tune CI", "task-2");
        const open = (task: string, text: string, request: string, awaiting: string) =>
          first
            .act({
              actions: [
                {
                  kind: "commitment_open" as const,
                  project,
                  task,
                  text,
                  source: `vm-mk:run-${task}`,
                  awaiting,
                },
              ],
              request,
            })
            .pipe(Effect.map((done) => done[0]));
        const retention = yield* open(
          refunds,
          "Tell the operator when the retention review lands",
          "open-1",
          "the retention reviewer's verdict",
        );
        expect(retention?.state).toBe("applied");
        const flaky = yield* open(
          ci,
          "Rerun the flaky CI job once the runner is back",
          "open-2",
          "",
        );
        expect(Arr.map([retention, flaky], (one) => one?.note)).toEqual(["c-1", "c-2"]);

        yield* stopHost(world.state);
        yield* connect(world.state);
        const door = yield* frontDoor(socketOf(world.state));
        const handover = (input: Record<string, string | boolean>) =>
          door.read({ tool: "collie_handover", input: { project, ...input } });

        const relevant = yield* handover({
          about: `How are the duplicate refunds (${refunds}) going?`,
        });
        expect(relevant).toContain("the retention reviewer's verdict");
        expect(relevant).toMatch(/retention review[\s\S]*flaky CI/);
        expect(yield* handover({ source: `vm-mk:run-${ci}` })).not.toContain("retention");

        const check = (request: string) =>
          door.act({
            actions: [
              {
                kind: "commitment_check" as const,
                project,
                commitment: "c-1",
                reply: "The reviewer asked for one more fixture.",
                awaiting: "the reviewer's second pass",
              },
            ],
            request,
          });
        yield* check("check-1");
        yield* check("check-1");
        const checked = yield* handover({});
        expect(count(checked, "one more fixture")).toBe(1);
        expect(checked).toContain("the reviewer's second pass");

        const close = (request: string) =>
          door
            .act({
              actions: [
                {
                  kind: "commitment_close" as const,
                  project,
                  commitment: "c-1",
                  outcome: "fulfilled" as const,
                  text: "Review approved; the operator was told.",
                },
              ],
              request,
            })
            .pipe(Effect.map((done) => done[0]));
        expect((yield* close("close-1"))?.state).toBe("applied");
        expect((yield* close("close-1"))?.state).toBe("applied");
        const again = yield* close("close-2");
        expect(again?.state).toBe("failed");
        expect(again?.note).toContain("already fulfilled");

        const after = yield* handover({});
        expect(after).not.toContain("retention review");
        expect(after).toContain("flaky CI");
        expect(yield* handover({ closed: true })).toContain("fulfilled");

        const posts = (yield* door.taskContext({ task: refunds }))?.activity.posts ?? [];
        const traced = Arr.filter(posts, (one) => one.kind === "commitment");
        expect(Arr.map(traced, (one) => one.text)).toEqual([
          "Commitment fulfilled: Tell the operator when the retention review lands — Review approved; the operator was told.",
        ]);
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["plain.workflow.ts"],
  ));

const commitment = (fields: Partial<Commitment> & Pick<Commitment, "seq" | "text">) => {
  const made: Commitment = {
    project: "payments",
    id: `c-${fields.seq}`,
    task: null,
    source: null,
    awaiting: null,
    opened: { at: "2026-11-01T09:00:00.000Z", by: "mk" },
    checked_at: "2026-11-01T09:00:00.000Z",
    replies: [],
    closed: null,
    ...fields,
  };
  return made;
};

test("a commitment unchecked for days is stale and still open, and a turn's share is bounded with the most relevant first", () => {
  const now = epochMs("2026-12-03T12:00:00.000Z");
  const old = commitment({ seq: 1, text: "Publish the ledger audit", task: "t-ledger" });
  const fresh = commitment({
    seq: 2,
    text: "Answer the refund reviewer",
    checked_at: "2026-12-03T11:50:00.000Z",
  });
  const many = Arr.map(Arr.range(3, 30), (seq) =>
    commitment({ seq, text: `Routine follow-up ${seq}`, checked_at: "2026-12-03T11:59:00.000Z" }),
  );
  const text = handoverText([old, fresh, ...many], {
    now,
    about: "what about t-ledger?",
    limit: 5,
  });
  expect(text).toContain("c-1");
  expect(text).toMatch(/c-1[\s\S]*c-2/);
  expect(text).toMatch(/c-1[^\n]*stale/);
  expect(text).not.toMatch(/c-2[^\n]*stale/);
  expect(count(text, "\n- c-")).toBe(5);
  expect(text).toContain("25 more");
});

test("checking a commitment or recording one Task post does not hide other unrecorded follow-up posts", () => {
  const now = epochMs("2026-12-03T12:10:00.000Z");
  const open = commitment({
    seq: 1,
    text: "Track refund follow-ups",
    task: "t-refunds",
    opened: { at: "2026-12-03T12:00:00.000Z", by: "mk" },
    checked_at: "2026-12-03T12:05:00.000Z",
    replies: [
      {
        at: "2026-12-03T12:05:00.000Z",
        by: "manager",
        text: "Recorded first post",
        post: "post-1",
      },
    ],
  });
  const posts = [
    {
      id: "post-0",
      seq: 1,
      task: "t-refunds",
      kind: "comment" as const,
      at: "2026-12-03T11:55:00.000Z",
      actor: { kind: "agent" as const, by: "worker" },
      source: null,
      about: [],
      question: false,
      text: "Before commitment opened",
    },
    {
      id: "post-1",
      seq: 2,
      task: "t-refunds",
      kind: "comment" as const,
      at: "2026-12-03T12:01:00.000Z",
      actor: { kind: "agent" as const, by: "worker" },
      source: null,
      about: [],
      question: false,
      text: "First follow-up",
    },
    {
      id: "post-2",
      seq: 3,
      task: "t-refunds",
      kind: "comment" as const,
      at: "2026-12-03T12:02:00.000Z",
      actor: { kind: "agent" as const, by: "worker" },
      source: null,
      about: [],
      question: false,
      text: "Second follow-up still unrecorded",
    },
  ];
  const text = handoverText([open], { now, posts });
  expect(text).not.toContain("Before commitment opened");
  expect(text).not.toContain("new on its Task: post-1");
  expect(text).toContain("new on its Task: post-2");
  expect(text).toContain("Second follow-up still unrecorded");
});
