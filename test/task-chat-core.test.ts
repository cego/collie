import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Effect, Fiber, FileSystem, Result, Schema, Stream, SubscriptionRef } from "effect";
import type { Action } from "../src/actions";
import { readAudit } from "../src/audit";
import type { TaskView } from "../src/board-model";
import { connect, frontDoor, socketOf } from "../src/host";
import { stringifyJson } from "../src/json";
import type { FakeHc } from "./support/fake-hc";
import { stopHost, until } from "./support/host";
import { hostRecords, registeredAt } from "./support/records";
import { collie, proves } from "./support/world";
import { exec } from "./support/command";
import { ticketsInSpec } from "../src/task-spec";
import { planningSource } from "../src/run-actions";
import type { World } from "./support/world";

const Logged = Schema.fromJsonString(
  Schema.Struct({
    cmd: Schema.String,
    params: Schema.optionalKey(
      Schema.Struct({
        name: Schema.optionalKey(Schema.String),
        cwd: Schema.optionalKey(Schema.String),
        argv: Schema.optionalKey(Schema.Array(Schema.String)),
        labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      }),
    ),
  }),
);

const Sent = Schema.fromJsonString(
  Schema.Struct({
    cmd: Schema.String,
    params: Schema.optionalKey(
      Schema.Struct({
        terminal: Schema.optionalKey(Schema.String),
        text: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);

const Opened = Schema.Struct({
  terminal: Schema.String,
  attach: Schema.String,
});
const Said = Schema.Struct({ text: Schema.String });

const hostEnvOf = (world: World, core: FakeHc) => ({
  HC_SOCKET: core.socketPath,
  HERDR_SOCKET_PATH: `${world.home}/herdr.sock`,
});

const launchesFor = (core: FakeHc, task: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(core.logPath).pipe(Effect.orElseSucceed(() => ""));
    return Arr.filter(
      Arr.filterMap(Str.split(text, "\n"), (line) => Schema.decodeResult(Logged)(line)),
      (call) => call.cmd === "terminal.run" && Rec.values(call.params?.labels ?? {}).includes(task),
    );
  });

const coreCalls = (core: FakeHc) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(core.logPath).pipe(Effect.orElseSucceed(() => ""));
    return Arr.filterMap(Str.split(text, "\n"), (line) => Schema.decodeResult(Sent)(line));
  });

const sentTo = (core: FakeHc, terminal: string) =>
  Effect.map(coreCalls(core), (calls) =>
    Arr.filterMap(calls, (call) =>
      call.cmd === "terminal.send" && call.params?.terminal === terminal
        ? Result.succeed(call.params.text ?? "")
        : Result.failVoid,
    ),
  );

const created = (world: World, label: string) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    const [made] = yield* door.act({
      actions: [{ kind: "create_task" as const, instruction: label }],
      request: `create-${label}`,
    });
    return made?.task ?? "";
  });

const chatOf = (world: World, task: string, request: string, workspace?: string) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    const [opened] = yield* door.act({
      actions: [
        workspace === undefined
          ? { kind: "task_chat" as const, task }
          : { kind: "task_chat" as const, task, workspace },
      ],
      request,
    });
    return opened?.chat;
  });

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  exec(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd }).pipe(
    Effect.flatMap((done) =>
      done.exitCode === 0
        ? Effect.succeed(Str.trim(done.stdout))
        : Effect.die(new Error(`git ${Arr.join(args, " ")}: ${done.stderr}`)),
    ),
  );

const worktreesOf = (checkout: string) =>
  Effect.map(git(checkout, "worktree", "list", "--porcelain"), (listed) =>
    Arr.filter(Str.split(listed, "\n\n"), (block) => Str.trim(block) !== ""),
  );

const flagOf = (argv: ReadonlyArray<string>, flag: string) => argv[argv.indexOf(flag) + 1] ?? "";

const auditOf = (state: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    hostRecords(state, readAudit(state).pipe(Effect.provideService(FileSystem.FileSystem, fs))),
  );

