import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, Result, Schema } from "effect";
import {
  AskResult,
  EscalateResult,
  NotifyResult,
  ReplyResult,
  ThreadsResult,
} from "../src/collaboration-model";
import { waitingOnThreadOf } from "../src/collaboration";
import { connect, frontDoor, socketOf } from "../src/host";
import { sendsTo } from "./manager.test-utils";
import { runEffect } from "./support/effect";
import { stopHost, until } from "./support/host";
import { twoMachines } from "./support/peers";
import type { Side } from "./support/peers";
import { hostRecords, registeredAt } from "./support/records";

const Started = Schema.Struct({ runId: Schema.String });
const decodeStarted = Schema.decodeUnknownEffect(Started);
const decodeAsk = Schema.decodeUnknownEffect(AskResult);
const decodeReply = Schema.decodeUnknownEffect(ReplyResult);
const decodeEscalate = Schema.decodeUnknownEffect(EscalateResult);
const decodeNotify = Schema.decodeUnknownEffect(NotifyResult);
const decodeThreads = Schema.decodeUnknownEffect(ThreadsResult);

const asAgent = (side: Side, run: string, agent: string) =>
  frontDoor(socketOf(side.world.state)).pipe(
    Effect.tap((door) => door.declare({ frontDoor: "agent", from: { run, agent } })),
  );

const startLiveAgent = Effect.fn("CollabPeersTest.startLiveAgent")(function* (
  side: Side,
  label: string,
) {
  const started = yield* side.cli(["run", "start", "attended", "--input", `work=${label}`]);
  expect(started.envelope).toMatchObject({ ok: true });
  const { runId } = yield* decodeStarted(started.envelope.data).pipe(Effect.orDie);
  const entry = yield* until(
    () =>
      Effect.map(registeredAt(side.world.state), (entries) =>
        Option.getOrUndefined(Arr.findFirst(entries, (one) => one.runId === runId)),
      ),
    (one) => one !== undefined,
  );
  side.core.reportedOnly([entry!.agent]);
  yield* side.core.report(entry!.agent, "idle");
  const view = yield* Effect.scoped(
    connect(side.world.state).pipe(Effect.flatMap((c) => c.run({ runId }))),
  );
  expect(view).not.toBeNull();
  expect(view!.task).not.toBeNull();
  return { runId, agent: entry!.agent, task: view!.task! };
});

const pairSides = Effect.fn("CollabPeersTest.pairSides")(function* (first: Side, second: Side) {
  yield* first.lists([second]);
  const paired = yield* first.cli(["--machine", second.name, "machine", "list"]);
  expect(paired.envelope).toMatchObject({ ok: true });
  yield* until(
    () =>
      Effect.scoped(connect(first.world.state).pipe(Effect.flatMap((c) => c.peers()))).pipe(
        Effect.orElseSucceed(() => []),
      ),
    (list) => Arr.some(list, (one) => one.name === second.name && one.state === "live"),
  );
  yield* until(
    () =>
      Effect.scoped(connect(second.world.state).pipe(Effect.flatMap((c) => c.peers()))).pipe(
        Effect.orElseSucceed(() => []),
      ),
    (list) => Arr.some(list, (one) => one.state === "live"),
  );
});

