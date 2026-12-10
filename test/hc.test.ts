import * as Arr from "effect/Array";
import { describe, expect, test } from "bun:test";
import { Effect, Fiber, Queue } from "effect";
import * as Socket from "effect/socket/Socket";
import type { Schema } from "effect";
import { Kind, applyNote, connect, connectOver, snapshotOf, u32 } from "../src/hc";
import { toldOf } from "../src/herdr";
import type { HcNote, HcTerminal } from "../src/hc";
import { runEffect } from "./support/effect";
import { jsonText } from "./support/hc-schema";
import { Rig } from "./support/recorder";

const terminal = (address: string, fields: Partial<HcTerminal> = {}) => ({
  address,
  labels: {},
  argv: ["sh"],
  cwd: "/",
  state: "live",
  created_ms: 1,
  cols: 80,
  rows: 24,
  ...fields,
});

const event: (seq: number, type: string, at: string, data: Schema.Json) => HcNote = (
  seq,
  type,
  at,
  data,
) => ({
  method: "event",
  params: { seq, type, terminal: at, data },
});

class CountedTerminals extends Map<string, HcTerminal> {
  visited = 0;
  override [Symbol.iterator]() {
    this.visited += this.size;
    return super[Symbol.iterator]();
  }
  override entries() {
    this.visited += this.size;
    return super.entries();
  }
  override values() {
    this.visited += this.size;
    return super.values();
  }
  override keys() {
    this.visited += this.size;
    return super.keys();
  }
  override forEach(...args: Parameters<Map<string, HcTerminal>["forEach"]>) {
    this.visited += this.size;
    super.forEach(...args);
  }
}

describe("the events snapshot", () => {
  test("a note visits no terminal it does not name, however many terminals there are", () => {
    const visited = (count: number) => {
      const terminals = new CountedTerminals(
        Arr.makeBy(count, (i) => [`t${i}`, terminal(`t${i}`)] as const),
      );
      const notes = [
        event(1, "status", "t0", { status: { state: "working" }, records: {}, reported: true }),
        event(2, "turn", "t0", { turn: 4, state: "idle" }),
        event(3, "size", "t0", { cols: 120, rows: 40 }),
        event(4, "labels", "t0", { labels: { run: "r1" } }),
        event(5, "created", "tnew", terminal("tnew")),
        event(6, "removed", "t1", {}),
        event(7, "finished", "t0", { reason: "exited", exit_code: 0 }),
        { method: "heartbeat", params: { seq: 8 } } satisfies HcNote,
      ];
      const applied = Arr.reduce(notes, { seq: 0, terminals }, applyNote);
      expect(applied.terminals.get("t0")).toMatchObject({
        state: "finished",
        turn: 4,
        cols: 120,
        labels: { run: "r1" },
      });
      expect(applied.terminals.has("tnew")).toBe(true);
      expect(applied.terminals.has("t1")).toBe(false);
      return terminals.visited;
    };
    expect([visited(10), visited(10_000)]).toEqual([0, 0]);
  });

  test("telling a note visits neither the terminals nor the agents it does not name, however many there are", () => {
    const visited = (count: number) => {
      const terminals = new CountedTerminals(
        Arr.makeBy(
          count,
          (i) =>
            [`t${i}`, terminal(`t${i}`, { name: `agent-${i}`, labels: { run: "r1" } })] as const,
        ),
      );
      const view = { seq: 0, terminals };
      const agents = new CountedTerminals();
      const first = toldOf(view, agents, null);
      terminals.visited = 0;
      agents.visited = 0;
      const notes: ReadonlyArray<HcNote> = [
        event(1, "status", "t0", { status: { state: "working" }, records: {}, reported: true }),
        event(2, "turn", "t1", { turn: 4, state: "idle" }),
        event(3, "size", "t0", { cols: 120, rows: 40 }),
        event(4, "created", "tnew", terminal("tnew")),
        event(5, "removed", "t2", {}),
        { method: "heartbeat", params: { seq: 6 } },
      ];
      const told = Arr.map(notes, (note) => toldOf(applyNote(view, note), agents, note));
      return { visited: [terminals.visited, agents.visited], first, told, agents };
    };
    const few = visited(10);
    const many = visited(10_000);
    expect([few.visited, many.visited]).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(many.first.agents?.size).toBe(10_000);
    expect(Arr.map(many.told, (one) => one.moved?.pane)).toEqual([
      "t0",
      "t1",
      undefined,
      undefined,
      "t2",
      undefined,
    ]);
    expect(many.told[1]?.moved?.agent?.turn).toBe(4);
    expect(many.told[4]?.moved?.agent).toBeUndefined();
    expect([many.agents.get("t0")?.status, many.agents.has("t2")]).toEqual([
      { state: "working" },
      false,
    ]);
  });

  test("a channel frame queued from a socket's Buffer keeps its bytes when the Buffer is reused", () =>
    runEffect(
      Effect.gen(function* () {
        let reading: ReadableStreamDefaultController<Uint8Array> | undefined;
        const socket = yield* Socket.fromTransformStream(
          Effect.succeed({
            readable: new ReadableStream<Uint8Array>({
              start: (controller) => {
                reading = controller;
              },
            }),
            writable: new WritableStream<Uint8Array>(),
          }),
        );
        const hc = yield* connectOver(socket, "a stand-in core", "by reader");
        const hello = yield* Effect.forkChild(hc.call("hello", { generation: 1, framed: true }));
        yield* Effect.yieldNow;
        reading?.enqueue(Buffer.from('{"id":1,"result":{"generation":1}}\n'));
        yield* Fiber.await(hello);
        const chunk = Buffer.concat([u32(5), Buffer.from([Kind.DATA]), u32(1), Buffer.from([65])]);
        reading?.enqueue(chunk);
        const frame = yield* Queue.take(yield* hc.channel(5));
        chunk[9] = 66;
        expect([...frame.payload]).toEqual([65]);
      }),
    ));

  test("an event at or below the snapshot's seq is dropped", () => {
    const start = snapshotOf({ seq: 5, terminals: [terminal("t1")] });
    const stale = applyNote(start, event(5, "finished", "t1", { reason: "exited", exit_code: 0 }));
    expect(stale.terminals.get("t1")?.state).toBe("live");
    const fresh = applyNote(
      stale,
      event(6, "finished", "t1", { reason: "exited", exit_code: 0, finished_ms: 9 }),
    );
    expect(fresh.terminals.get("t1")).toMatchObject({
      state: "finished",
      exit_code: 0,
      finished_ms: 9,
    });
    expect(fresh.seq).toBe(6);
  });

  test("missed replaces the snapshot, and only events above it apply", () => {
    const start = snapshotOf({ seq: 5, terminals: [terminal("t1"), terminal("t2")] });
    const missed = applyNote(start, {
      method: "missed",
      params: { seq: 20, terminals: [terminal("t3")] },
    });
    expect([...missed.terminals.keys()]).toEqual(["t3"]);
    const after = applyNote(missed, event(19, "removed", "t3", {}));
    expect([...after.terminals.keys()]).toEqual(["t3"]);
  });

  test("a status event replaces the status, and a turn event sets only the turn", () => {
    const start = snapshotOf({ seq: 0, terminals: [terminal("t1")] });
    const blocked = applyNote(
      start,
      event(1, "status", "t1", {
        status: { state: "blocked", kind: "question" },
        records: {},
        reported: true,
      }),
    );
    const turned = applyNote(blocked, event(2, "turn", "t1", { turn: 3, state: "idle" }));
    expect(turned.terminals.get("t1")).toMatchObject({
      state: "live",
      turn: 3,
      status: { state: "blocked", kind: "question" },
    });
  });
});

