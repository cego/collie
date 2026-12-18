import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Schema } from "effect";
import type { Action } from "../src/actions";
import { NEWS_BATCH } from "../src/board-model";
import { recordClaudeEvent } from "../src/compactors";
import { connect, frontDoor, socketOf } from "../src/host";
import { stringifyJson } from "../src/json";
import { managerInbox } from "../src/manager-forward";
import { append as appendNews, newsPath, read as readNews } from "../src/news";
import { ScheduleListing } from "../src/schedule-model";
import { herdOf } from "../src/steering";
import type { FakeHc } from "./support/fake-hc";
import { until } from "./support/host";
import { act, calls, projectsDrawn, receipts, sendsTo, hostEnvOf } from "./manager.test-utils";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const Started = Schema.Struct({ runId: Schema.String });

const managed = (
  world: World,
  core: FakeHc,
  opened: { readonly open: boolean; readonly status?: string } = { open: true, status: "idle" },
  env: Record<string, string> = {},
) =>
  Effect.gen(function* () {
    yield* connect(world.state, { hostEnv: { ...hostEnvOf(world, core), ...env } });
    const project =
      (yield* act(world, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
    const terminal = `collie-manager-${project}`;
    core.reportedOnly([terminal]);
    if (opened.open) {
      yield* act(world, { kind: "manager_open", project }, "open-1");
      yield* core.report(terminal, opened.status ?? "idle");
    }
    let made = 0;
    const choiceIn = Effect.gen(function* () {
      made += 1;
      const task =
        (yield* act(
          world,
          { kind: "create_task", instruction: `Refunds ${made}`, project },
          `t-${made}`,
        ))?.task ?? "";
      const started = yield* collie(world, [
        "run",
        "start",
        "asks",
        "--task",
        task,
        "--input",
        `goal=refunds ${made}`,
      ]);
      const { runId } = yield* Schema.decodeUnknownEffect(Started)(started.envelope.data).pipe(
        Effect.orDie,
      );
      return { task, run: runId, key: `${runId}:asking:q1` };
    });
    return { project, terminal, choiceIn, projectWhen: yield* projectsDrawn(world) };
  });

const HOURS_MINUTES = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const minutesFromNow = (offset: number) =>
  Effect.map(Clock.currentTimeMillis, (now) => HOURS_MINUTES.format(now + offset * 60_000));

test("a pending Choice in a filed Task wakes its Manager once, in quiet hours too, and is read only once the turn is confirmed", () =>
  proves(
    "collie-manager-wake-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal, choiceIn } = yield* managed(world, core);
        const quiet = { from: yield* minutesFromNow(-60), to: yield* minutesFromNow(60) };
        expect(
          (yield* act(world, { kind: "manager_set", project, wake: { quiet } }, "s-1"))?.state,
        ).toBe("applied");
        const release = core.hold("terminal.send");
        const { run, key } = yield* choiceIn;
        const [woke] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(woke).toContain(run);
        expect(woke).toContain("q1");
        expect(yield* receipts(world, `manager:${project}`)).toEqual([]);
        release();
        expect(
          yield* until(
            () => receipts(world, `manager:${project}`),
            (said) => said.length > 0,
          ),
        ).toEqual([["read", key]]);
        expect(yield* sendsTo(core, terminal)).toHaveLength(1);
      }),
    ["asks.workflow.ts"],
  ));

test("an urgent item while the Manager works is delivered when its turn ends, not before", () =>
  proves(
    "collie-manager-midturn-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal, choiceIn, projectWhen } = yield* managed(world, core, {
          open: true,
          status: "working",
        });
        const { run } = yield* choiceIn;
        yield* projectWhen((one) => one?.manager?.held === 1, project);
        expect(yield* sendsTo(core, terminal)).toEqual([]);
        yield* core.report(terminal, "idle");
        const [woke] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(woke).toContain(run);
      }),
    ["asks.workflow.ts"],
  ));

