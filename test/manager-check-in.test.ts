import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Schema, Stream, SubscriptionRef } from "effect";
import type { Action } from "../src/actions";
import type { ProjectView } from "../src/board-model";
import { connect, frontDoor, socketOf } from "../src/host";
import type { FakeHc } from "./support/fake-hc";
import { until } from "./support/host";
import { ScheduleListing } from "../src/schedule-model";
import { stringifyJson } from "../src/json";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const Sent = Schema.fromJsonString(
  Schema.Struct({
    cmd: Schema.String,
    params: Schema.optionalKey(
      Schema.Struct({
        env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        name: Schema.optionalKey(Schema.String),
        terminal: Schema.optionalKey(Schema.String),
        text: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);

const FAST = { COLLIE_HOST_SCHEDULE_SECONDS: "1", COLLIE_MANAGER_CHECK_IN_CRON: "*/2 * * * * *" };

const hostEnvOf = (world: World, core: FakeHc) => ({
  HC_SOCKET: core.socketPath,
  HERDR_SOCKET_PATH: `${world.home}/herdr.sock`,
  ...FAST,
});

const calls = (core: FakeHc) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(core.logPath).pipe(Effect.orElseSucceed(() => ""));
    return Arr.filterMap(Str.split(text, "\n"), (line) => Schema.decodeResult(Sent)(line));
  });

const sendsTo = (core: FakeHc, terminal: string) =>
  Effect.map(calls(core), (all) =>
    Arr.flatMap(all, (call) =>
      call.cmd === "terminal.send" && call.params?.terminal === terminal
        ? [call.params.text ?? ""]
        : [],
    ),
  );

const act = (world: World, action: Action, request: string) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    const [done] = yield* door.act({ actions: [action], request });
    return done;
  });

const projectsDrawn = (world: World) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    const drawn = yield* SubscriptionRef.make<ReadonlyArray<ProjectView>>([]);
    yield* door.board().pipe(
      Stream.runForEach((message) =>
        message._tag === "Snapshot" || message._tag === "Projects"
          ? SubscriptionRef.set(drawn, message.projects ?? [])
          : Effect.void,
      ),
      Effect.forkScoped,
    );
    return (wanted: (project: ProjectView | undefined) => boolean, id: string) =>
      until(
        () =>
          Effect.map(SubscriptionRef.get(drawn), (all) =>
            Option.getOrUndefined(Arr.findFirst(all, (one) => one.id === id)),
          ),
        wanted,
      );
  });

const Started = Schema.Struct({ runId: Schema.String });

const managed = (
  world: World,
  core: FakeHc,
  opened: { readonly open: boolean; readonly status?: string } = { open: true, status: "idle" },
) =>
  Effect.gen(function* () {
    yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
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

const listed = (world: World) =>
  collie(world, ["schedule", "list"], FAST).pipe(
    Effect.flatMap((done) => Schema.decodeUnknownEffect(ScheduleListing)(done.envelope.data)),
    Effect.orDie,
  );

const runsOf = (world: World) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readDirectory(`${world.state}/runs`).pipe(Effect.orElseSucceed(() => []));
  });

test("the check-in wakes the Manager and starts no Run, does nothing in quiet hours, and is gone once turned off", () =>
  proves(
    "collie-manager-check-in-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal } = yield* managed(world, core);
        expect(
          (yield* act(world, { kind: "manager_set", project, wake: { checkIn: "30m" } }, "s-1"))
            ?.state,
        ).toBe("applied");
        const shown = yield* listed(world);
        expect(shown.schedules).toHaveLength(1);
        const name = shown.schedules[0]!.name;
        expect(shown.schedules[0]!.workflow).not.toBe("");
        const [woke] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length >= 1,
        );
        expect(woke).toContain("look at your live Tasks");
        expect(yield* runsOf(world)).toEqual([]);

        const quiet = { from: yield* minutesFromNow(-60), to: yield* minutesFromNow(60) };
        yield* act(world, { kind: "manager_set", project, wake: { quiet } }, "s-2");
        const before = (yield* sendsTo(core, terminal)).length;
        const refused = yield* until(
          () => listed(world),
          (now) => now.schedules[0]?.last?.outcome.kind === "refused",
        );
        expect(refused.schedules[0]?.last?.outcome).toMatchObject({
          kind: "refused",
          reason: expect.stringContaining("quiet"),
        });
        expect((yield* sendsTo(core, terminal)).length).toBe(before);

        yield* act(world, { kind: "manager_set", project, wake: { checkIn: "off" } }, "s-3");
        expect(Arr.map((yield* listed(world)).schedules, (one) => one.name)).not.toContain(name);

        yield* act(world, { kind: "manager_set", project, wake: { checkIn: "2h" } }, "s-4");
        expect((yield* listed(world)).schedules).toHaveLength(1);
        expect((yield* act(world, { kind: "project_archive", project }, "a-1"))?.state).toBe(
          "applied",
        );
        expect((yield* listed(world)).schedules).toEqual([]);
      }),
    [],
  ));

test("manager_reply appends a News item owned by no Run and no Project", () =>
  proves(
    "collie-manager-reply-",
    (world, core) =>
      Effect.gen(function* () {
        yield* managed(world, core, { open: false });
        const replied = yield* act(
          world,
          { kind: "manager_reply", to: "the refunds question", words: "Refunds wait for Friday." },
          "r-1",
        );
        expect(replied?.state).toBe("applied");
        const door = yield* frontDoor(socketOf(world.state));
        const herd = (yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.readDirectory(`${world.state}/herd`)),
        ))[0]!;
        const batch = yield* door.news({
          herd,
          conversation: "flock@pc",
          as: "read",
          request: "n-1",
        });
        const item = Option.getOrUndefined(
          Arr.findFirst(batch.items, (one) => Str.includes("Refunds wait for Friday.")(one.text)),
        );
        expect(item).toBeDefined();
        expect(item?.run).toBe("");
        expect(item?.project).toBeUndefined();
      }),
    [],
  ));

