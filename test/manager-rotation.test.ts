import * as Str from "effect/String";
import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem } from "effect";
import { recordClaudeEvent } from "../src/compactors";
import { stringifyJson } from "../src/json";
import { connect, frontDoor, socketOf } from "../src/host";
import type { FakeHc } from "./support/fake-hc";
import { until } from "./support/host";
import { act, calls, hostEnvOf, projectsDrawn, sendsTo } from "./manager.test-utils";
import { collie, proves } from "./support/world";
import { epochMs, isoAt } from "../src/time";
import claudeSession from "./fixtures/usage-ledger/claude.jsonl" with { type: "text" };
import codexSession from "./fixtures/usage-ledger/codex.jsonl" with { type: "text" };
import type { World } from "./support/world";

const CLAUDE_HOME = (world: World) => `${world.home}/claude-config`;
const CODEX_HOME = (world: World) => `${world.home}/codex-home`;

const opened = (world: World, core: FakeHc, status: string) =>
  Effect.gen(function* () {
    yield* connect(world.state, {
      hostEnv: {
        ...hostEnvOf(world, core),
        CLAUDE_CONFIG_DIR: CLAUDE_HOME(world),
        CODEX_HOME: CODEX_HOME(world),
      },
    });
    const project =
      (yield* act(world, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
    const terminal = `collie-manager-${project}`;
    core.reportedOnly([terminal]);
    yield* act(world, { kind: "manager_open", project }, "open-1");
    yield* core.report(terminal, status);
    return { project, terminal, projectWhen: yield* projectsDrawn(world) };
  });

const launches = (core: FakeHc, terminal: string) =>
  Effect.map(calls(core), (all) =>
    Arr.filter(all, (call) => call.cmd === "terminal.run" && call.params?.name === terminal),
  );

const kills = (core: FakeHc) =>
  Effect.map(calls(core), (all) => Arr.filter(all, (call) => call.cmd === "terminal.kill"));

const rotations = (world: World, project: string, count: number) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    return (yield* until(
      () => door.manager({ project }),
      (said) => said.rotations.length === count,
    )).rotations;
  });

test("manager_rotate while a turn runs rotates only once that turn ends, seeded from the handover, as asked", () =>
  proves(
    "collie-manager-asked-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal } = yield* opened(world, core, "working");
        expect((yield* act(world, { kind: "manager_rotate", project }, "r-1"))?.state).toBe(
          "applied",
        );
        expect(yield* kills(core)).toEqual([]);
        expect(yield* sendsTo(core, terminal)).toEqual([]);
        yield* core.report(terminal, "idle");
        const [seed] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(seed).toContain("asked");
        expect(seed).toContain("0 open commitment(s)");
        expect(yield* kills(core)).toHaveLength(1);
        expect(yield* launches(core, terminal)).toHaveLength(2);
        const [rotated] = yield* rotations(world, project, 1);
        expect(rotated?.cause).toBe("asked");
      }),
    [],
  ));

const claudeUsed = (world: World, percent: number) =>
  Effect.gen(function* () {
    const dir = `${world.state}/compaction/usage-stand-in`;
    yield* (yield* FileSystem.FileSystem).remove(dir, {
      recursive: true,
      force: true,
    });
    const resets = Math.floor((yield* Clock.currentTimeMillis) / 1000) + 3600;
    yield* recordClaudeEvent(
      dir,
      stringifyJson({
        session_id: "s-1",
        context_window: {
          total_input_tokens: 1,
          total_output_tokens: 1,
          used_percentage: 1,
        },
        rate_limits: {
          five_hour: { used_percentage: percent, resets_at: resets },
          seven_day: { used_percentage: 1, resets_at: resets },
        },
      }),
    );
  });