test("task_chat opens one Task chat on core in the Task's checkout, with its context, Collie tools and the task-turn hook, and finds it again", () =>
  proves(
    "collie-task-chat-core-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const task = yield* created(world, "Handle duplicate refunds");
        const door = yield* frontDoor(socketOf(world.state));
        const started = yield* door.start({
          project: world.project,
          id: "plain",
          request: "start-1",
          input: { note: "refunds" },
          task,
        });
        const checkout = `${world.home}/worktrees/refunds`;
        yield* fs.makeDirectory(checkout, { recursive: true });
        // WARNING: the host keeps its Runs in memory, so the checkout is written while it is down.
        yield* stopHost(world.state);
        const db = new Database(`${world.state}/host.db`);
        db.query("UPDATE collie_runs SET checkout = ? WHERE run = ?").run(
          stringifyJson({
            cwd: checkout,
            branch: "refunds",
            workspace: null,
            worktree: {
              path: checkout,
              branch: "refunds",
              created_by_collie: true,
              managed_by: "git",
              workspace_id: null,
            },
          }),
          started.runId,
        );
        db.close();
        yield* connect(world.state, { hostEnv });

        const first = yield* chatOf(world, task, "chat-1");
        const second = yield* chatOf(world, task, "chat-2");
        expect(first?.terminal).toBeString();
        expect(second?.terminal).toBe(first?.terminal);

        const launches = yield* launchesFor(core, task);
        expect(launches).toHaveLength(1);
        const launch = launches[0]!.params!;
        expect(launch.name).toBe(first?.terminal);
        expect(launch.cwd).toBe(checkout);
        const argv = launch.argv ?? [];
        expect(argv[0]).toBe("claude");
        expect(yield* fs.readFileString(flagOf(argv, "--append-system-prompt-file"))).toContain(
          'This is the chat of the Task "Handle duplicate refunds"',
        );
        expect(yield* fs.readFileString(flagOf(argv, "--mcp-config"))).toContain('"mcp"');
        expect(yield* fs.readFileString(flagOf(argv, "--settings"))).toContain(
          `chat task-turn --task ${task}`,
        );
      }),
    ["plain.workflow.ts"],
  ));

test("task_chat for a Task with no checkout on disk opens it in the Task's own folder under the state directory", () =>
  proves(
    "collie-task-chat-own-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const task = yield* created(world, "Write the release notes");
        yield* chatOf(world, task, "chat-1");
        const launches = yield* launchesFor(core, task);
        expect(Arr.map(launches, (one) => one.params?.cwd)).toEqual([
          `${world.state}/task-chats/${task}`,
        ]);
      }),
    [],
  ));

test("collie task chat for a Task that does not exist is invalid_input and launches nothing", () =>
  proves(
    "collie-task-chat-missing-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const asked = yield* collie(world, ["task", "chat", "task-nope"], hostEnv);
        expect(asked.envelope.ok).toBe(false);
        expect(asked.envelope.error?.code).toBe("invalid_input");
        expect(asked.envelope.error?.message).toContain('No Task "task-nope"');
        expect(yield* launchesFor(core, "task-nope")).toEqual([]);
      }),
    [],
  ));

test("the board says which Task has a chat, with the status core reports, until it ends", () =>
  proves(
    "collie-task-chat-board-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const talked = yield* created(world, "Talk it through");
        const quiet = yield* created(world, "Leave it be");
        const door = yield* frontDoor(socketOf(world.state));
        const drawn = yield* SubscriptionRef.make<ReadonlyMap<string, TaskView>>(new Map());
        yield* door.board().pipe(
          Stream.runForEach((one) =>
            SubscriptionRef.update(drawn, (cards) => {
              const message = one;
              const next = new Map(message._tag === "Snapshot" ? [] : cards);
              if (message._tag === "Snapshot") {
                for (const task of message.tasks) {
                  next.set(task.id, task);
                }
              } else if (message._tag === "Upsert") {
                next.set(message.task.id, message.task);
              } else if (message._tag === "Remove") {
                next.delete(message.id);
              }
              return next;
            }),
          ),
          Effect.forkScoped,
        );
        const cardsWhen = (wanted: (cards: ReadonlyMap<string, TaskView>) => boolean) =>
          until(() => SubscriptionRef.get(drawn), wanted);

        const opened = yield* chatOf(world, talked, "chat-1");
        const terminal = opened?.terminal ?? "";
        yield* core.report(terminal, "working");
        const working = yield* cardsWhen((cards) => cards.get(talked)?.chat?.status === "working");
        expect(working.get(talked)?.chat).toMatchObject({
          terminal,
          harness: "claude",
        });
        expect(working.get(quiet)).toBeDefined();
        expect(working.get(quiet)?.chat).toBeUndefined();

        yield* core.report(terminal, "blocked");
        yield* cardsWhen((cards) => cards.get(talked)?.chat?.status === "blocked");

        yield* core.exit(terminal, 0);
        const ended = yield* cardsWhen(
          (cards) => cards.has(talked) && cards.get(talked)?.chat === undefined,
        );
        expect(ended.get(quiet)?.chat).toBeUndefined();
      }),
    [],
  ));

