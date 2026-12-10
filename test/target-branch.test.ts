import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { runEffect } from "./support/effect";
import { fakeForge, FORGE_HOST, PROJECT } from "./support/forge";
import type { ForgeModel } from "./support/forge";
import { chosenTargetOf, forgeTargetOf } from "../src/target-branch";

const MR = `https://${PROJECT.gitlab}/-/merge_requests/30`;

const model = (targetBranch: string) =>
  ({
    installed: true,
    loggedIn: [FORGE_HOST.gitlab],
    login: "me",
    mrs: [{ project: PROJECT.gitlab, iid: "30", state: "open", head: "1a2b3c4", targetBranch }],
  }) satisfies ForgeModel;

const chosen = (
  asked: { readonly onto: string | null; readonly mr: string | null },
  start: ForgeModel,
) => {
  const fake = fakeForge("gitlab", start);
  return chosenTargetOf(asked, (mr) => forgeTargetOf(mr, "/w", fake.run)).pipe(
    Effect.result,
    Effect.map((said) =>
      Result.isSuccess(said) ? said.success : `unreadable: ${said.failure.reason}`,
    ),
    Effect.provide(fake.layer),
  );
};

test("a Run's onto is its target branch, and without one its merge request's target is", () =>
  runEffect(
    Effect.gen(function* () {
      expect(yield* chosen({ onto: "shared/y", mr: MR }, model("shared/x"))).toBe("shared/y");
      expect(yield* chosen({ onto: null, mr: MR }, model("shared/x"))).toBe("shared/x");
      expect(yield* chosen({ onto: null, mr: null }, model("shared/x"))).toBeNull();
    }),
  ));

test("a merge request the forge cannot read leaves the target unreadable, never the default branch", () =>
  runEffect(
    Effect.gen(function* () {
      const said = yield* chosen({ onto: null, mr: MR }, { ...model("shared/x"), mrs: [] });
      expect(said).toStartWith("unreadable: ");
    }),
  ));