test("while paused nothing is delivered and the Project says so; a resume wakes it with what was held", () =>
  proves(
    "collie-manager-paused-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal, choiceIn, projectWhen } = yield* managed(world, core);
        expect(
          (yield* act(world, { kind: "manager_set", project, paused: true }, "s-1"))?.state,
        ).toBe("applied");
        const { run } = yield* choiceIn;
        const paused = yield* projectWhen((one) => one?.manager?.held === 1, project);
        expect(paused?.manager?.paused).toBe(true);
        expect(yield* sendsTo(core, terminal)).toEqual([]);
        yield* act(world, { kind: "manager_set", project, paused: false }, "s-2");
        const [woke] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(woke).toContain(run);
        yield* projectWhen((one) => one?.manager?.paused === false, project);
      }),
    ["asks.workflow.ts"],
  ));

test("manager_tell delivers its words with what is held, and with no words the held items alone", () =>
  proves(
    "collie-manager-tell-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal, choiceIn, projectWhen } = yield* managed(world, core, {
          open: true,
          status: "working",
        });
        const first = yield* choiceIn;
        yield* projectWhen((one) => one?.manager?.held === 1, project);
        const told = yield* act(
          world,
          { kind: "manager_tell", project, words: "Look at the refunds first." },
          "tell-1",
        );
        expect(told?.state).toBe("applied");
        const [withWords] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(withWords).toContain("Look at the refunds first.");
        expect(withWords).toContain(first.run);

        const second = yield* choiceIn;
        yield* projectWhen((one) => one?.manager?.held === 1, project);
        yield* act(world, { kind: "manager_tell", project }, "tell-2");
        const sent = yield* until(
          () => sendsTo(core, terminal),
          (all) => all.length === 2,
        );
        expect(sent[1]).toContain(second.run);
        expect(sent[1]).not.toContain(first.run);
        expect(sent[1]).not.toContain("Look at the refunds first.");
      }),
    ["asks.workflow.ts"],
  ));

test("a wake with no live Manager starts one first and records it as started", () =>
  proves(
    "collie-manager-started-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal, choiceIn } = yield* managed(world, core, { open: false });
        const { key } = yield* choiceIn;
        yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        const launched = Arr.filter(
          yield* calls(core),
          (call) => call.cmd === "terminal.run" && call.params?.name === terminal,
        );
        expect(launched).toHaveLength(1);
        const door = yield* frontDoor(socketOf(world.state));
        const report = yield* until(
          () => door.manager({ project }),
          (said) => said.wakes.length === 1,
        );
        expect(report.wakes[0]).toMatchObject({ by: "news", rotation: "started" });
        expect(Arr.map(report.wakes[0]!.items, (item) => item.key)).toEqual([key]);
      }),
    ["asks.workflow.ts"],
  ));

test("a resume with nothing held wakes the Manager at once", () =>
  proves(
    "collie-manager-resume-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal } = yield* managed(world, core);
        yield* act(world, { kind: "manager_set", project, paused: true }, "s-1");
        yield* act(world, { kind: "manager_set", project, paused: false }, "s-2");
        yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
      }),
    ["asks.workflow.ts"],
  ));

test("an urgent item held while the Manager is blocked is delivered once it settles", () =>
  proves(
    "collie-manager-blocked-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal, choiceIn, projectWhen } = yield* managed(world, core, {
          open: true,
          status: "blocked",
        });
        const { run } = yield* choiceIn;
        yield* projectWhen((one) => one?.manager?.held === 1, project);
        expect(yield* sendsTo(core, terminal)).toEqual([]);
        yield* core.report(terminal, "idle");
        const [woke] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(woke).toContain(run);
      }),
    ["asks.workflow.ts"],
  ));

// WARNING: side-jobs supersedes any item its own round does not hold, except under this prefix.
const KEPT = "recovery-failing:";

