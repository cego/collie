import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Result, Schema, Stream, flow } from "effect";
import { TestClock } from "effect/testing";
import type { Scope } from "effect";
import type { PlatformServices } from "../src/platform";
import { BoardMessage } from "../src/board-model";
import type { TaskView } from "../src/board-model";
import { costsTaken, countsIn, countsNow } from "../src/costs";
import { Rig } from "./support/recorder";
import { runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { FakeBin } from "./support/bin";
import { fixtures } from "./support/host";
import { until, watching } from "./support/watching";
import type { ForgeModel } from "./support/forge";

const NO_FORGE: ForgeModel = { installed: true, loggedIn: [], login: "mk", mrs: [] };

let rig: Rig;

beforeEach(() =>
  runLive(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
      );
      yield* installFakeSkills(rig.root);
    }),
  ),
);

afterEach(() => runLive(rig.close()));

const derivations = Effect.suspend(() => {
  const path = `${rig.root}/costs`;
  return Effect.map(costsTaken(path), () => countsIn(path));
});

const settled = (count: () => { readonly derivations: number }) =>
  Effect.gen(function* () {
    let last = -1;
    let still = 0;
    for (let tries = 0; tries < 120; tries++) {
      const now = count().derivations;
      still = now === last ? still + 1 : 0;
      if (still === 3) {
        return now;
      }
      last = now;
      yield* Effect.sleep("1 second");
    }
    return yield* Effect.die(new Error("cards were still being derived"));
  });

const decoded = flow(
  Schema.decodeUnknownResult(Schema.fromJsonString(BoardMessage)),
  Result.getOrThrow,
);