test("collie task chat names the terminal and how to attach, and the host records the CLI as asking", () =>
  proves(
    "collie-task-chat-cli-core-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const task = yield* created(world, "Ask from a shell");
        const asked = yield* collie(
          world,
          ["task", "chat", task, "--request-id", "cli-chat"],
          hostEnv,
        );
        expect(asked.envelope.ok).toBe(true);
        const opened = yield* Schema.decodeUnknownEffect(Opened)(asked.envelope.data);
        expect(opened.attach).toContain(opened.terminal);
        expect(Arr.map(yield* launchesFor(core, task), (one) => one.params?.name)).toEqual([
          opened.terminal,
        ]);
        const line = Option.getOrUndefined(
          Arr.findFirst(
            yield* auditOf(world.state),
            (one) => one.operation === "task_chat" && one.request === "cli-chat:0",
          ),
        );
        expect(line?.actor.origin).toStartWith("cli");
        expect(line?.asked).toEqual({ task });
      }),
    [],
  ));

test("an agent takes task_chat through Collie tools, gets the Task's live chat, and is recorded as asking", () =>
  proves(
    "collie-task-chat-agent-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const task = yield* created(world, "Ask from an agent");
        const opened = yield* chatOf(world, task, "board-chat");

        yield* (yield* FileSystem.FileSystem).writeFileString(
          `${world.home}/outputs.json`,
          '[{"verdict":"built"}]',
        );
        const start = yield* collie(
          world,
          ["run", "start", "attended", "--input", "work=identity"],
          hostEnv,
        );
        const { runId } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ runId: Schema.String }),
        )(start.envelope.data);
        const registered = yield* until(
          () => registeredAt(world.state),
          (entries) => Arr.some(entries, (entry) => entry.runId === runId),
        );
        const agent = Option.getOrUndefined(
          Arr.findFirst(registered, (entry) => entry.runId === runId),
        )!;
        const told = yield* collie(
          world,
          [
            "tools",
            "call",
            "collie_do",
            "--input",
            stringifyJson({
              actions: [{ kind: "task_chat", task }],
              request_id: "agent-chat",
            }),
          ],
          { ...hostEnv, COLLIE_RUN: runId, COLLIE_AGENT: agent.agent },
        );
        const said = yield* Schema.decodeUnknownEffect(Said)(told.envelope.data);
        expect(said.text).toContain("task_chat: applied");
        expect(said.text).toContain(opened?.terminal ?? "no terminal");
        expect(yield* launchesFor(core, task)).toHaveLength(1);
        const line = Option.getOrUndefined(
          Arr.findFirst(
            yield* auditOf(world.state),
            (one) => one.operation === "task_chat" && one.request === "agent-chat-0:0",
          ),
        );
        expect(line?.actor).toMatchObject({
          origin: "agent",
          from: { run: runId, agent: agent.agent },
        });
      }),
    ["attended.workflow.ts"],
  ));