const routineHeld = (
  world: World,
  core: FakeHc,
  setup: {
    readonly env?: Record<string, string>;
    readonly wake?: Extract<Action, { kind: "manager_set" }>["wake"];
  },
) =>
  Effect.gen(function* () {
    const managing = yield* managed(world, core, { open: true, status: "working" }, setup.env);
    const { project, terminal, projectWhen } = managing;
    if (setup.wake !== undefined) {
      expect(
        (yield* act(world, { kind: "manager_set", project, wake: setup.wake }, "s-r"))?.state,
      ).toBe("applied");
    }
    const task =
      (yield* act(world, { kind: "create_task", instruction: "Nap", project }, "t-nap"))?.task ??
      "";
    const started = yield* collie(world, [
      "run",
      "start",
      "naps",
      "--task",
      task,
      "--input",
      `gate=${world.home}/never`,
    ]);
    const { runId } = yield* Schema.decodeUnknownEffect(Started)(started.envelope.data).pipe(
      Effect.orDie,
    );
    const file = yield* newsPath(world.state, yield* herdOf(core.socketPath).pipe(Effect.orDie));
    const text = `Run ${runId} has a slice you can try.`;
    yield* appendNews(file, { key: `${KEPT}${runId}`, run: runId, text, significance: "try-it" });
    const door = yield* frontDoor(socketOf(world.state));
    yield* until(
      () => door.manager({ project }),
      (said) => said.held.length === 1,
    );
    yield* projectWhen((one) => one?.manager?.state === "working", project);
    yield* core.report(terminal, "idle");
    return { ...managing, text };
  });

test("a routine item wakes a Manager whose turn has just ended", () =>
  proves(
    "collie-manager-routine-warm-",
    (world, core) =>
      Effect.gen(function* () {
        const { terminal, text } = yield* routineHeld(world, core, {});
        const [woke] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(woke).toContain(text);
      }),
    ["asks.workflow.ts", "naps.workflow.ts"],
  ));

const heldUntilUrgent = (world: World, core: FakeHc, setup: Parameters<typeof routineHeld>[2]) =>
  Effect.gen(function* () {
    const { project, terminal, text, choiceIn, projectWhen } = yield* routineHeld(
      world,
      core,
      setup,
    );
    yield* projectWhen(
      (one) => one?.manager?.held === 1 && one.manager.lastTurnEnded !== undefined,
      project,
    );
    const { run } = yield* choiceIn;
    const [woke] = yield* until(
      () => sendsTo(core, terminal),
      (sent) => sent.length === 1,
    );
    expect(woke).toContain(text);
    expect(woke).toContain(run);
    expect(yield* sendsTo(core, terminal)).toHaveLength(1);
  });

test("a routine item past the warm window is held, counted, and carried by the next urgent wake", () =>
  proves(
    "collie-manager-routine-cold-",
    (world, core) => heldUntilUrgent(world, core, { env: { COLLIE_MANAGER_WARM: "0 millis" } }),
    ["asks.workflow.ts", "naps.workflow.ts"],
  ));

test("routine: next holds a routine item while the Manager is warm", () =>
  proves(
    "collie-manager-routine-next-",
    (world, core) => heldUntilUrgent(world, core, { wake: { routine: "next" } }),
    ["asks.workflow.ts", "naps.workflow.ts"],
  ));

test("quiet hours hold a routine item while the Manager is warm", () =>
  proves(
    "collie-manager-routine-quiet-",
    (world, core) =>
      Effect.gen(function* () {
        const quiet = { from: yield* minutesFromNow(-60), to: yield* minutesFromNow(60) };
        yield* heldUntilUrgent(world, core, { wake: { quiet } });
      }),
    ["asks.workflow.ts", "naps.workflow.ts"],
  ));

