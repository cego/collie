import * as Arr from "effect/Array";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { Schema } from "effect";
import { applyNote, connect, snapshotOf } from "../src/hc";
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
