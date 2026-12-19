import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect, FileSystem, Schema } from "effect";
import { frontDoor, socketOf } from "../src/host";
import { stringifyJson } from "../src/json";
import { stopHost } from "./support/host";
import { collie, proves } from "./support/world";

const Turn = Schema.Struct({ task: Schema.String, context: Schema.String });

test("collie chat --task opens a fresh claude in the Task's own checkout or a folder of its own, and keeps each message on the Task before giving its context", () =>
  proves(
    "collie-task-chat-cli-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* collie(world, ["board"]);
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const [made] = yield* door.act({
          actions: [{ kind: "create_task" as const, instruction: "Handle duplicate refunds" }],
          request: "create-1",
        });
        const task = made?.task ?? "";
        const bin = `${world.home}/bin`;
        const log = `${world.home}/claude.log`;
        yield* fs.makeDirectory(bin, { recursive: true });
        yield* fs.writeFileString(
          `${bin}/claude`,
          `#!/bin/sh\npwd -P > "${log}"\nprintf '%s\\n' "$@" >> "${log}"\n`,
        );
        yield* fs.chmod(`${bin}/claude`, 0o755);
        const PATH = `${bin}:${Bun.env.PATH ?? "/usr/bin:/bin"}`;
        const launched = Effect.gen(function* () {
          const opened = yield* collie(world, ["chat", "--task", task], { PATH });
          expect(opened.envelope.ok).toBe(true);
          const [cwd, ...args] = Str.split(Str.trim(yield* fs.readFileString(log)), "\n");
          const after = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
          return {
            cwd,
            session: after("--session-id"),
            settings: yield* fs.readFileString(after("--settings")),
            prompt: yield* fs.readFileString(after("--append-system-prompt-file")),
          };
        });

        const first = yield* launched;
        expect(first.cwd).toBe(`${world.state}/task-chats/${task}`);
        expect(first.settings).toContain(`chat task-turn --task ${task}`);
        expect(first.prompt).toContain('This is the chat of the Task "Handle duplicate refunds"');
        expect(first.prompt).toContain("No Run has started on this Task yet.");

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
        yield* collie(world, ["board"]);

        const second = yield* launched;
        expect(second.cwd).toBe(checkout);
        expect(second.session).not.toBe(first.session);

        const turn = yield* collie(
          world,
          ["chat", "task-turn", "--task", task],
          {},
          undefined,
          undefined,
          stringifyJson({ session_id: second.session, prompt: " keep the ledger row " }),
        );
        const said = yield* Schema.decodeUnknownEffect(Turn)(turn.envelope.data).pipe(Effect.orDie);
        expect(said.context).toContain('This is the chat of the Task "Handle duplicate refunds"');
        expect(said.context).toContain("Keeping their words as a Task note: posted");
        expect(said.context).toContain("keep the ledger row");
        const again = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const read = yield* again.taskContext({ task });
        expect(Arr.map(read?.activity.posts ?? [], (post) => post.text)).toContain(
          "keep the ledger row",
        );
      }),
    ["plain.workflow.ts"],
  ));

test("a Task chat turn that is an agent's Thread question or the host's reminder is not kept on the Task as the human's note", () =>
  proves(
    "collie-task-turn-agent-",
    (world) =>
      Effect.gen(function* () {
        yield* collie(world, ["board"]);
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const [made] = yield* door.act({
          actions: [{ kind: "create_task" as const, instruction: "Answer the builder" }],
          request: "create-1",
        });
        const task = made?.task ?? "";
        const turn = (prompt: string) =>
          collie(
            world,
            ["chat", "task-turn", "--task", task],
            {},
            undefined,
            undefined,
            stringifyJson({ session_id: "s", prompt }),
          );
        yield* turn(
          'From build-1 of run-abc on vm-1.\n[Collie Thread th-8 · turn 1] Where do refunds live? (Reply with collie_reply thread "th-8" or escalate with collie_escalate)',
        );
        yield* turn(
          '[Collie Thread th-8 · reminder] You went idle while owning unanswered Thread th-8 (turn 1). Answer with collie_reply thread "th-8" or escalate with collie_escalate.',
        );
        yield* turn("Refunds live in the ledger.");
        const read = yield* door.taskContext({ task });
        expect(Arr.map(read?.activity.posts ?? [], (post) => post.text)).toEqual([
          "Refunds live in the ledger.",
        ]);
      }),
    [],
  ));