test("task_chat with a checkout's name plans in one detached worktree of it, cut at its remote's current default branch, in the Task's folder, records it and reuses it", () =>
  proves(
    "collie-task-chat-plan-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hostEnv = { ...hostEnvOf(world, core), GITTE_CWD: world.home };
        const origin = `${world.project}/../origin.git`;
        const app = `${world.home}/app`;
        const linked = `${world.home}/app-linked`;
        const loose = `${world.home}/loose`;
        const elsewhere = `${world.project}/../elsewhere`;
        yield* fs.makeDirectory(app, { recursive: true });
        yield* fs.makeDirectory(loose, { recursive: true });
        yield* git(world.home, "init", "--quiet", "--bare", "-b", "master", origin);
        yield* git(app, "init", "--quiet", "-b", "master");
        yield* git(app, "commit", "--quiet", "--allow-empty", "-m", "first");
        yield* git(app, "remote", "add", "origin", origin);
        yield* git(app, "push", "--quiet", "origin", "master");
        yield* git(app, "remote", "set-head", "origin", "master");
        yield* git(world.home, "clone", "--quiet", origin, elsewhere);
        yield* git(elsewhere, "commit", "--quiet", "--allow-empty", "-m", "pushed later");
        yield* git(origin, "update-ref", "-d", "refs/heads/master");
        yield* git(elsewhere, "push", "--quiet", "origin", "HEAD:refs/heads/master/current");
        yield* git(origin, "symbolic-ref", "HEAD", "refs/heads/master/current");
        const latest = yield* git(elsewhere, "rev-parse", "HEAD");
        yield* git(app, "commit", "--quiet", "--allow-empty", "-m", "local only");
        yield* git(app, "worktree", "add", "--quiet", "--detach", linked);
        yield* git(loose, "init", "--quiet", "-b", "master");
        yield* git(loose, "commit", "--quiet", "--allow-empty", "-m", "no remote");

        yield* connect(world.state, { hostEnv });
        const task = yield* created(world, "Plan the refunds");
        const first = yield* chatOf(world, task, "chat-1", "app");
        const second = yield* chatOf(world, task, "chat-2", "app");
        expect(second?.terminal).toBe(first?.terminal ?? "no terminal");
        const fromLinked = yield* created(world, "Plan from a linked worktree");
        yield* chatOf(world, fromLinked, "chat-3", linked);
        const obstructed = yield* created(world, "Plan past a failed write");
        yield* fs.makeDirectory(`${world.state}/task-chats/${obstructed}/source`, {
          recursive: true,
        });
        expect(yield* chatOf(world, obstructed, "chat-5", "app")).toBeUndefined();
        yield* fs.remove(`${world.state}/task-chats/${obstructed}/source`, { recursive: true });
        yield* chatOf(world, obstructed, "chat-6", "app");
        expect(yield* planningSource(world.state, obstructed)).toBe(app);
        const unpushed = yield* created(world, "Plan with no remote");
        expect(yield* chatOf(world, unpushed, "chat-4", "loose")).toBeUndefined();

        const planningOf = (owner: string) =>
          Effect.map(worktreesOf(app), (all) =>
            Arr.filter(all, Str.includes(`${world.state}/task-chats/${owner}/`)),
          );
        const planning = yield* planningOf(task);
        expect(planning).toHaveLength(1);
        const at = Str.trim(/^worktree (.*)$/m.exec(planning[0] ?? "")?.[1] ?? "");
        expect(planning[0]).toContain("\ndetached");
        expect(planning[0]).toContain(`HEAD ${latest}`);
        expect(yield* planningOf(fromLinked)).toHaveLength(1);
        expect(Arr.map(yield* launchesFor(core, task), (one) => one.params?.cwd)).toEqual([at]);
        expect(yield* launchesFor(core, unpushed)).toEqual([]);
        expect(yield* planningSource(world.state, task)).toBe(app);
        expect(yield* planningSource(world.state, fromLinked)).toBe(linked);
        expect(yield* planningSource(world.state, unpushed)).toBeNull();

        const door = yield* frontDoor(socketOf(world.state));
        const handOverOf = (
          owner: string,
          wanted: (
            read: { readonly revision: number; readonly workspace?: string } | undefined,
          ) => boolean = (read) => read?.revision === 1,
        ) =>
          until(
            () =>
              door.boardFresh().pipe(
                Effect.map((board) =>
                  board._tag === "Snapshot"
                    ? Arr.findFirst(board.tasks, (one) => one.id === owner).pipe(
                        Option.flatMapNullishOr((one) => one.handOver),
                        Option.getOrUndefined,
                      )
                    : undefined,
                ),
                Effect.orDie,
              ),
            wanted,
          );
        for (const owner of [task, unpushed]) {
          yield* door.act({
            actions: [
              { kind: "task_edit_spec" as const, task: owner, text: "# Plan\n", base_revision: 0 },
            ],
            request: `spec-${owner}`,
          });
        }
        expect((yield* handOverOf(task))?.workspace).toBe(app);
        expect(yield* handOverOf(unpushed)).not.toHaveProperty("workspace");

        const late = yield* created(world, "Plan before its checkout");
        yield* door.act({
          actions: [
            { kind: "task_edit_spec" as const, task: late, text: "# Plan\n", base_revision: 0 },
          ],
          request: `spec-${late}`,
        });
        expect(yield* handOverOf(late)).not.toHaveProperty("workspace");
        yield* chatOf(world, late, "chat-7", "app");
        expect((yield* handOverOf(late, (read) => read?.workspace !== undefined))?.workspace).toBe(
          app,
        );
      }),
    [],
  ));