test("a parked child Run with 12 open findings wakes its Manager with cause, root, 10 findings and 'and 2 more'", () =>
  proves(
    "collie-manager-wake-findings-parked-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal } = yield* managed(world, core);
        const task =
          (yield* act(world, { kind: "create_task", instruction: "Parked child", project }, "t-p"))
            ?.task ?? "";
        const started = yield* collie(world, [
          "run",
          "start",
          "parks-with-findings",
          "--task",
          task,
          "--input",
          "role=parent",
          "--input",
          "findings=12",
          "--input",
          "mode=park",
          "--input",
          "cause=output-absent",
        ]);
        const { runId } = yield* Schema.decodeUnknownEffect(Started)(started.envelope.data).pipe(
          Effect.orDie,
        );
        const [woke] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(woke).toContain(`${runId}.kid`);
        expect(woke).toContain("output-absent");
        expect(woke).toContain(`Root Run: ${runId}`);
        const severities = ["blocker", "major", "minor"] as const;
        for (let n = 1; n <= 10; n++) {
          expect(woke).toContain(`F${n}`);
          expect(woke).toContain(severities[(n - 1) % severities.length]);
          expect(woke).toContain(`src/mod-${n}.ts:${n * 10}`);
          expect(woke).toContain(`Finding ${n}`);
        }
        expect(woke).not.toContain("F11");
        expect(woke).not.toContain("F12");
        expect(woke).not.toContain("F-fixed");
        expect(pipe(woke ?? "", Str.trimEnd, Str.endsWith("and 2 more"))).toBe(true);
      }),
    ["parks-with-findings.workflow.ts"],
  ));

test("a Run that asks a question carries its open findings in its asking News item, and says when there are none", () =>
  proves(
    "collie-manager-wake-findings-asking-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal } = yield* managed(world, core);
        const taskWith =
          (yield* act(world, { kind: "create_task", instruction: "Ask with", project }, "t-a1"))
            ?.task ?? "";
        const startedWith = yield* collie(world, [
          "run",
          "start",
          "parks-with-findings",
          "--task",
          taskWith,
          "--input",
          "role=child",
          "--input",
          "findings=12",
          "--input",
          "mode=ask",
          "--input",
          "cause=none",
        ]);
        const withId = (yield* Schema.decodeUnknownEffect(Started)(startedWith.envelope.data).pipe(
          Effect.orDie,
        )).runId;
        const [wokeWith] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(wokeWith).toContain(withId);
        const file = yield* newsPath(
          world.state,
          yield* herdOf(core.socketPath).pipe(Effect.orDie),
        );
        const lines = yield* readNews(file);
        const askingItem = Arr.findLast(
          lines,
          (line) => line.kind === "item" && line.key === `${withId}:asking:q1`,
        );
        expect(askingItem._tag).toBe("Some");
        if (askingItem._tag === "Some" && askingItem.value.kind === "item") {
          const text = askingItem.value.text;
          const severities = ["blocker", "major", "minor"] as const;
          for (let n = 1; n <= 10; n++) {
            expect(text).toContain(`F${n}`);
            expect(text).toContain(severities[(n - 1) % severities.length] ?? "");
            expect(text).toContain(`src/mod-${n}.ts:${n * 10}`);
            expect(text).toContain(`Finding ${n}`);
          }
          expect(text).not.toContain("F11");
          expect(text).not.toContain("F12");
          expect(text).not.toContain("F-fixed");
          expect(pipe(text, Str.trimEnd, Str.endsWith("and 2 more"))).toBe(true);
        }

        const taskNone =
          (yield* act(world, { kind: "create_task", instruction: "Ask none", project }, "t-a2"))
            ?.task ?? "";
        const startedNone = yield* collie(world, [
          "run",
          "start",
          "parks-with-findings",
          "--task",
          taskNone,
          "--input",
          "role=child",
          "--input",
          "findings=0",
          "--input",
          "mode=ask",
          "--input",
          "cause=none",
        ]);
        const noneId = (yield* Schema.decodeUnknownEffect(Started)(startedNone.envelope.data).pipe(
          Effect.orDie,
        )).runId;
        yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 2,
        );
        const linesAfter = yield* readNews(file);
        const noneItem = Arr.findLast(
          linesAfter,
          (line) => line.kind === "item" && line.key === `${noneId}:asking:q1`,
        );
        expect(noneItem._tag).toBe("Some");
        if (noneItem._tag === "Some" && noneItem.value.kind === "item") {
          expect(noneItem.value.text).toContain("Open findings: none");
        }
      }),
    ["parks-with-findings.workflow.ts"],
  ));