// WARNING: the in-process door hands on each publication as encoded once, whatever its type says.
const following = (board: Stream.Stream<BoardMessage | { readonly wire: string }, unknown>) =>
  Effect.gen(function* () {
    const shown = new Map<string, TaskView>();
    yield* board.pipe(
      Stream.runForEach((sent) =>
        Effect.sync(() => {
          const message = "wire" in sent ? decoded(sent.wire) : sent;
          if (message._tag === "Snapshot") {
            shown.clear();
            for (const task of message.tasks) {
              shown.set(task.id, task);
            }
          } else if (message._tag === "Upsert") {
            shown.set(message.task.id, message.task);
          } else if (message._tag === "Remove") {
            shown.delete(message.id);
          }
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    return (run: string) =>
      Option.getOrUndefined(Arr.findFirst([...shown.values()], (card) => card.runs.includes(run)));
  });

const noCodex = Effect.gen(function* () {
  const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/codex-bin`), (made) =>
    made.restore(),
  );
  yield* bin.add("codex", "exit 1");
});

type Host = ReturnType<typeof watching>;

const hosting = <A, E>(
  work: (
    host: Host,
    forge: Effect.Success<ReturnType<Host["gitlab"]>>,
  ) => Effect.Effect<A, E, PlatformServices | Scope.Scope>,
) => {
  const host = watching(rig, undefined, { harness: "codex", model: "default" }, true);
  return host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      yield* noCodex;
      yield* rig.queueOutputs([{ verdict: "built" }, { verdict: "built" }]);
      return yield* work(host, forge);
    }),
  );
};

const planning = (host: ReturnType<typeof watching>, request: string) =>
  Effect.gen(function* () {
    const { runId } = yield* host.started(`${fixtures}/commented-plan.workflow.ts`, request, {
      work: request,
    });
    yield* until(
      () => host.status(runId),
      (view) => view?.status.status === "suspended",
    );
    return runId;
  });

test("one agent's turn ending derives that Task's card alone, and a quiet host derives nothing", () =>
  hosting((host, forge) =>
    host.session(
      forge,
      Effect.gen(function* () {
        const count = yield* derivations;
        const core = yield* rig.startCore();
        const door = yield* host.door;
        const cardOf = yield* following(door.board());
        const first = yield* planning(host, "first");
        const second = yield* planning(host, "second");
        yield* until(
          () => Effect.sync(() => [cardOf(first), cardOf(second)]),
          (cards) => Arr.every(cards, (card) => (card?.agents.length ?? 0) > 0),
        );
        for (const run of [first, second]) {
          yield* core.report(cardOf(run)!.agents[0]!.name, "working");
        }
        yield* until(
          () => Effect.sync(() => [cardOf(first), cardOf(second)]),
          (cards) => Arr.every(cards, (card) => card?.agents[0]?.status === "working"),
        );
        const quiet = yield* settled(count);
        expect(count().cards_derived).toBeGreaterThanOrEqual(2);
        // WARNING: stepped, not adjusted once: a hand-made TestClock fires a timer re-armed after real IO once per adjust.
        yield* Effect.sleep("2 minutes");
        expect(count().derivations).toBe(quiet);

        yield* core.report(cardOf(first)!.agents[0]!.name, "idle");
        yield* until(
          () => Effect.sync(() => cardOf(first)?.agents[0]?.status),
          (status) => status === "idle",
        );
        expect((yield* settled(count)) - quiet).toBe(1);
      }).pipe(Effect.orDie),
    ),
  ));

test("a Run falling asleep in its engine moves its card, with no sweep", () =>
  hosting((host, forge) =>
    host.session(
      forge,
      Effect.gen(function* () {
        const gate = `${rig.root}/gate`;
        const door = yield* host.door;
        const cardOf = yield* following(door.board());
        const { runId } = yield* host.started(`${fixtures}/naps.workflow.ts`, "naps", { gate });
        yield* until(
          () => Effect.sync(() => cardOf(runId)),
          (card) => card !== undefined,
        );
        yield* (yield* FileSystem.FileSystem).writeFileString(gate, "");
        yield* until(
          () => Effect.sync(() => cardOf(runId)?.flow?.current?.said ?? ""),
          Str.startsWith("Wakes at"),
          600,
        );
      }).pipe(Effect.orDie),
    ),
  ));

test("a roster core cannot give is read again five seconds on", () =>
  hosting((host, forge) =>
    host.session(
      forge,
      Effect.gen(function* () {
        const core = yield* rig.startCore();
        const door = yield* host.door;
        const cardOf = yield* following(door.board());
        const run = yield* planning(host, "roster");
        yield* until(
          () => Effect.sync(() => cardOf(run)),
          (card) => (card?.agents.length ?? 0) > 0,
        );
        const agent = cardOf(run)!.agents[0]!.name;
        yield* core.report(agent, "working");
        yield* until(
          () => Effect.sync(() => cardOf(run)?.agents[0]?.status),
          (status) => status === "working",
        );
        core.refuse("terminal.list", "unavailable", "core is restarting");
        yield* core.report(agent, "blocked");
        yield* Effect.sleep("2 seconds");
        core.restore("terminal.list");
        yield* until(
          () => Effect.sync(() => cardOf(run)?.agents[0]?.status),
          (status) => status === "blocked",
          8,
        );
      }).pipe(Effect.orDie),
    ),
  ));

const rosterReads = (core: { readonly logPath: string }) =>
  Effect.map(
    Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(core.logPath)),
    (log) =>
      Arr.filter(
        Str.split(log, "\n"),
        (line) =>
          Str.includes('"cmd":"terminal.list"')(line) || Str.includes('"cmd":"terminal.get"')(line),
      ).length,
  );

const workingAgent = (host: Host) =>
  Effect.gen(function* () {
    const core = yield* rig.startCore();
    const door = yield* host.door;
    const cardOf = yield* following(door.board());
    const run = yield* planning(host, "stream");
    yield* until(
      () => Effect.sync(() => cardOf(run)),
      (card) => (card?.agents.length ?? 0) > 0,
    );
    const agent = cardOf(run)!.agents[0]!.name;
    yield* core.report(agent, "working");
    yield* until(
      () => Effect.sync(() => cardOf(run)?.agents[0]?.status),
      (status) => status === "working",
    );
    return { core, agent, statusOf: () => Effect.sync(() => cardOf(run)?.agents[0]?.status) };
  });

test("an agent going idle in core moves its card from core's event alone, with no roster read", () =>
  hosting((host, forge) =>
    host.session(
      forge,
      Effect.gen(function* () {
        const { core, agent, statusOf } = yield* workingAgent(host);
        const before = yield* rosterReads(core);
        yield* core.report(agent, "idle");
        yield* until(statusOf, (status) => status === "idle");
        yield* TestClock.adjust("5 seconds");
        expect((yield* rosterReads(core)) - before).toBe(0);
      }).pipe(Effect.orDie),
    ),
  ));

test("a dropped event stream is subscribed again, and what moved while it was down reaches the card", () =>
  hosting((host, forge) =>
    host.session(
      forge,
      Effect.gen(function* () {
        const { core, agent, statusOf } = yield* workingAgent(host);
        const release = core.hold("events.subscribe");
        yield* core.dropEvents;
        yield* core.report(agent, "blocked");
        release();
        yield* until(statusOf, (status) => status === "blocked", 8);
      }).pipe(Effect.orDie),
    ),
  ));

test("an agent's turn and each change of its state are moved facts, and a status reported again unchanged is none", () =>
  hosting((host, forge) =>
    host.session(
      forge,
      Effect.gen(function* () {
        yield* derivations;
        const count = () => countsNow()!;
        const { core, agent, statusOf } = yield* workingAgent(host);
        const before = count().moved_facts.agent;
        yield* core.report(agent, "idle");
        yield* until(statusOf, (status) => status === "idle");
        yield* core.report(agent, "idle");
        yield* core.report(agent, "blocked");
        yield* until(statusOf, (status) => status === "blocked");
        expect(count().moved_facts.agent - before).toBe(3);
      }).pipe(Effect.orDie),
    ),
  ));