test("task_chat with projects-root launches the chat at the Projects root and cuts no worktree", () =>
  proves(
    "collie-task-chat-root-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* connect(world.state, {
          hostEnv: { ...hostEnvOf(world, core), GITTE_CWD: world.home },
        });
        const task = yield* created(world, "Plan from the root");
        yield* chatOf(world, task, "chat-1", "projects-root");
        expect(Arr.map(yield* launchesFor(core, task), (one) => one.params?.cwd)).toEqual([
          world.home,
        ]);
        const own = yield* fs.readDirectory(`${world.state}/task-chats/${task}`);
        const checkouts = yield* Effect.filter(own, (name) =>
          fs
            .exists(`${world.state}/task-chats/${task}/${name}/.git`)
            .pipe(Effect.orElseSucceed(() => false)),
        );
        expect(checkouts).toEqual([]);
      }),
    [],
  ));

test("task_chat with a workspace that names no checkout is invalid_input and launches nothing", () =>
  proves(
    "collie-task-chat-nowhere-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = { ...hostEnvOf(world, core), GITTE_CWD: world.home };
        yield* connect(world.state, { hostEnv });
        const task = yield* created(world, "Plan nowhere");
        const asked = yield* collie(
          world,
          ["task", "chat", task, "--workspace", "no-such-checkout"],
          hostEnv,
        );
        expect(asked.envelope.ok).toBe(false);
        expect(asked.envelope.error?.code).toBe("invalid_input");
        expect(asked.envelope.error?.message).toContain("no-such-checkout");
        yield* (yield* FileSystem.FileSystem).makeDirectory(`${world.home}/notes`);
        yield* (yield* FileSystem.FileSystem).makeDirectory(`${world.home}/repo/inner`, {
          recursive: true,
        });
        yield* git(`${world.home}/repo`, "init", "--quiet", "-b", "master");
        for (const named of ["notes", `${world.home}/repo/inner`, "", " "]) {
          const refused = yield* collie(
            world,
            ["task", "chat", task, "--workspace", named],
            hostEnv,
          );
          expect(refused.envelope.error?.code).toBe("invalid_input");
        }
        expect(yield* launchesFor(core, task)).toEqual([]);
      }),
    [],
  ));

test("the Task chat's prompt has it keep the plan with task_edit_spec in the ticket form the Task spec is read in", () =>
  proves(
    "collie-task-chat-prompt-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const task = yield* created(world, "Plan in the spec");
        yield* chatOf(world, task, "chat-1");
        const [launch] = yield* launchesFor(core, task);
        const prompt = yield* fs.readFileString(
          flagOf(launch?.params?.argv ?? [], "--append-system-prompt-file"),
        );
        expect(prompt).toContain("task_edit_spec");
        expect(prompt).toContain("## Tickets");
        expect(prompt).toContain("**Repo:**");
        expect(prompt).toContain("**Domain:**");
        expect(prompt).toContain("[Collie Thread");
        expect(prompt).toContain("collie_reply");
        expect(prompt).not.toContain("collie_do deliver");

        const spec = [
          "# Refunds",
          "## Objective",
          "Refuse a replayed refund.",
          "## Done when",
          "A replay is refused.",
          "## Tickets",
          "### 01 Refuse a replay",
          "**Repo:** payments",
          "**Domain:** backend",
          "- [ ] A second refund with the same key is refused",
          "### 02 Say why",
          "**Repo:** web",
          "**Domain:** frontend",
          "**Blocked by:** 01",
          "- [ ] The refusal names the first refund",
          "",
        ];
        const door = yield* frontDoor(socketOf(world.state));
        yield* door.act({
          actions: [
            {
              kind: "task_edit_spec" as const,
              task,
              text: Arr.join(spec, "\n"),
              base_revision: 0,
            },
          ],
          request: "spec-1",
        });
        const read = yield* door.taskContext({ task });
        expect(
          Arr.map(ticketsInSpec(read?.current?.text ?? ""), (one) => ({
            id: one.id,
            repo: one.repo,
            criteria: one.criteria,
          })),
        ).toEqual([
          {
            id: "1",
            repo: "payments",
            criteria: ["A second refund with the same key is refused"],
          },
          {
            id: "2",
            repo: "web",
            criteria: ["The refusal names the first refund"],
          },
        ]);
      }),
    [],
  ));