test("cross-machine ask, reply, escalate, notify, human settlement wake, and incremental seq > lastSeq reads route to canonical owner host", () =>
  runEffect(
    twoMachines(
      "collie-collab-peer-",
      (first, second) =>
        Effect.gen(function* () {
          yield* pairSides(first, second);
          const owner = yield* startLiveAgent(second, "owner-work");
          const remote = yield* startLiveAgent(first, "remote-work");
          const remoteEnv = { COLLIE_RUN: remote.runId, COLLIE_AGENT: remote.agent };
          const ownerEnv = { COLLIE_RUN: owner.runId, COLLIE_AGENT: owner.agent };

          const askRes = yield* first.cli(
            [
              "ask",
              `run:${owner.runId}`,
              "Is the schema ready on owner?",
              "--task",
              owner.task,
              "--wait-seconds",
              "0",
              "--request-id",
              "req-peer-ask-1",
            ],
            remoteEnv,
          );
          expect(askRes.envelope).toMatchObject({ ok: true });
          const asked = yield* decodeAsk(askRes.envelope.data).pipe(Effect.orDie);
          expect(asked.status).toBe("waiting");

          const waitOnFirst = yield* hostRecords(
            first.world.state,
            waitingOnThreadOf(remote.runId, remote.agent),
          );
          expect(waitOnFirst?.thread).toBe(asked.thread);

          const onOwner = yield* second.cli(["threads", "--thread", asked.thread]);
          expect(onOwner.envelope).toMatchObject({ ok: true });
          const ownerThreads = yield* decodeThreads(onOwner.envelope.data).pipe(Effect.orDie);
          expect(ownerThreads.threads).toHaveLength(1);
          expect(ownerThreads.threads[0]?.thread.requester.origin).toBe("agent");
          expect(ownerThreads.threads[0]?.thread.requester.run).toBe(remote.runId);
          expect(ownerThreads.threads[0]?.thread.requester.agent).toBe(remote.agent);
          expect(ownerThreads.threads[0]?.thread.requester.machine).toBeTruthy();

          const ownerSent = yield* until(
            () => sendsTo(second.core, owner.agent),
            (sent) => Arr.some(sent, (msg) => Str.includes("Is the schema ready on owner?")(msg)),
          );
          expect(
            Arr.some(
              ownerSent,
              (msg) =>
                Str.includes("Is the schema ready on owner?")(msg) &&
                Str.includes(`From ${remote.agent} of ${remote.runId} on `)(msg),
            ),
          ).toBe(true);

          const replyRes = yield* second.cli(
            ["reply", asked.thread, "Yes, schema is live.", "--request-id", "req-peer-reply-1"],
            ownerEnv,
          );
          expect(replyRes.envelope).toMatchObject({ ok: true });
          const replied = yield* decodeReply(replyRes.envelope.data).pipe(Effect.orDie);
          expect(replied.status).toBe("answered");
          expect(replied.woke).toBe(true);

          yield* until(
            () => hostRecords(first.world.state, waitingOnThreadOf(remote.runId, remote.agent)),
            (wait) => wait === null,
          );
          const remoteSent = yield* until(
            () => sendsTo(first.core, remote.agent),
            (sent) => Arr.some(sent, (msg) => Str.includes("Yes, schema is live.")(msg)),
          );
          expect(
            Arr.some(
              remoteSent,
              (msg) =>
                Str.includes("Yes, schema is live.")(msg) &&
                Str.includes(`From ${owner.agent} of ${owner.runId}`)(msg),
            ),
          ).toBe(true);

          const notifyRes = yield* first.cli(
            [
              "notify",
              `run:${owner.runId}`,
              "Remote progress update",
              "--task",
              owner.task,
              "--thread",
              asked.thread,
              "--request-id",
              "req-peer-notify-1",
            ],
            remoteEnv,
          );
          expect(notifyRes.envelope).toMatchObject({ ok: true });
          const notified = yield* decodeNotify(notifyRes.envelope.data).pipe(Effect.orDie);
          expect(notified.thread).toBe(asked.thread);

          const askHumanRes = yield* first.cli(
            [
              "ask",
              `run:${owner.runId}`,
              "Need escalation test",
              "--task",
              owner.task,
              "--wait-seconds",
              "0",
              "--request-id",
              "req-peer-ask-2",
            ],
            remoteEnv,
          );
          expect(askHumanRes.envelope).toMatchObject({ ok: true });
          const asked2 = yield* decodeAsk(askHumanRes.envelope.data).pipe(Effect.orDie);

          const escRes = yield* first.cli(
            [
              "escalate",
              asked2.thread,
              "human",
              "Needs human approval",
              "--request-id",
              "req-peer-esc-1",
            ],
            remoteEnv,
          );
          expect(escRes.envelope).toMatchObject({ ok: true });
          const escalated = yield* decodeEscalate(escRes.envelope.data).pipe(Effect.orDie);
          expect(escalated.owner).toBe("human");

          const humanReplyRes = yield* second.cli([
            "reply",
            asked2.thread,
            "Human approved cross-machine",
            "--request-id",
            "req-human-reply-1",
          ]);
          expect(humanReplyRes.envelope).toMatchObject({ ok: true });

          yield* until(
            () => hostRecords(first.world.state, waitingOnThreadOf(remote.runId, remote.agent)),
            (wait) => wait === null,
          );
          yield* until(
            () => sendsTo(first.core, remote.agent),
            (sent) => Arr.some(sent, (msg) => Str.includes("Human approved cross-machine")(msg)),
          );

          const list1 = yield* Effect.scoped(
            connect(first.world.state).pipe(
              Effect.flatMap((c) => c.threadList({ task: owner.task, lastSeq: 0 })),
            ),
          );
          expect(list1.threads.length).toBeGreaterThanOrEqual(2);
          const cursor = list1.lastSeq;

          const listEmpty = yield* Effect.scoped(
            connect(first.world.state).pipe(
              Effect.flatMap((c) => c.threadList({ task: owner.task, lastSeq: cursor })),
            ),
          );
          expect(listEmpty.threads).toHaveLength(0);

          yield* Effect.scoped(
            asAgent(second, owner.runId, owner.agent).pipe(
              Effect.flatMap((c) =>
                c.threadNotify({
                  to: `run:${owner.runId}`,
                  message: "Delta only message",
                  task: owner.task,
                  thread: asked.thread,
                  request: "req-delta-notify-1",
                }),
              ),
            ),
          );

          const remoteDelta = yield* first.cli([
            "threads",
            "--task",
            owner.task,
            "--last-seq",
            String(cursor),
          ]);
          expect(remoteDelta.envelope).toMatchObject({ ok: true });
          const deltaList = yield* decodeThreads(remoteDelta.envelope.data).pipe(Effect.orDie);
          expect(deltaList.threads).toHaveLength(1);
          expect(deltaList.threads[0]?.messages).toHaveLength(1);
          expect(deltaList.threads[0]?.messages[0]?.body).toBe("Delta only message");
          expect(deltaList.threads[0]?.messages[0]?.seq).toBeGreaterThan(cursor);

          const runList = yield* Effect.scoped(
            connect(first.world.state).pipe(
              Effect.flatMap((c) => c.threadList({ run: owner.runId, lastSeq: 0 })),
            ),
          );
          expect(runList.threads).toHaveLength(1);
          expect(runList.threads[0]?.thread.id).toBe(asked.thread);

          const runDeltaList = yield* Effect.scoped(
            connect(first.world.state).pipe(
              Effect.flatMap((c) => c.threadList({ run: owner.runId, lastSeq: cursor })),
            ),
          );
          expect(runDeltaList.threads).toHaveLength(1);
          expect(runDeltaList.threads[0]?.messages[0]?.body).toBe("Delta only message");

          const inferredAsked = yield* Effect.scoped(
            asAgent(second, owner.runId, owner.agent).pipe(
              Effect.flatMap((c) =>
                c.threadAsk({
                  to: `run:${remote.runId}`,
                  question: "Question from owner without explicit task",
                  waitSeconds: 0,
                  request: "req-inferred-task-ask-1",
                }),
              ),
            ),
          );
          const inferredList = yield* Effect.scoped(
            connect(second.world.state).pipe(
              Effect.flatMap((c) => c.threadList({ thread: inferredAsked.thread })),
            ),
          );
          expect(inferredList.threads).toHaveLength(1);
          expect(inferredList.threads[0]?.thread.task).toBe(owner.task);
          yield* until(
            () => sendsTo(first.core, remote.agent),
            (sent) =>
              Arr.some(sent, (msg) =>
                Str.includes("Question from owner without explicit task")(msg),
              ),
          );

          yield* Effect.scoped(
            Effect.gen(function* () {
              const client = yield* connect(first.world.state);
              const room1 = yield* client.taskRoom({ task: owner.task, lastSeq: 0 });
              expect(room1.entries.length).toBeGreaterThan(0);
              const roomDelta = yield* client.taskRoom({
                task: owner.task,
                lastSeq: room1.lastSeq,
              });
              expect(roomDelta.entries).toHaveLength(0);
            }),
          );

          let localThreadId: string | undefined;
          for (let i = 1; i <= 20; i += 1) {
            const localNotified = yield* Effect.scoped(
              asAgent(first, remote.runId, remote.agent).pipe(
                Effect.flatMap((c) =>
                  c.threadNotify({
                    to: `run:${remote.runId}`,
                    message: `Local seq bump ${i}`,
                    task: remote.task,
                    ...(localThreadId !== undefined && { thread: localThreadId }),
                    request: `req-local-bump-${i}`,
                  }),
                ),
              ),
            );
            localThreadId = localNotified.thread;
          }

          const mergedInitial = yield* Effect.scoped(
            connect(first.world.state).pipe(Effect.flatMap((c) => c.threadList({ lastSeq: 0 }))),
          );
          expect(mergedInitial.cursors).toBeDefined();
          const cursorEntries = Rec.toEntries(mergedInitial.cursors ?? {});
          expect(cursorEntries.length).toBe(2);
          const localInitialSeq = mergedInitial.lastSeq;
          const peerInitialSeq =
            Option.getOrUndefined(
              Arr.findFirst(cursorEntries, ([, seq]) => seq < localInitialSeq),
            )?.[1] ?? 0;
          expect(peerInitialSeq).toBeGreaterThan(0);
          expect(localInitialSeq).toBeGreaterThan(peerInitialSeq);

          const singleScalarRejected = yield* Effect.scoped(
            connect(first.world.state).pipe(
              Effect.flatMap((c) => c.threadList({ lastSeq: localInitialSeq })),
            ),
          ).pipe(Effect.result);
          expect(Result.isFailure(singleScalarRejected)).toBe(true);

          const peerAfterBump = yield* Effect.scoped(
            asAgent(second, owner.runId, owner.agent).pipe(
              Effect.flatMap((c) =>
                c.threadNotify({
                  to: `run:${owner.runId}`,
                  message: "Peer message with lower seq than local",
                  task: owner.task,
                  thread: asked.thread,
                  request: "req-peer-lower-seq-1",
                }),
              ),
            ),
          );
          expect(peerAfterBump.seq).toBeLessThan(localInitialSeq);

          const mergedDelta = yield* Effect.scoped(
            connect(first.world.state).pipe(
              Effect.flatMap((c) => c.threadList({ cursors: mergedInitial.cursors })),
            ),
          );
          expect(mergedDelta.threads).toHaveLength(1);
          expect(mergedDelta.threads[0]?.thread.id).toBe(asked.thread);
          expect(mergedDelta.threads[0]?.messages).toHaveLength(1);
          expect(mergedDelta.threads[0]?.messages[0]?.body).toBe(
            "Peer message with lower seq than local",
          );

          const mergedOrdered = yield* Effect.scoped(
            connect(first.world.state).pipe(Effect.flatMap((c) => c.threadList({ lastSeq: 0 }))),
          );
          expect(mergedOrdered.threads[0]?.thread.id).toBe(asked.thread);
        }),
      ["attended.workflow.ts"],
    ),
  ));