test("more than NEWS_BATCH queued News items drain strictly oldest-first across consecutive wakes", () =>
  proves(
    "collie-manager-batch-order-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { project, terminal, projectWhen } = yield* managed(world, core, {
          open: true,
          status: "working",
        });
        yield* projectWhen((one) => one?.manager?.state === "working", project);
        const total = NEWS_BATCH + 3;
        const pad2 = (n: number) => Str.padStart(2, "0")(String(n));
        const inbox = yield* managerInbox(world.state, project);
        yield* fs.makeDirectory(`${world.state}/projects/${project}/manager`, { recursive: true });
        const lines = Arr.map(Arr.range(1, total), (n) => {
          const pad = pad2(n);
          return stringifyJson({
            kind: "item",
            key: `item-${pad}`,
            run: "",
            text: `Event ${pad}`,
            at: `2026-12-01T10:00:${pad}.000Z`,
            significance: "consequential",
          });
        });
        yield* fs.writeFileString(inbox, `${Arr.join(lines, "\n")}\n`);

        yield* core.report(terminal, "idle");
        const [first] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        for (let n = 1; n <= NEWS_BATCH; n++) {
          expect(first).toContain(`Event ${pad2(n)}`);
        }
        for (let n = NEWS_BATCH + 1; n <= total; n++) {
          expect(first).not.toContain(`Event ${pad2(n)}`);
        }
        const door = yield* frontDoor(socketOf(world.state));
        const afterFirst = yield* until(
          () => door.manager({ project }),
          (said) => said.wakes.length === 1,
        );
        expect(Arr.map(afterFirst.wakes[0]!.items, (item) => item.key)).toEqual(
          Arr.map(Arr.range(1, NEWS_BATCH), (n) => `item-${pad2(n)}`),
        );
        expect(afterFirst.wakes[0]!.omitted).toBe(total - NEWS_BATCH);
        expect(Arr.map(afterFirst.held, (item) => item.key)).toEqual(
          Arr.map(Arr.range(NEWS_BATCH + 1, total), (n) => `item-${pad2(n)}`),
        );

        yield* core.report(terminal, "working");
        yield* projectWhen(
          (one) => one?.manager?.state === "working" || one?.manager?.state === "woken",
          project,
        );
        yield* core.report(terminal, "idle");
        const [, second] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 2,
        );
        for (let n = NEWS_BATCH + 1; n <= total; n++) {
          expect(second).toContain(`Event ${pad2(n)}`);
        }
        for (let n = 1; n <= NEWS_BATCH; n++) {
          expect(second).not.toContain(`Event ${pad2(n)}`);
        }
        const afterSecond = yield* until(
          () => door.manager({ project }),
          (said) => said.wakes.length === 2,
        );
        expect(Arr.map(afterSecond.wakes[1]!.items, (item) => item.key)).toEqual(
          Arr.map(Arr.range(NEWS_BATCH + 1, total), (n) => `item-${pad2(n)}`),
        );
        expect(afterSecond.held).toEqual([]);
      }),
    [],
  ));