test("manager_rotate on a paused Manager waits for its resume, and delivers nothing while paused", () =>
  proves(
    "collie-manager-paused-rotate-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal } = yield* opened(world, core, "idle");
        yield* act(world, { kind: "manager_set", project, paused: true }, "s-1");
        yield* act(world, { kind: "manager_rotate", project }, "r-1");
        expect(yield* kills(core)).toEqual([]);
        expect(yield* sendsTo(core, terminal)).toEqual([]);
        yield* act(world, { kind: "manager_set", project, paused: false }, "s-2");
        const [seed] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(seed).toContain("asked");
        expect(yield* kills(core)).toHaveLength(1);
      }),
    [],
  ));

test("the Manager's Claude Code compacts by itself only past twice compact_at_tokens", () =>
  proves(
    "collie-manager-autocompact-",
    (world, core) =>
      Effect.gen(function* () {
        yield* (yield* FileSystem.FileSystem).writeFileString(
          `${world.config}/config.json`,
          stringifyJson({ compact_at_tokens: 200_000 }),
        );
        const { terminal } = yield* opened(world, core, "idle");
        const [launch] = yield* launches(core, terminal);
        const argv = launch?.params?.argv ?? [];
        expect(argv[argv.indexOf("--autocompact") + 1]).toBe("400000");
      }),
    [],
  ));

test("an exhausted first choice moves the Manager onto its first fallback before a wake, and back when usage returns", () =>
  proves(
    "collie-manager-fallback-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const terminal = `collie-manager-${project}`;
        core.reportedOnly([terminal]);
        yield* act(
          world,
          {
            kind: "manager_set",
            project,
            agent: "claude/opus",
            fallbacks: ["codex"],
          },
          "s-1",
        );
        yield* act(world, { kind: "manager_open", project }, "open-1");
        yield* core.report(terminal, "idle");
        const projectWhen = yield* projectsDrawn(world);

        yield* claudeUsed(world, 100);
        yield* act(world, { kind: "manager_tell", project, words: "First." }, "tell-1");
        const [onFallback] = yield* rotations(world, project, 1);
        expect(onFallback).toMatchObject({
          cause: "fallback",
          harness: "codex",
        });
        const [, moved] = yield* launches(core, terminal);
        expect(moved?.params?.labels?.harness).toBe("codex");
        const [seed] = yield* sendsTo(core, terminal);
        expect(seed).toContain("First.");
        expect(seed).toContain("open commitment(s)");
        const drawn = yield* projectWhen((one) => one?.manager?.fallback !== undefined, project);
        expect(drawn?.manager?.fallback?.from).toContain("claude/opus");
        expect(drawn?.manager?.fallback?.why).toContain("100%");

        yield* claudeUsed(world, 10);
        yield* act(world, { kind: "manager_tell", project, words: "Second." }, "tell-2");
        const [, back] = yield* rotations(world, project, 2);
        expect(back).toMatchObject({
          cause: "usage-returned",
          harness: "claude",
        });
        expect((yield* launches(core, terminal))[2]?.params?.labels?.harness).toBe("claude");
        yield* projectWhen(
          (one) => one?.manager !== undefined && one.manager.fallback === undefined,
          project,
        );
      }),
    [],
  ));