test("collie task chat --workspace projects-root names the terminal, with the CLI as the actor", () =>
  proves(
    "collie-task-chat-cli-root-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = { ...hostEnvOf(world, core), GITTE_CWD: world.home };
        yield* connect(world.state, { hostEnv });
        const task = yield* created(world, "Plan from a shell");
        const asked = yield* collie(
          world,
          ["task", "chat", task, "--workspace", "projects-root", "--request-id", "cli-root"],
          hostEnv,
        );
        expect(asked.envelope.ok).toBe(true);
        const opened = yield* Schema.decodeUnknownEffect(Opened)(asked.envelope.data);
        const [launch] = yield* launchesFor(core, task);
        expect(launch?.params?.name).toBe(opened.terminal);
        expect(launch?.params?.cwd).toBe(world.home);
        const line = Option.getOrUndefined(
          Arr.findFirst(
            yield* auditOf(world.state),
            (one) => one.operation === "task_chat" && one.request === "cli-root:0",
          ),
        );
        expect(line?.actor.origin).toStartWith("cli");
        const reused = yield* collie(
          world,
          ["task", "chat", task, "--workspace", "no-such-checkout", "--request-id", "cli-root"],
          hostEnv,
        );
        expect(reused.envelope.error?.code).toBe("invalid_input");
      }),
    [],
  ));

test("a stalled fetch for one Task's planning checkout does not hold up another Task's chat", () =>
  proves(
    "collie-task-chat-stall-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hostEnv = { ...hostEnvOf(world, core), GITTE_CWD: world.home };
        const app = `${world.home}/app`;
        const stall = `${world.project}/../stall`;
        const reached = `${world.project}/../stall-reached`;
        yield* fs.writeFileString(stall, `#!/bin/sh\ntouch '${reached}'\nexec sleep 30\n`);
        yield* fs.chmod(stall, 0o755);
        yield* fs.makeDirectory(app, { recursive: true });
        yield* git(app, "init", "--quiet", "-b", "master");
        yield* git(app, "commit", "--quiet", "--allow-empty", "-m", "first");
        yield* git(app, "remote", "add", "origin", "ssh://nowhere.invalid/app.git");
        yield* git(app, "config", "core.sshCommand", stall);

        yield* connect(world.state, { hostEnv });
        const stalled = yield* created(world, "Plan behind a stalled remote");
        const other = yield* created(world, "Plan from the root meanwhile");
        yield* Effect.forkChild(chatOf(world, stalled, "chat-stalled", "app"));
        yield* until(
          () => fs.exists(reached),
          (seen) => seen,
        );
        const opened = yield* chatOf(world, other, "chat-other", "projects-root");
        expect(opened?.terminal).toBe(`${other}-chat`);
      }),
    [],
  ));

test("a planning checkout that fails after the board read its workspace leaves the ready Task without it", () =>
  proves(
    "collie-task-chat-rollback-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hostEnv = { ...hostEnvOf(world, core), GITTE_CWD: world.home };
        const app = `${world.home}/app`;
        const stall = `${world.project}/../stall`;
        const reached = `${world.project}/../stall-reached`;
        const release = `${world.project}/../stall-release`;
        yield* fs.writeFileString(
          stall,
          `#!/bin/sh\ntouch '${reached}'\nwhile [ ! -e '${release}' ]; do sleep 0.05; done\nexit 1\n`,
        );
        yield* fs.chmod(stall, 0o755);
        yield* fs.makeDirectory(app, { recursive: true });
        yield* git(app, "init", "--quiet", "-b", "master");
        yield* git(app, "commit", "--quiet", "--allow-empty", "-m", "first");
        yield* git(app, "remote", "add", "origin", "ssh://nowhere.invalid/app.git");
        yield* git(app, "config", "core.sshCommand", stall);

        yield* connect(world.state, { hostEnv });
        const task = yield* created(world, "Plan behind a failing remote");
        const door = yield* frontDoor(socketOf(world.state));
        yield* door.act({
          actions: [{ kind: "task_edit_spec" as const, task, text: "# Plan\n", base_revision: 0 }],
          request: `spec-${task}`,
        });
        const workspaceWhen = (wanted: (workspace: string | undefined) => boolean) =>
          until(
            () =>
              door.boardFresh().pipe(
                Effect.map((board) =>
                  board._tag === "Snapshot"
                    ? Arr.findFirst(board.tasks, (one) => one.id === task).pipe(
                        Option.flatMapNullishOr((one) => one.handOver),
                        Option.getOrUndefined,
                      )
                    : undefined,
                ),
                Effect.orDie,
              ),
            (read) => read?.revision === 1 && wanted(read.workspace),
          );
        const chat = yield* Effect.forkChild(chatOf(world, task, "chat-failing", "app"));
        yield* until(
          () => fs.exists(reached),
          (seen) => seen,
        );
        yield* workspaceWhen((workspace) => workspace === app);
        yield* fs.writeFileString(release, "");
        expect(yield* Fiber.join(chat)).toBeUndefined();
        expect(yield* planningSource(world.state, task)).toBeNull();
        expect(
          (yield* workspaceWhen((workspace) => workspace === undefined))?.workspace,
        ).toBeUndefined();
      }),
    [],
  ));

