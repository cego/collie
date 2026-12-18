import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { expect, test } from "bun:test";
import { isOwnRepository, leaksIn, refusal } from "../src/public-text";
import leaking from "./fixtures/public-text/mr-522-note-1839712.md" with { type: "text" };
import nit from "./fixtures/public-text/mr-522-note-1837798.md" with { type: "text" };
import important from "./fixtures/public-text/mr-522-note-1839274.md" with { type: "text" };
import chat from "../prompts/collie-chat.md" with { type: "text" };
import releaseOnGitlab from "../workflows/release.gitlab.md" with { type: "text" };
import releaseOnGithub from "../workflows/release.github.md" with { type: "text" };
import tuneUp from "../workflows/tune-up.md" with { type: "text" };
import { systemPrompt } from "../desktop/src/bun/session";

const phrases = (text: string) => Arr.map(leaksIn(text), (leak) => leak.phrase);

test("own-repository exemption matches canonical Collie and configured release overrides", () => {
  expect(isOwnRepository("github.com/cego/collie")).toBe(true);
  expect(isOwnRepository("gitlab.cego.dk/spilnu/frontend/monorepo")).toBe(false);
  expect(isOwnRepository(null)).toBe(false);
  expect(
    isOwnRepository(
      "gitlab.example.com/team/collie",
      "https://gitlab.example.com/team/collie/releases",
    ),
  ).toBe(true);
  expect(
    isOwnRepository("github.com/cego/collie", "https://gitlab.example.com/team/collie/releases"),
  ).toBe(true);
  expect(
    isOwnRepository(
      "gitlab.example.com/team/other",
      "https://gitlab.example.com/team/collie/releases",
    ),
  ).toBe(false);
});

test.each([
  ["Reviewed by Collie before merge.", "Collie"],
  ["This follows Collie's evidence rule.", "Collie"],
  ["Run collie verify --expect fail on it.", "collie verify"],
  ["Run collie --json verify -- bun test.", "collie --json verify"],
  ["Run collie  verify -- bun test.", "collie  verify"],
  ["Run collie\tworkflow list.", "collie\tworkflow"],
  ["collie --workspace 'my work' --json run list", "collie --workspace 'my work' --json run"],
  ["collie --machine=laptop workflow list", "collie --machine=laptop workflow"],
  ["Run collie --log-level error verify -- bun test.", "collie --log-level error verify"],
  ["Run collie --log-level=debug run list.", "collie --log-level=debug run"],
  ["Run collie -v --log-level warn workflow list.", "collie -v --log-level warn workflow"],
  ["Start it with collie run start review.", "collie run"],
  ["See run-67a6e669 for the record.", "run-67a6e669"],
  ["Built by run-71558ed9.implement.implement-. last night.", "run-71558ed9.implement.implement-."],
  ["This Run records no failing execution.", "This Run"],
  ["Nothing in this Run proves it.", "this Run"],
  ["It was recorded by the Run before merge.", "the Run"],
  ["A Run would have caught it.", "A Run"],
  ["These are comment Tautologies.", "Tautologies"],
  ["The test is tautological.", "tautological"],
  ["The review-step rule requires it.", "review-step"],
  ["Failing-first evidence is missing.", "Failing-first"],
  ["Not settled by the run: the cache size.", "Not settled by the run"],
  ["The size is assumed in 01-the-cache.md.", "assumed in 01-"],
  ["See 02-a-review-posts-its-public-rendering.md.", "02-a-review-posts-its-public-rendering.md"],
  ["Its log is in /home/mk/.local/state/herdr/plugins/cego.collie/runs/x.", "/herdr/plugins/"],
  ["The checks live in .collie/verify.json.", ".collie/"],
  ["Posted by Collie's Run r1 on vm-mk.", "Posted by Collie"],
  ["Run collie project list to check it.", "collie project"],
  ["Inspect routes with collie routing.", "collie routing"],
  ["Trigger it using collie act post.", "collie act"],
  ["Fetch logs with collie artefacts list.", "collie artefacts"],
  ["<!-- Reviewed by Collie in run-0036fe24 -->", "Collie"],
  ["<!-- Reviewed by Collie in run-0036fe24 -->", "run-0036fe24"],
  ["<!-- collie:run-0036fe24 extra Collie note -->", "run-0036fe24"],
  ["<!-- collie:run-0036fe24 round 1 at deadbeef by mk; collie verify -->", "collie verify"],
])("%p is refused for %p", (sentence, phrase) => {
  expect(phrases(sentence)).toContain(phrase);
  expect(refusal(leaksIn(sentence))).toContain(`"${phrase}"`);
});

test("the !522 note is refused for each phrase that named Collie's process", () => {
  expect(phrases(leaking)).toEqual(
    expect.arrayContaining([
      "Failing-first",
      "this Run",
      "review-step",
      "collie verify",
      "Tautologies",
    ]),
  );
});

test("a colleague's review notes pass unchanged", () => {
  expect(leaksIn(nit)).toEqual([]);
  expect(leaksIn(important)).toEqual([]);
});

test.each([
  "The next step is to reset the cooldown.",
  "The user agent header is missing.",
  "The card component keeps its own state.",
  "Run the tests again once the fix lands.",
  "The run took four minutes.",
  "The collie is a herding dog.",
  "<!-- collie:run-0036fe24 -->",
  "<!-- collie:run-0036fe24.release -->",
  "Review at deadbeef\n\nLooks good.\n\n<!-- collie:run-0036fe24 round 1 at deadbeef by mk -->",
  "Follow-up task.\n\n<!-- collie:external-1a2b3c4d -->",
  "Tracked issue.\n\n<!-- collie-finding: stale-lock-run-0036fe24 -->",
  "Reply body.\n\n<!-- collie-op:run-0036fe24 -->",
])("%p passes", (sentence) => {
  expect(leaksIn(sentence)).toEqual([]);
});

test("each leak is given once, with why it leaks", () => {
  const leaks = leaksIn("Ask this Run, then this Run again.");
  expect(Arr.map(leaks, (leak) => leak.phrase)).toEqual(["this Run"]);
  for (const leak of leaks) {
    expect(leak.reason).not.toBe("");
  }
});

test.each([
  ["chat", chat],
  ["Desktop's chat", systemPrompt("laptop", undefined)],
  ["release's answers on GitLab", releaseOnGitlab],
  ["release's answers on GitHub", releaseOnGithub],
  ["tune-up's Linear issue", tuneUp],
])("%s states the Public text contract for what Collie does not carry", (_, prompt) => {
  expect(pipe(prompt, Str.replaceAll(/\s+/g, " "))).toContain(
    "Public text is what goes outside Collie in the human's name: a merge request note or reply, an issue or comment in another repository, a Slack message, a Linear issue. Write it as the human would for that repository's readers. It never names Collie, a Run, a step, an agent, a card or a `collie` command, and never holds anyone to a rule only Collie's process has.",
  );
});
