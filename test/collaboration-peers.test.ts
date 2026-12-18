import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import {
  AskResult,
  EscalateResult,
  NotifyResult,
  ReplyResult,
  ThreadsResult,
} from "../src/collaboration-model";
import { waitingOnThreadOf } from "../src/collaboration";
import { connect } from "../src/host";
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
          yield* until(
            () => sendsTo(first.core, remote.agent),
            (sent) => Arr.some(sent, (msg) => Str.includes("Yes, schema is live.")(msg)),
          );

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

          const remoteRead1 = yield* first.cli([
            "threads",
            "--task",
            owner.task,
            "--last-seq",
            "0",
          ]);
          expect(remoteRead1.envelope).toMatchObject({ ok: true });
          const list1 = yield* decodeThreads(remoteRead1.envelope.data).pipe(Effect.orDie);
          expect(list1.threads.length).toBeGreaterThanOrEqual(2);
          const cursor = list1.lastSeq;

          const remoteReadEmpty = yield* first.cli([
            "threads",
            "--task",
            owner.task,
            "--last-seq",
            String(cursor),
          ]);
          expect(remoteReadEmpty.envelope).toMatchObject({ ok: true });
          const listEmpty = yield* decodeThreads(remoteReadEmpty.envelope.data).pipe(Effect.orDie);
          expect(listEmpty.threads).toHaveLength(0);

          const deltaNotify = yield* second.cli(
            [
              "notify",
              `run:${owner.runId}`,
              "Delta only message",
              "--task",
              owner.task,
              "--thread",
              asked.thread,
              "--request-id",
              "req-delta-notify-1",
            ],
            ownerEnv,
          );
          expect(deltaNotify.envelope).toMatchObject({ ok: true });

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

          const warm = yield* first.cli(["threads", "--task", owner.task, "--last-seq", "0"]);
          expect(warm.envelope).toMatchObject({ ok: true });

          yield* stopHost(second.world.state);

          const offlineAsk = yield* first.cli(
            [
              "ask",
              `run:${owner.runId}`,
              "Queued while owner away",
              "--task",
              owner.task,
              "--wait-seconds",
              "0",
              "--request-id",
              "req-offline-ask-1",
            ],
            remoteEnv,
          );
          expect(offlineAsk.envelope).toMatchObject({ ok: true });
          const asked = yield* decodeAsk(offlineAsk.envelope.data).pipe(Effect.orDie);
          expect(asked.status).toBe("waiting");

          const offlineAskDup = yield* first.cli(
            [
              "ask",
              `run:${owner.runId}`,
              "Queued while owner away",
              "--task",
              owner.task,
              "--wait-seconds",
              "0",
              "--request-id",
              "req-offline-ask-1",
            ],
            remoteEnv,
          );
          expect(offlineAskDup.envelope).toMatchObject({ ok: true });
          const askedDup = yield* decodeAsk(offlineAskDup.envelope.data).pipe(Effect.orDie);
          expect(askedDup.thread).toBe(asked.thread);

          const offlineNotify = yield* first.cli(
            [
              "notify",
              `run:${owner.runId}`,
              "Queued notify while owner away",
              "--task",
              owner.task,
              "--thread",
              asked.thread,
              "--request-id",
              "req-offline-notify-1",
            ],
            remoteEnv,
          );
          expect(offlineNotify.envelope).toMatchObject({ ok: true });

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

          const replayAgain = yield* first.cli(
            [
              "ask",
              `run:${owner.runId}`,
              "Queued while owner away",
              "--task",
              owner.task,
              "--wait-seconds",
              "0",
              "--request-id",
              "req-offline-ask-1",
            ],
            remoteEnv,
          );
          expect(replayAgain.envelope).toMatchObject({ ok: true });
          const afterDup = yield* second.cli(["threads", "--thread", asked.thread]);
          expect(afterDup.envelope).toMatchObject({ ok: true });
          const afterDupList = yield* decodeThreads(afterDup.envelope.data).pipe(Effect.orDie);
          expect(afterDupList.threads).toHaveLength(1);
          expect(afterDupList.threads[0]!.messages).toHaveLength(2);
        }),
      ["attended.workflow.ts"],
    ),
  ));