test("outbound thread mutations persist in peer-link outbox during transient disconnect and replay idempotently on reconnect", () =>
  runEffect(
    twoMachines(
      "collie-collab-outbox-",
      (first, second) =>
        Effect.gen(function* () {
          yield* pairSides(first, second);
          const owner = yield* startLiveAgent(second, "owner-outbox");
          const remote = yield* startLiveAgent(first, "remote-outbox");
          const remoteEnv = { COLLIE_RUN: remote.runId, COLLIE_AGENT: remote.agent };

          yield* stopHost(second.world.state);

          const offlineAsk = yield* first.cli(
            [
              "ask",
              `run:${owner.runId}`,
              "Queued while owner away",
              "--task",
              owner.task,
              "--request-id",
              "req-offline-ask-1",
            ],
            remoteEnv,
          );
          expect(offlineAsk.envelope).toMatchObject({ ok: true });
          const asked = yield* decodeAsk(offlineAsk.envelope.data).pipe(Effect.orDie);
          expect(asked.status).toBe("waiting");

          const askedDup = yield* Effect.scoped(
            asAgent(first, remote.runId, remote.agent).pipe(
              Effect.flatMap((c) =>
                c.threadAsk({
                  to: `run:${owner.runId}`,
                  question: "Queued while owner away",
                  task: owner.task,
                  request: "req-offline-ask-1",
                }),
              ),
            ),
          );
          expect(askedDup.thread).toBe(asked.thread);

          const offlineAskConflict = yield* Effect.scoped(
            asAgent(first, remote.runId, remote.agent).pipe(
              Effect.flatMap((c) =>
                c.threadAsk({
                  to: `run:${owner.runId}`,
                  question: "Different question reusing request id",
                  task: owner.task,
                  request: "req-offline-ask-1",
                }),
              ),
            ),
          ).pipe(Effect.result);
          expect(Result.isFailure(offlineAskConflict)).toBe(true);

          yield* Effect.scoped(
            asAgent(first, remote.runId, remote.agent).pipe(
              Effect.flatMap((c) =>
                c.threadNotify({
                  to: `run:${owner.runId}`,
                  message: "Queued notify while owner away",
                  task: owner.task,
                  thread: asked.thread,
                  request: "req-offline-notify-1",
                }),
              ),
            ),
          );

          const revived = yield* second.cli(["machine", "list"]);
          expect(revived.envelope).toMatchObject({ ok: true });
          yield* first.cli(["machine", "wake", second.name]);

          const replayed = yield* until(
            () =>
              Effect.scoped(
                connect(second.world.state).pipe(
                  Effect.flatMap((c) => c.threadList({ thread: asked.thread })),
                ),
              ).pipe(Effect.orElseSucceed(() => null)),
            (got) =>
              got !== null && got.threads.length === 1 && got.threads[0]!.messages.length === 2,
          );
          expect(replayed!.threads).toHaveLength(1);
          expect(Arr.map(replayed!.threads[0]!.messages, (m) => m.kind)).toEqual(["ask", "notify"]);
          expect(replayed!.threads[0]!.thread.requester.run).toBe(remote.runId);
          expect(replayed!.threads[0]!.thread.requester.agent).toBe(remote.agent);

          const replayedReplied = yield* Effect.scoped(
            asAgent(second, owner.runId, owner.agent).pipe(
              Effect.flatMap((c) =>
                c.threadReply({
                  thread: asked.thread,
                  answer: "Reply after outbox replay",
                  request: "req-replayed-reply-1",
                }),
              ),
            ),
          );
          expect(replayedReplied.woke).toBe(true);

          yield* until(
            () => hostRecords(first.world.state, waitingOnThreadOf(remote.runId, remote.agent)),
            (wait) => wait === null,
          );
          yield* until(
            () => sendsTo(first.core, remote.agent),
            (sent) => Arr.some(sent, (msg) => Str.includes("Reply after outbox replay")(msg)),
          );

          yield* Effect.scoped(
            asAgent(first, remote.runId, remote.agent).pipe(
              Effect.flatMap((c) =>
                c.threadAsk({
                  to: `run:${owner.runId}`,
                  question: "Queued while owner away",
                  task: owner.task,
                  request: "req-offline-ask-1",
                }),
              ),
            ),
          );
          const afterDupList = yield* Effect.scoped(
            connect(second.world.state).pipe(
              Effect.flatMap((c) => c.threadList({ thread: asked.thread })),
            ),
          );
          expect(afterDupList.threads).toHaveLength(1);
          expect(afterDupList.threads[0]?.messages).toHaveLength(3);
        }),
      ["attended.workflow.ts"],
    ),
  ));