test("with past_usage at ask an exhausted first choice keeps the Manager where it is, out of usage and starting no fallback, and at own it moves to its fallback", () =>
  proves(
    "collie-manager-past-usage-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const terminal = `collie-manager-${project}`;
        core.reportedOnly([terminal]);
        yield* act(
          world,
          {
            kind: "manager_set",
            project,
            agent: "claude/opus",
            fallbacks: ["codex"],
            grants: { past_usage: "ask" },
          },
          "s-1",
        );
        yield* act(world, { kind: "manager_open", project }, "open-1");
        yield* core.report(terminal, "idle");
        const projectWhen = yield* projectsDrawn(world);

        yield* claudeUsed(world, 100);
        const toldOut = yield* act(
          world,
          { kind: "manager_tell", project, words: "First." },
          "tell-1",
        );
        expect(toldOut?.state).toBe("failed");
        expect(toldOut?.note).toContain("waiting on usage (past_usage is set to Ask me)");
        const rotatedOut = yield* act(world, { kind: "manager_rotate", project }, "rot-out-1");
        expect(rotatedOut?.state).toBe("failed");
        expect(rotatedOut?.note).toContain("waiting on usage (past_usage is set to Ask me)");
        const tired = yield* projectWhen((one) => one?.outOfUsage !== undefined, project);
        expect(tired?.manager?.outOfUsage).toEqual(tired?.outOfUsage);
        expect(tired?.manager?.fallback).toBeUndefined();
        expect(yield* launches(core, terminal)).toHaveLength(1);
        expect(yield* sendsTo(core, terminal)).toEqual([]);
        const door = yield* frontDoor(socketOf(world.state));
        expect((yield* door.manager({ project })).rotations).toEqual([]);

        yield* door.declare({ frontDoor: "desktop" });
        const widened = yield* door.act({
          actions: [{ kind: "manager_set", project, grants: { past_usage: "own" } }],
          request: "s-2",
        });
        expect(widened[0]?.state).toBe("applied");
        const [onFallback] = yield* rotations(world, project, 1);
        expect(onFallback).toMatchObject({
          cause: "fallback",
          harness: "codex",
        });
        yield* projectWhen(
          (one) => one?.manager?.fallback !== undefined && one.outOfUsage === undefined,
          project,
        );
      }),
    [],
  ));

test("with past_usage at ask and no fallback, an exhausted Manager is not told anything until usage returns", () =>
  proves(
    "collie-manager-past-usage-alone-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const terminal = `collie-manager-${project}`;
        core.reportedOnly([terminal]);
        yield* act(
          world,
          {
            kind: "manager_set",
            project,
            agent: "claude/opus",
            grants: { past_usage: "ask" },
          },
          "s-1",
        );
        yield* act(world, { kind: "manager_open", project }, "open-1");
        yield* core.report(terminal, "idle");
        const projectWhen = yield* projectsDrawn(world);

        yield* claudeUsed(world, 100);
        yield* act(world, { kind: "manager_tell", project, words: "First." }, "tell-1");
        yield* projectWhen((one) => one?.outOfUsage !== undefined, project);
        expect(yield* sendsTo(core, terminal)).toEqual([]);

        yield* claudeUsed(world, 10);
        yield* act(world, { kind: "manager_tell", project, words: "Second." }, "tell-2");
        const [told] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(told).toContain("Second.");
        yield* projectWhen((one) => one?.outOfUsage === undefined, project);
      }),
    [],
  ));

test("a Manager never opened, exhausted with past_usage at ask, starts nowhere and is drawn out of usage with its grants", () =>
  proves(
    "collie-manager-past-usage-cold-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const project =
          (yield* act(world, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const terminal = `collie-manager-${project}`;
        yield* act(
          world,
          {
            kind: "manager_set",
            project,
            agent: "claude/opus",
            fallbacks: ["codex"],
            grants: { past_usage: "ask" },
          },
          "s-1",
        );
        const projectWhen = yield* projectsDrawn(world);
        yield* claudeUsed(world, 100);
        yield* act(world, { kind: "manager_tell", project, words: "First." }, "tell-1");
        const drawn = yield* projectWhen((one) => one?.outOfUsage !== undefined, project);
        expect(drawn?.manager).toBeUndefined();
        expect(drawn?.grants?.past_usage).toBe("ask");
        expect(yield* launches(core, terminal)).toEqual([]);
      }),
    [],
  ));

test("changing the override rotates the Manager onto the new agent, as a setting", () =>
  proves(
    "collie-manager-setting-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal } = yield* opened(world, core, "idle");
        yield* act(world, { kind: "manager_set", project, agent: "codex" }, "s-1");
        const [rotated] = yield* rotations(world, project, 1);
        expect(rotated).toMatchObject({ cause: "setting", harness: "codex" });
        expect((yield* launches(core, terminal))[1]?.params?.labels?.harness).toBe("codex");
      }),
    [],
  ));

