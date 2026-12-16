import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { managed, logOf } from "./manager-log.test-utils";
import { FakeBin } from "./support/bin";
import { forgeOnPath, serveForges } from "./support/forge";
import { until } from "./support/host";
import { proves, collieAtTerminal } from "./support/world";

const resultOf = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
test("the human sees which Release offer will run and its child inherits that human's Go", () =>
  proves(
    "collie-guided-release-",
    (world, core) =>
      Effect.gen(function* () {
        const bin = yield* FakeBin.make(`${world.home}/bin`);
        const gitlab = yield* forgeOnPath(bin, "gitlab", {
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "me",
          mrs: [
            {
              project: "gitlab.example.com/mk/project",
              iid: "7",
              state: "open",
              sourceBranch: "refunds",
              targetBranch: "main",
              head: "1234567890abcdef1234567890abcdef12345678",
            },
          ],
        });
        const COLLIE_FORGE_API = yield* serveForges(gitlab);
        yield* bin.restore();
        const { client, human, manager, project, task } = yield* managed(world, core, {
          PATH: `${bin.dir}:${Bun.env.PATH}`,
          COLLIE_FORGE_API,
        });
        const { runId } = yield* human.start({
          project: world.project,
          id: "release-offer",
          request: "parent",
          task,
          input: { mr: "https://gitlab.example.com/mk/project/-/merge_requests/7" },
        });
        yield* until(
          () => client.run({ runId }),
          (one) => one?.status.status === "complete",
        );
        const action = { kind: "take_offer", run: runId, offer: "release" };
        const [refused] = yield* manager.act({ actions: [action], request: "locked" });
        expect(refused?.state).toBe("skipped");
        const asked = yield* manager.propose({
          herd: null,
          interpretation: "All checks passed",
          actions: [],
          request: "ask",
          escalate: {
            task,
            question: "Ship the change?",
            options: [
              {
                id: "ship",
                title: "Ship",
                detail: "Merge and tag.",
                recommended: true,
                actions: [action],
              },
              { id: "wait", title: "Wait", detail: "Keep it open." },
            ],
          },
        });
        const escalation = (yield* logOf(human, project)).entries[0]?.escalation;
        const confirmed = yield* collieAtTerminal(world, [
          "confirm",
          escalation?.proposal ?? "",
          "--hash",
          escalation?.hash ?? "",
          "--option",
          "ship",
        ]);
        expect(confirmed.exit).toBe(0);
        const child = yield* until(
          () =>
            client
              .runs({ _tag: "task", task })
              .pipe(Effect.map((rows) => Arr.findFirst(rows, (row) => row.parent === runId))),
          (found) => found._tag === "Some" && found.value.status.status === "complete",
        );
        const status = child._tag === "Some" ? child.value.status : null;
        expect(yield* resultOf(status?.status === "complete" ? status.value : "")).toMatchObject({
          ship: "release",
          parent: runId,
          started: { door: "cli-tty" },
          mr: { _tag: "Read", source: "refunds", target: "main" },
        });
        expect(asked.human).toContain(runId);
        expect(asked.human).toContain("release");
      }),
    ["release-offer.workflow.ts"],
  ));
