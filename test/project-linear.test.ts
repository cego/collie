import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Stream } from "effect";
import { frontDoor, socketOf } from "../src/host";
import { openHost } from "./support/host";
import { answerLinear, standIn } from "./support/linear-standin";
import { proves } from "./support/world";

test("Payments links a Linear project and its chat reads the open backlog through the host; a relink keeps its Tasks, and the key is never said", () => {
  const linear = standIn();
  return proves(
    "collie-linear-",
    (world) =>
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.sync(() => Bun.serve({ port: 0, fetch: answerLinear(linear) })),
          (one) => Effect.promise(() => one.stop(true)),
        );
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${world.home}/.config/linear`, { recursive: true });
        yield* fs.writeFileString(
          `${world.home}/.config/linear/env`,
          `LINEAR_API_KEY=${linear.key}\nLINEAR_API_URL=http://127.0.0.1:${server.port}/graphql\n`,
        );
        // WARNING: started with the world's HOME, where its Linear key is; connect would give it this process's.
        yield* openHost(world.state);
        const door = yield* frontDoor(socketOf(world.state));
        const said: Array<string> = [];
        const act = (request: string, action: Parameters<typeof door.act>[0]["actions"][number]) =>
          door.act({ actions: [action], request }).pipe(
            Effect.map((done) => done[0]),
            Effect.tap((done) => Effect.sync(() => said.push(done?.note ?? ""))),
          );
        const made = yield* act("project-1", { kind: "project_create", name: "Payments" });
        const payments = made?.project ?? "";
        const queued = yield* act("task-1", {
          kind: "create_task",
          instruction: "Refund by bank transfer",
          project: payments,
        });
        const refunds = queued?.task ?? "";
        const backlog = (after?: string) =>
          door
            .read({
              tool: "collie_linear",
              input: after === undefined ? { project: payments } : { project: payments, after },
            })
            .pipe(Effect.tap((text) => Effect.sync(() => said.push(text))));

        expect(yield* backlog()).toContain("is linked to no Linear project");
        const linked = yield* act("link-1", {
          kind: "project_link_linear",
          project: payments,
          linear: "https://linear.app/cego/project/payments-v2-3f2a1b9c8d7e",
        });
        expect(linked).toMatchObject({ state: "applied" });
        expect(linked?.note).toContain('Linear project "Payments v2" in CEGO');
        for (const [request, kind] of [
          ["star-1", "project_star"],
          ["archive-1", "project_archive"],
          ["unstar-1", "project_unstar"],
          ["restore-1", "project_restore"],
        ] as const) {
          expect(yield* act(request, { kind, project: payments })).toMatchObject({
            state: "applied",
          });
        }

        const first = yield* backlog();
        expect(first).toContain("- PAY-1 Payments work 1 [Todo]");
        expect(first).not.toContain("PAY-52");
        const after = /"after":"([^"]+)"/.exec(first)?.[1] ?? "";
        expect(yield* backlog(after)).toContain("- PAY-51 Payments work 51");

        const elsewhere = yield* act("link-2", {
          kind: "project_link_linear",
          project: payments,
          linear: "https://linear.app/elsewhere/project/payments-v2-3f2a1b9c8d7e",
        });
        expect(elsewhere?.state).toBe("failed");
        expect(yield* backlog()).toContain('"Payments v2"');

        const relinked = yield* act("link-3", {
          kind: "project_link_linear",
          project: payments,
          linear: "9a8b7c6d5e4f",
        });
        expect(relinked?.note).toContain('it was "Payments v2"');
        expect(yield* backlog()).toContain("- PAY-60 Payments work 60 [Todo]");
        const board = Option.getOrUndefined(yield* Stream.runHead(door.board()));
        const card =
          board?._tag === "Snapshot"
            ? Arr.findFirst(board.tasks, (one) => one.id === refunds).pipe(Option.getOrUndefined)
            : undefined;
        expect(card?.projectId?.id).toBe(payments);

        linear.organization = { id: "org-other", name: "Other", urlKey: "other" };
        const moved = yield* backlog();
        expect(moved).toContain('"Other"');
        expect(moved).not.toContain("PAY-60");
        linear.organization = { id: "org-cego", name: "CEGO", urlKey: "cego" };

        const unlinked = yield* act("unlink-1", {
          kind: "project_unlink_linear",
          project: payments,
        });
        expect(unlinked?.state).toBe("applied");
        expect(yield* backlog()).toContain("is linked to no Linear project");

        expect(Arr.filter(said, Str.includes(linear.key))).toEqual([]);
        expect(Arr.filter(linear.seen, (one) => one.authorization !== linear.key)).toEqual([]);
      }),
    [],
  );
});