test("effort null drops only the override's effort, keeps its agent and fallbacks, and rotates the Manager as a setting", () =>
  proves(
    "collie-manager-effort-null-",
    (world, core) =>
      Effect.gen(function* () {
        const { project } = yield* opened(world, core, "idle");
        yield* act(
          world,
          {
            kind: "manager_set",
            project,
            agent: "codex/gpt-5.5",
            effort: "low",
            fallbacks: ["claude/sonnet"],
          },
          "s-1",
        );
        yield* rotations(world, project, 1);
        expect(
          (yield* act(world, { kind: "manager_set", project, effort: null }, "s-2"))?.state,
        ).toBe("applied");
        const [, dropped] = yield* rotations(world, project, 2);
        expect(dropped).toMatchObject({ cause: "setting", harness: "codex", effort: "high" });
        const door = yield* frontDoor(socketOf(world.state));
        const { agent } = yield* door.manager({ project });
        expect(Arr.map(agent, ({ harness, model }) => [harness, model])).toEqual([
          ["codex", "gpt-5.5"],
          ["claude", "sonnet"],
        ]);
        const listed = yield* collie(world, ["project", "list"], hostEnvOf(world, core));
        expect(listed.envelope.data).toMatchObject({
          projects: [
            { id: project, manager: { agent: "codex/gpt-5.5", fallbacks: ["claude/sonnet"] } },
          ],
        });
        expect(listed.envelope.data).not.toHaveProperty(["projects", 0, "manager", "effort"]);
      }),
    [],
  ));

const FIXTURE_START = epochMs("2026-11-17T10:00:00.000Z");
const DAY = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const STAMP = '"timestamp":"';

// WARNING: the fixtures' times are moved into the last minute, so their requests count as today's.
const recent = (text: string) =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    const [head, ...stamped] = Str.split(text, STAMP);
    const moved = Arr.map(stamped, (piece) => {
      const [at, ...after] = Str.split(piece, '"');
      const shifted = isoAt(now - 60_000 + (epochMs(at) - FIXTURE_START) / 100);
      return Arr.join([shifted, ...after], '"');
    });
    return Arr.join([head ?? "", ...moved], STAMP);
  });

const managerCwd = (world: World, project: string) => `${world.state}/projects/${project}`;

const claudeSessionOf = (world: World, project: string, name = "c1", modified?: number) =>
  Effect.gen(function* () {
    const dir = `${CLAUDE_HOME(world)}/projects/${Str.replaceAll(/[^A-Za-z0-9]/g, "-")(managerCwd(world, project))}`;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(dir, { recursive: true });
    const file = `${dir}/${name}.jsonl`;
    yield* fs.writeFileString(
      file,
      Str.replaceAll('"id":"msg_', `"id":"${name}_`)(yield* recent(claudeSession)),
    );
    if (modified !== undefined) {
      yield* fs.utimes(file, modified / 1000, modified / 1000);
    }
  });

test("a turn ending with the context past compact_at_tokens starts a fresh session seeded from the handover, by size", () =>
  proves(
    "collie-manager-size-",
    (world, core) =>
      Effect.gen(function* () {
        yield* (yield* FileSystem.FileSystem).writeFileString(
          `${world.config}/config.json`,
          stringifyJson({ compact_at_tokens: 1000 }),
        );
        const { project, terminal, projectWhen } = yield* opened(world, core, "working");
        yield* projectWhen((one) => one?.manager?.state === "working", project);
        yield* claudeSessionOf(world, project);
        yield* core.report(terminal, "idle");
        const [rotated] = yield* rotations(world, project, 1);
        expect(rotated?.cause).toBe("size");
        expect(yield* kills(core)).toHaveLength(1);
        const [seed] = yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        expect(seed).toContain("size");
        expect(seed).toContain("open commitment(s)");
      }),
    [],
  ));

// WARNING: every figure asserted here was counted by hand from the fixture, never by the reader's own arithmetic.
test("turns, tokens and context in the manager RPC follow Claude's session file", () =>
  proves(
    "collie-manager-usage-claude-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal, projectWhen } = yield* opened(world, core, "working");
        yield* projectWhen((one) => one?.manager?.state === "working", project);
        yield* claudeSessionOf(world, project);
        yield* core.report(terminal, "idle");
        const door = yield* frontDoor(socketOf(world.state));
        const { usage } = yield* until(
          () => door.manager({ project }),
          (said) => said.usage.turns === 1,
        );
        expect(usage).toMatchObject({ turns: 1, tokens: 2325, context: 1202 });
      }),
    [],
  ));

