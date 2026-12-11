import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { frontDoor, socketOf } from "../src/host";
import { openHost } from "./support/host";
import { answerLinear, standIn } from "./support/linear-standin";
import { proves, save } from "./support/world";

type Door = Effect.Success<ReturnType<typeof frontDoor>>;
const applied = (
  door: Door,
  request: string,
  action: Parameters<Door["act"]>[0]["actions"][number],
) =>
  door
    .act({ actions: [action], request })
    .pipe(
      Effect.flatMap(([one]) =>
        one?.state === "applied"
          ? Effect.succeed(one)
          : Effect.die(new Error(`${request} was not applied: ${one?.note ?? "no answer"}`)),
      ),
    );
const sources = (door: Door, project: string) =>
  Effect.map(door.projectDescriptionSources({ project }), (read) => read.sources);

test("a linked Project offers its Linear project's overview, or its short description, and says why when it cannot", () => {
  const linear = standIn();
  return proves(
    "collie-prefill-linear-",
    (world) =>
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.sync(() => Bun.serve({ port: 0, fetch: answerLinear(linear) })),
          (one) => Effect.promise(() => one.stop(true)),
        );
        const fs = yield* FileSystem.FileSystem;
        const keyFile = `${world.home}/.config/linear/env`;
        yield* fs.makeDirectory(`${world.home}/.config/linear`, { recursive: true });
        yield* fs.writeFileString(
          keyFile,
          `LINEAR_API_KEY=${linear.key}\nLINEAR_API_URL=http://127.0.0.1:${server.port}/graphql\n`,
        );
        yield* openHost(world.state);
        const door = yield* frontDoor(socketOf(world.state));
        yield* door.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        const payments = (yield* applied(door, "p-1", { kind: "project_create", name: "Payments" }))
          .project!;
        const refunds = (yield* applied(door, "p-2", { kind: "project_create", name: "Refunds" }))
          .project!;
        yield* applied(door, "link-1", {
          kind: "project_link_linear",
          project: payments,
          linear: "https://linear.app/cego/project/payments-v2-3f2a1b9c8d7e",
        });
        const overview = "# Payments v2\n\nOne ledger for every refund.";
        linear.projects[0]!.content = overview;
        linear.projects[0]!.description = "Refunds, settled once.";

        expect(yield* sources(door, payments)).toEqual([
          { kind: "linear", name: "Payments v2", source: "linear:Payments v2", text: overview },
        ]);
        const told = yield* door.read({
          tool: "collie_project",
          input: { project: payments, sources: true },
        });
        expect(told).toContain("One ledger for every refund.");

        linear.projects[0]!.content = "";
        expect(yield* sources(door, payments)).toEqual([
          {
            kind: "linear",
            name: "Payments v2",
            source: "linear:Payments v2",
            text: "Refunds, settled once.",
          },
        ]);

        expect(yield* sources(door, refunds)).toEqual([]);

        yield* fs.remove(keyFile);
        const [keyless] = yield* sources(door, payments);
        expect(keyless).not.toHaveProperty("text");
        expect(keyless?.reason).toContain("no Linear API key");
        expect((yield* door.projectAbout({ project: payments })).description).toBeUndefined();
      }),
    [],
  );
});

test("a Project offers README.md from its latest Run's checkout, and a description saved from it names it until the next save", () =>
  proves(
    "collie-prefill-readme-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const repo = `${world.home}/refunds-repo`;
        yield* save(`${repo}/.collie/workflows`, ["asks.workflow.ts"]);
        yield* fs.makeDirectory(repo, { recursive: true });
        const readme = "# Refunds\n\nSettles each refund once.";
        yield* fs.writeFileString(`${repo}/README.md`, readme);
        yield* openHost(world.state);
        const door = yield* frontDoor(socketOf(world.state));
        yield* door.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        const project = (yield* applied(door, "p-1", { kind: "project_create", name: "Refunds" }))
          .project!;
        const task = (yield* applied(door, "t-1", {
          kind: "create_task",
          instruction: "Settle a refund once",
          project,
        })).task!;
        expect(yield* sources(door, project)).toEqual([]);

        yield* applied(door, "start-1", {
          kind: "start",
          workflow: "asks",
          task,
          inputs: { workspace: repo, goal: "say it" },
        });
        const offered = {
          kind: "readme" as const,
          name: "refunds-repo",
          source: "readme:refunds-repo",
          text: readme,
        };
        expect(yield* sources(door, project)).toEqual([offered]);
        expect((yield* door.projectAbout({ project })).description).toBeUndefined();

        yield* applied(door, "d-1", {
          kind: "project_describe",
          project,
          text: readme,
          base: 0,
          source: offered.source,
        });
        expect((yield* door.projectAbout({ project })).description).toMatchObject({
          text: readme,
          source: "readme:refunds-repo",
        });
        yield* applied(door, "d-2", { kind: "project_describe", project, text: "Mine.", base: 1 });
        expect((yield* door.projectAbout({ project })).description).not.toHaveProperty("source");
      }),
    [],
  ));