describe("the fake core", () => {
  test("answers the client, recording each call in the rig's log", () =>
    runEffect(
      Effect.gen(function* () {
        const rig = yield* Rig.scoped();
        const core = yield* rig.startCore();
        const hc = yield* connect(core.socketPath);
        yield* hc.call("hello", { generation: 1 });
        const run = yield* hc.call("terminal.run", {
          argv: ["claude"],
          name: "impl-1",
          cwd: rig.root,
        });
        const list = yield* hc.call("terminal.list", {});
        expect(Arr.map(list.terminals, (t) => [t.address, t.name])).toEqual([
          [run.address, "impl-1"],
        ]);
        const calls = yield* rig.calls();
        expect(Arr.map(calls, (call) => [call.transport, call.cmd])).toEqual([
          ["core", "hello"],
          ["core", "terminal.run"],
          ["core", "reported"],
          ["core", "terminal.list"],
        ]);
      }).pipe(Effect.scoped, Effect.orDie),
    ));

  test("a reply the schema forbids fails the call that caused it, naming the reply", () =>
    runEffect(
      Effect.gen(function* () {
        const rig = yield* Rig.scoped();
        const core = yield* rig.startCore();
        const { address: _, ...nameless } = terminal("t1");
        core.answer("terminal.get", nameless);
        const hc = yield* connect(core.socketPath);
        const error = yield* hc.call("terminal.get", { terminal: "t1" }).pipe(Effect.flip);
        expect(error.message).toContain(`terminal.get ${jsonText(nameless)}`);
        expect(error.message).toContain('["address"]');
      }).pipe(Effect.scoped, Effect.orDie),
    ));
});