const agentOf = (world: World, runId: string) =>
  Effect.map(
    until(
      () => registeredAt(world.state),
      (entries) => Arr.some(entries, (entry) => entry.runId === runId),
    ),
    (registered) =>
      Option.getOrThrow(Arr.findFirst(registered, (entry) => entry.runId === runId)).agent,
  );

test("a Run in a Task is told to ask it with collie_ask, naming the Task chat's terminal only while one is live", () =>
  proves(
    "collie-task-chat-handoff-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const chatting = yield* created(world, "Build with a chat");
        const quiet = yield* created(world, "Build without one");
        const opened = yield* chatOf(world, chatting, "chat-1");
        const door = yield* frontDoor(socketOf(world.state));
        const promptOf = (task: string, request: string) =>
          Effect.gen(function* () {
            const { runId } = yield* door.start({
              project: world.project,
              id: "attended",
              request,
              input: { work: "identity" },
              task,
            });
            const path = `${world.state}/agents/${runId}/build.prompt.md`;
            yield* until(
              () => fs.exists(path),
              (seen) => seen,
            );
            return yield* fs.readFileString(path);
          });
        const told = yield* promptOf(chatting, "start-chatting");
        expect(told).toContain(`collie_ask {"to":"task"`);
        expect(told).not.toContain(`"kind":"task_chat"`);
        expect(told).toContain(opened?.terminal ?? "no terminal");
        const asIs = yield* promptOf(quiet, "start-quiet");
        expect(asIs).toContain(`collie_ask {"to":"task","question":`);
        expect(asIs).not.toContain("task_chat");
        expect(asIs).not.toContain("core terminal");
      }),
    ["attended.workflow.ts"],
  ));

test("an agent's task_chat with text is refused and pointed at collie_ask, and nothing is typed into the Task chat", () =>
  proves(
    "collie-task-chat-agent-text-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const task = yield* created(world, "Answer the builder");
        const opened = yield* chatOf(world, task, "board-chat");
        const start = yield* collie(
          world,
          ["run", "start", "attended", "--input", "work=identity"],
          hostEnv,
        );
        const { runId } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ runId: Schema.String }),
        )(start.envelope.data);
        const agent = yield* agentOf(world, runId);
        const question = "Should a replayed refund be refused or ignored?";
        const asked = yield* collie(
          world,
          [
            "tools",
            "call",
            "collie_do",
            "--input",
            stringifyJson({
              actions: [{ kind: "task_chat", task, text: question }],
              request_id: "agent-asks",
            }),
          ],
          { ...hostEnv, COLLIE_RUN: runId, COLLIE_AGENT: agent },
        );
        const { text } = yield* Schema.decodeUnknownEffect(Said)(asked.envelope.data);
        expect(text).toStartWith("task_chat: failed");
        expect(text).toContain('collie_ask {"to":"task"');
        expect(yield* sentTo(core, opened?.terminal ?? "no terminal")).toEqual([]);
        expect(yield* launchesFor(core, task)).toHaveLength(1);
      }),
    ["attended.workflow.ts"],
  ));