test("a session file untouched since before today is not read again at a turn's end", () =>
  proves(
    "collie-manager-usage-stale-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal, projectWhen } = yield* opened(world, core, "working");
        yield* projectWhen((one) => one?.manager?.state === "working", project);
        yield* claudeSessionOf(world, project);
        yield* claudeSessionOf(
          world,
          project,
          "c0",
          (yield* Clock.currentTimeMillis) - 2 * 86_400_000,
        );
        yield* core.report(terminal, "idle");
        const door = yield* frontDoor(socketOf(world.state));
        const { usage } = yield* until(
          () => door.manager({ project }),
          (said) => said.usage.turns === 1,
        );
        expect(usage).toMatchObject({ turns: 1, tokens: 2325, context: 1202 });
      }),
    [],
  ));

test("turns, tokens and context in the manager RPC follow Codex's session file", () =>
  proves(
    "collie-manager-usage-codex-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal, projectWhen } = yield* opened(world, core, "idle");
        yield* act(world, { kind: "manager_set", project, agent: "codex" }, "s-1");
        yield* rotations(world, project, 1);
        yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        yield* core.report(terminal, "working");
        yield* projectWhen(
          (one) => one?.manager?.harness === "codex" && one.manager.state !== "asleep",
          project,
        );
        const day = Str.replaceAll("-", "/")(DAY.format(yield* Clock.currentTimeMillis));
        const dir = `${CODEX_HOME(world)}/sessions/${day}`;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(
          `${dir}/rollout-x1.jsonl`,
          Str.replaceAll(
            '"cwd":"/p"',
            `"cwd":"${managerCwd(world, project)}"`,
          )(yield* recent(codexSession)),
        );
        yield* fs.writeFileString(`${dir}/rollout-elsewhere.jsonl`, yield* recent(codexSession));
        yield* core.report(terminal, "idle");
        const door = yield* frontDoor(socketOf(world.state));
        const { usage } = yield* until(
          () => door.manager({ project }),
          (said) => said.usage.turns === 1,
        );
        expect(usage).toMatchObject({ turns: 1, tokens: 5100, context: 2000 });
      }),
    [],
  ));

test("when promptManager fails right after rotate, the unprompted Manager is terminated and the next wake cleanly re-initializes it", () =>
  proves(
    "collie-manager-rotate-prompt-fail-",
    (world, core) =>
      Effect.gen(function* () {
        const { project, terminal } = yield* opened(world, core, "idle");
        yield* act(world, { kind: "manager_set", project, agent: "codex" }, "s-1");
        yield* rotations(world, project, 1);
        yield* until(
          () => sendsTo(core, terminal),
          (sent) => sent.length === 1,
        );
        yield* core.report(terminal, "idle");

        core.refuseOnce("terminal.send", "internal", "send failed after rotate");
        const failedRotate = yield* act(world, { kind: "manager_rotate", project }, "rot-fail");
        expect(failedRotate?.state).toBe("applied");

        expect(yield* kills(core)).toHaveLength(3);
        expect(Arr.some(core.held(), (one) => one.name === terminal)).toBe(false);

        const told = yield* act(
          world,
          { kind: "manager_tell", project, words: "Are you there?" },
          "tell-after",
        );
        expect(told?.state).toBe("applied");
        const sent = yield* until(
          () => sendsTo(core, terminal),
          (all) => all.length === 3,
        );
        expect(sent[2]).toContain('You are the Project Manager of the Project "Payments"');
        expect(sent[2]).toContain("open commitment(s)");
        expect(sent[2]).toContain("Are you there?");
        expect(yield* launches(core, terminal)).toHaveLength(4);
      }),
    [],
  ));