test("resume arriving while busy is held during the turn and delivered once the turn finishes", () =>
  proves(
    "collie-manager-busy-resume-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal, projectWhen } = yield* managed(world, core, {
          open: true,
          status: "working",
        });
        yield* projectWhen((one) => one?.manager?.state === "working", project);

        yield* act(world, { kind: "manager_set", project, paused: true }, "pause-1");
        yield* act(world, { kind: "manager_set", project, paused: false }, "resume-1");
        expect(yield* sendsTo(core, terminal)).toEqual([]);

        yield* core.report(terminal, "idle");
        const [woke] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(woke).toContain("Nothing new is held for you");
        const door = yield* frontDoor(socketOf(world.state));
        const report = yield* until(
          () => door.manager({ project }),
          (said) => said.wakes.length === 1,
        );
        expect(report.wakes[0]?.by).toBe("resume");
      }),
    [],
  ));

test("check-in arriving while busy is held during the turn and delivered once the turn finishes", () =>
  proves(
    "collie-manager-busy-checkin-",
    (world, core) =>
      Effect.gen(function* () {
        const fast = {
          COLLIE_HOST_SCHEDULE_SECONDS: "1",
          COLLIE_MANAGER_CHECK_IN_CRON: "*/2 * * * * *",
        };
        const { project, terminal, projectWhen } = yield* managed(
          world,
          core,
          { open: true, status: "working" },
          fast,
        );
        yield* projectWhen((one) => one?.manager?.state === "working", project);

        yield* act(world, { kind: "manager_set", project, wake: { checkIn: "30m" } }, "ci-1");
        const listed = () =>
          collie(world, ["schedule", "list"], fast).pipe(
            Effect.flatMap((done) =>
              Schema.decodeUnknownEffect(ScheduleListing)(done.envelope.data),
            ),
            Effect.orDie,
          );
        const ticked = yield* until(
          listed,
          (now) => now.schedules[0]?.last !== null && now.schedules[0]?.last !== undefined,
        );
        expect(ticked.schedules[0]?.last?.outcome.kind).toBe("refused");
        expect(yield* sendsTo(core, terminal)).toEqual([]);

        yield* act(world, { kind: "manager_set", project, wake: { checkIn: "off" } }, "ci-off");
        yield* core.report(terminal, "idle");
        const [woke] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(woke).toContain("Nothing new is held for you");
        const door = yield* frontDoor(socketOf(world.state));
        const report = yield* until(
          () => door.manager({ project }),
          (said) => said.wakes.length === 1,
        );
        expect(report.wakes[0]?.by).toBe("check-in");
      }),
    [],
  ));

test("a fallback-only setting edit while busy does not block a mid-turn tell, and rotation waits until the turn finishes", () =>
  proves(
    "collie-manager-busy-defer-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal, projectWhen } = yield* managed(world, core, {
          open: true,
          status: "working",
        });
        yield* projectWhen((one) => one?.manager?.state === "working", project);

        yield* act(
          world,
          { kind: "manager_set", project, agent: "claude/opus", fallbacks: ["codex"] },
          "fb-1",
        );
        const resets = Math.floor((yield* Clock.currentTimeMillis) / 1000) + 3600;
        yield* recordClaudeEvent(
          `${world.state}/compaction/usage-stand-in`,
          stringifyJson({
            session_id: "s-1",
            context_window: { total_input_tokens: 1, total_output_tokens: 1, used_percentage: 1 },
            rate_limits: {
              five_hour: { used_percentage: 100, resets_at: resets },
              seven_day: { used_percentage: 1, resets_at: resets },
            },
          }),
        );
        const told = yield* act(
          world,
          { kind: "manager_tell", project, words: "Keep going." },
          "tell-busy",
        );
        expect(told?.state).toBe("applied");
        const [midTurn] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(midTurn).toContain("Keep going.");
        const killsMidTurn = Arr.filter(yield* calls(core), (call) => call.cmd === "terminal.kill");
        expect(killsMidTurn).toEqual([]);

        yield* core.report(terminal, "idle");
        const door = yield* frontDoor(socketOf(world.state));
        const report = yield* until(
          () => door.manager({ project }),
          (said) => said.rotations.length === 1,
        );
        expect(report.rotations[0]).toMatchObject({ cause: "fallback", harness: "codex" });
      }),
    [],
  ));
