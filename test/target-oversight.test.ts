import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect } from "effect";
import { mrId } from "../src/board-model";
import { Registry } from "../src/engine";
import { MergeRequests } from "../src/merge-requests";
import { Oversight } from "../src/oversight";
import { fastForward, runEffect } from "./support/effect";
import { FORGE_HOST, PROJECT } from "./support/forge";
import { Rig } from "./support/recorder";
import { PREVIOUS_MR, SHARED, repo } from "./support/target-branch.fixture";
import { ROOT, until, watching } from "./support/watching";

test("a checkpoint on a Run with a merge request reads its target from the saved forge reading, never the forge", () =>
  runEffect(
    fastForward(
      Effect.gen(function* () {
        const rig = yield* Rig.scoped();
        const host = watching(rig, undefined, {}, false, "20 millis");
        yield* rig.startCore();
        yield* repo(rig);
        const forge = yield* host.gitlab({
          installed: true,
          loggedIn: [FORGE_HOST.gitlab],
          login: "tester",
          mrs: [
            {
              project: PROJECT.gitlab,
              iid: "10",
              state: "open",
              head: "abc123",
              targetBranch: SHARED,
            },
          ],
        });
        const details = () =>
          Arr.filter(forge.requests(), (one) => Str.includes("/merge_requests/10")(one.url)).length;
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const registry = yield* Registry;
            yield* registry.load(`${ROOT}test/fixtures/workflows/targets.workflow.ts`);
            const { runId } = yield* (yield* host.door).start({
              id: "targets",
              project: rig.projectDir,
              request: "start",
              input: { note: "replay" },
            });
            yield* until(
              () => registry.view(runId),
              (view) => Arr.some(view?.waiting ?? [], (one) => one.name === "start-child"),
              120,
            );
            yield* registry.mergeRequest(runId, PREVIOUS_MR);
            const oversight = yield* Oversight;
            const checkpoint = oversight.card(runId, { kind: "slice", step: "build", claims: [] });
            yield* checkpoint;
            const unread = details();
            expect(unread).toBeGreaterThan(0);
            yield* MergeRequests.use((requests) =>
              requests.merge(
                new Map([
                  [
                    mrId(PREVIOUS_MR)!,
                    { target: SHARED, checks: { state: "unknown" }, read: "2026-12-09T12:00:00Z" },
                  ],
                ]),
              ),
            );
            yield* checkpoint;
            yield* oversight.drift(runId, "build", "none");
            expect(details()).toBe(unread);
          }),
        );
      }),
      100,
    ),
  ));