test("a chat and the Project Manager steer a Run, and neither the Manager nor a Run's agent types into a Task chat", () =>
  proves(
    "collie-steer-who-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const door = yield* frontDoor(socketOf(world.state));
        const [made] = yield* door.act({
          actions: [{ kind: "project_create" as const, name: "Core" }],
          request: "project-1",
        });
        const project = made?.project ?? "";
        const [filed] = yield* door.act({
          actions: [{ kind: "create_task" as const, instruction: "Answer the builder", project }],
          request: "task-1",
        });
        const task = filed?.task ?? "";
        const opened = yield* chatOf(world, task, "board-chat");
        const { runId } = yield* door.start({
          project: world.project,
          id: "attended",
          request: "start-1",
          input: { work: "identity" },
          task,
        });
        const agent = yield* agentOf(world, runId);
        const done = (env: Record<string, string>, action: Action, request: string) =>
          Effect.flatMap(
            collie(
              world,
              [
                "tools",
                "call",
                "collie_do",
                "--input",
                stringifyJson({ actions: [action], request_id: request }),
              ],
              { ...hostEnv, ...env },
            ),
            (out) =>
              Effect.map(Schema.decodeUnknownEffect(Said)(out.envelope.data), (said) => said.text),
          );
        const steer: Action = {
          kind: "deliver",
          run: runId,
          agent,
          text: "Keep going.",
          mode: "boundary",
        };
        const asAgent = { COLLIE_RUN: runId, COLLIE_AGENT: agent };
        const byAgent = yield* done(asAgent, steer, "agent-steers");
        expect(byAgent).toStartWith("deliver: failed");
        expect(byAgent).toContain('collie_ask {"to":"run:');
        const fromPane = yield* collie(
          world,
          ["run", "steer", runId, "Keep going.", "--operation", agent],
          { ...hostEnv, ...asAgent },
        );
        expect(fromPane.envelope.ok).toBe(false);
        expect(yield* done({ COLLIE_MANAGER: project }, steer, "manager-steers")).toContain(
          "deliver: applied",
        );
        const typed = yield* done(
          { COLLIE_MANAGER: project },
          { kind: "task_chat", task, text: "Split ticket 02." },
          "manager-types",
        );
        expect(typed).toStartWith("task_chat: failed");
        expect(typed).toContain('collie_ask {"to":"task"');
        expect(yield* sentTo(core, opened?.terminal ?? "no terminal")).toEqual([]);
        const fromChat = { ...steer, text: "The chat says: keep going." };
        expect(yield* done({}, fromChat, "chat-steers")).toContain("deliver: applied");
        const sent = Effect.map(coreCalls(core), (calls) =>
          Arr.filterMap(calls, (call) =>
            call.cmd === "terminal.send"
              ? Result.succeed(call.params?.text ?? "")
              : Result.failVoid,
          ),
        );
        expect(Arr.some(yield* sent, Str.includes("The chat says: keep going."))).toBe(true);
        expect(
          yield* done({}, { kind: "task_chat", task, text: "Split ticket 02." }, "chat-types"),
        ).not.toStartWith("task_chat: failed");
        expect(yield* sentTo(core, opened?.terminal ?? "no terminal")).toEqual([
          "Split ticket 02.",
        ]);
      }),
    ["attended.workflow.ts"],
  ));

test("collie task chat --text from a human sends the live Task chat the text alone", () =>
  proves(
    "collie-task-chat-human-text-",
    (world, core) =>
      Effect.gen(function* () {
        const hostEnv = hostEnvOf(world, core);
        yield* connect(world.state, { hostEnv });
        const task = yield* created(world, "Hear the human");
        const opened = yield* chatOf(world, task, "board-chat");
        const asked = yield* collie(
          world,
          ["task", "chat", task, "--text", "Split ticket 02 in two."],
          hostEnv,
        );
        expect(asked.envelope.ok).toBe(true);
        expect(yield* sentTo(core, opened?.terminal ?? "no terminal")).toEqual([
          "Split ticket 02 in two.",
        ]);
      }),
    [],
  ));

test("task_chat with text for a Task with no live chat launches one, waits out core's unavailable while it starts, then sends it the text", () =>
  proves(
    "collie-task-chat-cold-text-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const task = yield* created(world, "Start talking");
        core.refuseOnce("terminal.send", "unavailable", "the terminal is still starting");
        const door = yield* frontDoor(socketOf(world.state));
        const [done] = yield* door.act({
          actions: [{ kind: "task_chat" as const, task, text: "Where do refunds live?" }],
          request: "cold-text",
        });
        const terminal = done?.chat?.terminal ?? "no terminal";
        const calls = yield* coreCalls(core);
        const launched = Arr.findFirstIndex(calls, (call) => call.cmd === "terminal.run");
        const sent = Arr.findFirstIndex(
          calls,
          (call) => call.cmd === "terminal.send" && call.params?.terminal === terminal,
        );
        expect(done?.state).toBe("applied");
        expect(yield* launchesFor(core, task)).toHaveLength(1);
        expect(yield* sentTo(core, terminal)).toEqual([
          "Where do refunds live?",
          "Where do refunds live?",
        ]);
        expect(Option.getOrThrow(launched)).toBeLessThan(Option.getOrThrow(sent));
      }),
    [],
  ));