test("queued ask permanently refused on replay clears waiting_on_thread and notifies the asker", () =>
  runEffect(
    twoMachines(
      "collie-collab-outbox-refused-",
      (first, second) =>
        Effect.gen(function* () {
          yield* pairSides(first, second);
          const remote = yield* startLiveAgent(first, "remote-refused");

          yield* stopHost(second.world.state);
          const badTargetAsked = yield* Effect.scoped(
            asAgent(first, remote.runId, remote.agent).pipe(
              Effect.flatMap((c) =>
                c.threadAsk({
                  to: "run:run-does-not-exist",
                  task: "task-unknown-offline",
                  question: "Ask nonexistent target while peer offline",
                  waitSeconds: 0,
                  request: "req-offline-bad-target-1",
                }),
              ),
            ),
          );
          expect(badTargetAsked.status).toBe("waiting");
          const waitBeforeRevive = yield* hostRecords(
            first.world.state,
            waitingOnThreadOf(remote.runId, remote.agent),
          );
          expect(waitBeforeRevive).not.toBeNull();

          const revived = yield* second.cli(["machine", "list"]);
          expect(revived.envelope).toMatchObject({ ok: true });
          yield* first.cli(["machine", "wake", second.name]);

          yield* until(
            () => hostRecords(first.world.state, waitingOnThreadOf(remote.runId, remote.agent)),
            (wait) => wait === null,
          );
          yield* until(
            () => sendsTo(first.core, remote.agent),
            (sent) =>
              Arr.some(
                sent,
                (msg) => Str.includes(badTargetAsked.thread)(msg) && Str.includes("refused")(msg),
              ),
          );
        }),
      ["attended.workflow.ts"],
    ),
  ));