test("the Manager reads Woken while the turn a wake started runs, and Waiting while idle with an escalation it raised", () =>
  proves(
    "collie-manager-state-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal, choiceIn, projectWhen } = yield* managed(world, core);
        const { task, run, key } = yield* choiceIn;
        yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        yield* core.report(terminal, "working");
        const woken = yield* projectWhen((one) => one?.manager?.state === "woken", project);
        expect(woken?.manager?.woke?.by).toBe("news");
        yield* core.report(terminal, "idle");
        yield* projectWhen((one) => one?.manager?.state === "asleep", project);
        expect(
          (yield* projectWhen((one) => one?.manager?.lastTurnEnded !== undefined, project))?.manager
            ?.lastTurnEnded,
        ).toBeDefined();

        const launch = Option.getOrThrow(
          Arr.findLast(
            yield* calls(core),
            (call) => call.cmd === "terminal.run" && call.params?.name === terminal,
          ),
        );
        const env = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ env: Schema.Record(Schema.String, Schema.String) }),
        )(launch.params).pipe(Effect.orDie);
        const escalated = yield* collie(
          world,
          [
            "tools",
            "call",
            "collie_propose",
            "--input",
            stringifyJson({
              interpretation: "Stopping refunds loses work, so it waits for the operator",
              actions: [{ kind: "stop", run }],
              escalate: task,
              request_id: "m-1",
            }),
          ],
          { ...hostEnvOf(world, core), ...env.env },
        );
        expect(escalated.envelope.ok).toBe(true);
        yield* projectWhen((one) => one?.manager?.state === "waiting", project);

        const door = yield* frontDoor(socketOf(world.state));
        const report = yield* door.manager({ project });
        expect(report.wakes).toHaveLength(1);
        expect(report.wakes[0]).toMatchObject({ by: "news", delivery: "read" });
        expect(Arr.map(report.wakes[0]!.items, (item) => item.key)).toEqual([key]);
        expect(report.held).toEqual([]);
        expect(report.policy).toEqual({});
      }),
    ["asks.workflow.ts"],
  ));

test("collie project tell sends the words to the Manager's terminal, and is refused once --pause stops its wakes", () =>
  proves(
    "collie-manager-tell-cli-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal } = yield* managed(world, core);
        const told = yield* collie(
          world,
          ["project", "tell", project, "Check the refunds before lunch."],
          hostEnvOf(world, core),
        );
        expect(told.envelope.ok).toBe(true);
        const [sent] = yield* until(
          () => sendsTo(core, terminal),
          (all) => all.length === 1,
        );
        expect(sent).toContain("Check the refunds before lunch.");

        const paused = yield* collie(
          world,
          ["project", "manager", project, "--pause", "--set", "check-in=2h"],
          hostEnvOf(world, core),
        );
        expect(paused.envelope.ok).toBe(true);
        expect((yield* listed(world)).schedules).toHaveLength(1);
        const refused = yield* collie(
          world,
          ["project", "tell", project, "Anything new?"],
          hostEnvOf(world, core),
        );
        expect(refused.envelope.ok).toBe(false);
        expect(yield* sendsTo(core, terminal)).toHaveLength(1);
      }),
    [],
  ));

test("project_restore re-creates a Project's check-in schedule and manager_set reconciles an explicit checkIn", () =>
  proves(
    "collie-manager-check-in-restore-",
    (world, core) =>
      Effect.gen(function* () {
        const { project } = yield* managed(world, core, { open: false });
        expect(
          (yield* act(world, { kind: "manager_set", project, wake: { checkIn: "2h" } }, "set-1"))
            ?.state,
        ).toBe("applied");
        expect((yield* listed(world)).schedules).toHaveLength(1);

        expect((yield* act(world, { kind: "project_archive", project }, "arch-1"))?.state).toBe(
          "applied",
        );
        expect((yield* listed(world)).schedules).toHaveLength(0);

        expect((yield* act(world, { kind: "project_restore", project }, "rest-1"))?.state).toBe(
          "applied",
        );
        expect((yield* listed(world)).schedules).toHaveLength(1);

        const door = yield* frontDoor(socketOf(world.state));
        expect(
          (yield* door.propose({
            herd: null,
            interpretation: "Remove check-in externally to test reconciliation",
            actions: [{ kind: "schedule_remove", name: `check-in-${project}` }],
            request: "rm-1",
          })).ok,
        ).toBe(true);
        expect((yield* listed(world)).schedules).toHaveLength(0);

        expect(
          (yield* act(world, { kind: "manager_set", project, wake: { checkIn: "2h" } }, "set-2"))
            ?.state,
        ).toBe("applied");
        expect((yield* listed(world)).schedules).toHaveLength(1);
      }),
    [],
  ));

test("manager_rotate reports paused and not-running states accurately instead of claiming rotation waits for turn end", () =>
  proves(
    "collie-manager-rotate-outcomes-",
    (world, core) =>
      Effect.gen(function* () {
        const { project } = yield* managed(world, core, { open: false });
        const notRunning = yield* act(world, { kind: "manager_rotate", project }, "rot-1");
        expect(notRunning?.state).toBe("applied");
        expect(notRunning?.note).toContain("is not running");

        yield* act(world, { kind: "manager_set", project, paused: true }, "pause-1");
        const paused = yield* act(world, { kind: "manager_rotate", project }, "rot-2");
        expect(paused?.state).toBe("applied");
        expect(paused?.note).toContain("is paused; starts a fresh session when resumed");
      }),
    [],
  ));