test("limit-truncated merged read bounds each host cursor below its lowest dropped lastSeq", () =>
  runEffect(
    twoMachines(
      "collie-collab-limit-cursors-",
      (first, second) =>
        Effect.gen(function* () {
          yield* pairSides(first, second);

          const localFirst = yield* Effect.scoped(
            connect(first.world.state).pipe(
              Effect.flatMap((c) =>
                c.threadNotify({
                  to: "human",
                  message: "Local thread 1",
                  request: "req-limit-local-1",
                }),
              ),
            ),
          );
          const localSecond = yield* Effect.scoped(
            connect(first.world.state).pipe(
              Effect.flatMap((c) =>
                c.threadNotify({
                  to: "human",
                  message: "Local thread 2",
                  request: "req-limit-local-2",
                }),
              ),
            ),
          );
          const peerNewest = yield* Effect.scoped(
            connect(second.world.state).pipe(
              Effect.flatMap((c) =>
                c.threadNotify({
                  to: "human",
                  message: "Peer thread newest",
                  request: "req-limit-peer-1",
                }),
              ),
            ),
          );

          expect(localSecond.seq).toBeGreaterThan(localFirst.seq);

          const page1 = yield* Effect.scoped(
            connect(first.world.state).pipe(Effect.flatMap((c) => c.threadList({ limit: 2 }))),
          );
          expect(page1.threads).toHaveLength(2);
          const page1Ids = Arr.map(page1.threads, (entry) => entry.thread.id);
          const allInitialIds = [localFirst.thread, localSecond.thread, peerNewest.thread];
          const droppedFromPage1 = Arr.filter(allInitialIds, (id) => !Arr.contains(page1Ids, id));
          expect(droppedFromPage1).toHaveLength(1);
          const droppedId = droppedFromPage1[0] ?? "";
          expect(droppedId).not.toBe("");
          expect(page1.cursors).toBeDefined();
          if (droppedId === localFirst.thread) {
            expect(page1.lastSeq).toBeLessThan(localFirst.seq);
          } else if (droppedId === localSecond.thread) {
            expect(page1.lastSeq).toBeLessThan(localSecond.seq);
          }

          const deltaAfterPage1 = yield* Effect.scoped(
            connect(first.world.state).pipe(
              Effect.flatMap((c) => c.threadList({ cursors: page1.cursors })),
            ),
          );
          const delta1Ids = Arr.map(deltaAfterPage1.threads, (entry) => entry.thread.id);
          expect(delta1Ids).toContain(droppedId);
          if (droppedId !== peerNewest.thread) {
            expect(delta1Ids).not.toContain(peerNewest.thread);
          }

          const peerFollowUp = yield* Effect.scoped(
            connect(second.world.state).pipe(
              Effect.flatMap((c) =>
                c.threadNotify({
                  to: "human",
                  message: "Peer follow-up thread",
                  request: "req-limit-peer-2",
                }),
              ),
            ),
          );

          const page2 = yield* Effect.scoped(
            connect(first.world.state).pipe(
              Effect.flatMap((c) => c.threadList({ cursors: page1.cursors, limit: 1 })),
            ),
          );
          expect(page2.threads).toHaveLength(1);
          const page2Id = page2.threads[0]?.thread.id;
          expect(page2.cursors).toBeDefined();

          const deltaAfterPage2 = yield* Effect.scoped(
            connect(first.world.state).pipe(
              Effect.flatMap((c) => c.threadList({ cursors: page2.cursors })),
            ),
          );
          const delta2Ids = Arr.map(deltaAfterPage2.threads, (entry) => entry.thread.id);
          const seenAcrossPages = new Set([
            ...page1Ids,
            ...(page2Id === undefined ? [] : [page2Id]),
            ...delta2Ids,
          ]);
          expect(seenAcrossPages.has(localFirst.thread)).toBe(true);
          expect(seenAcrossPages.has(localSecond.thread)).toBe(true);
          expect(seenAcrossPages.has(peerNewest.thread)).toBe(true);
          expect(seenAcrossPages.has(peerFollowUp.thread)).toBe(true);
          if (droppedId !== peerNewest.thread) {
            expect(delta2Ids).not.toContain(peerNewest.thread);
          }
        }),
      [],
    ),
  ));
