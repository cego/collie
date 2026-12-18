import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { expect, test } from "bun:test";
import {
  addDraft,
  clearSent,
  compose,
  editDraft,
  planAnchor,
  removeDraft,
} from "../review-comments";
import type { DiffAnchor, Draft } from "../review-comments";
import fixture from "../../../fixtures/review-drafts.json";

const plan: (id: string, file: string, quote: string, text: string) => Draft = (
  id,
  file,
  quote,
  text,
) => ({
  id,
  anchor: { _tag: "Plan", file, quote },
  text,
});

test("a selection that is empty or only whitespace is no anchor", () => {
  expect(planAnchor("SPEC.md", "")).toBeNull();
  expect(planAnchor("SPEC.md", " \n\t ")).toBeNull();
  expect(planAnchor("issues/01-a.md", "  the words  ")).toEqual({
    _tag: "Plan",
    file: "issues/01-a.md",
    quote: "  the words  ",
  });
});

test("drafts are added in order, edited and removed by id", () => {
  const one = plan("a", "SPEC.md", "x", "first");
  const two = plan("b", "SPEC.md", "y", "second");
  const drafts = addDraft(addDraft([], one), two);
  expect(Arr.map(drafts, (draft) => draft.id)).toEqual(["a", "b"]);
  expect(editDraft(drafts, "b", "sharper")[1]!.text).toBe("sharper");
  expect(removeDraft(drafts, "a")).toEqual([two]);
});

test("a send clears only the drafts it carried, as they were sent", () => {
  const drafts = [plan("a", "SPEC.md", "x", "1"), plan("b", "SPEC.md", "y", "2")];
  const meanwhile = plan("c", "SPEC.md", "z", "3");
  const edited = editDraft(drafts, "b", "2, sharper");
  expect(clearSent([...edited, meanwhile], drafts)).toEqual([edited[1]!, meanwhile]);
});

test("the message numbers each comment in the order written, with its place, quote and words", () => {
  const words = "Drop this.\n\n  Keep *that*, exactly as I typed it  ";
  expect(
    compose([
      plan("a", "SPEC.md", "The tab reads\nthe files again", "Is this true?"),
      plan("b", "issues/02-plan.md", "stamp", words),
    ]),
  ).toBe(
    Arr.join(
      [
        "2 review comments from the human in Desktop. Each names where it is, quotes what it is about, then says what they want.",
        "",
        "1. the plan's `SPEC.md`",
        "> The tab reads",
        "> the files again",
        "",
        "Is this true?",
        "",
        "2. the plan's `issues/02-plan.md`",
        "> stamp",
        "",
        words,
        "",
        "Revise the plan and tickets where these comments call for changes. Preserve the Run's scope and constraints. Leave its next-choice menu unanswered.",
      ],
      "\n",
    ),
  );
});

test("a plan revision instruction preserves exact comments and does not select an implementation choice", () => {
  const words = "  Start with DEV only.\nDo not lose this whitespace.  ";
  const message = compose([plan("p", "SPEC.md", "STAGE", words)]);
  expect(message).toContain(words);
  expect(message).toContain("Revise the plan and tickets");
  expect(message).toContain("Leave its next-choice menu unanswered.");
});

test("a source Run's ticket and a change's lines go as one message, naming each, and only the recipient's own plan is to be revised", () => {
  const ticket: Draft = {
    id: "t",
    anchor: planAnchor("issues/03-api.md", "Return 404 for a missing post", "run-plan-1")!,
    text: "Is this still the contract?",
  };
  const line: Draft = {
    id: "d",
    anchor: {
      _tag: "Diff",
      path: "src/api.ts",
      side: "deletions",
      first: 12,
      last: 13,
      lines: ["if (!post)", "  return 500"],
      of: { mr: "https://gitlab.example.com/group/api/-/merge_requests/42", head: "abc1234" },
    },
    text: "  This should be the 404 the ticket asks for.  ",
  };
  expect(compose([ticket, line])).toBe(
    Arr.join(
      [
        "2 review comments from the human in Desktop. Each names where it is, quotes what it is about, then says what they want.",
        "",
        "1. `issues/03-api.md` in the plan of Run run-plan-1",
        "> Return 404 for a missing post",
        "",
        "Is this still the contract?",
        "",
        "2. `src/api.ts:12-13` (as it was) in https://gitlab.example.com/group/api/-/merge_requests/42 at abc1234",
        "> if (!post)",
        ">   return 500",
        "",
        "  This should be the 404 the ticket asks for.  ",
      ],
      "\n",
    ),
  );
  const own = plan("o", "SPEC.md", "x", "y");
  expect(compose([ticket, own])).toContain("Revise the plan and tickets");
});

test("one comment is said as one", () => {
  expect(Str.split(compose([plan("a", "SPEC.md", "q", "c")]), "\n")[0]).toBe(
    "1 review comment from the human in Desktop. Each names where it is, quotes what it is about, then says what they want.",
  );
});

test("a long quote keeps its start and end, 300 characters in all", () => {
  const quote = `${pipe("a", Str.repeat(200))}${pipe("b", Str.repeat(200))}`;
  const said = Str.split(compose([plan("a", "SPEC.md", quote, "c")]), "\n")[3]!;
  expect(said).toBe(`> ${pipe("a", Str.repeat(150))}…${pipe("b", Str.repeat(149))}`);
  const short = pipe("c", Str.repeat(300));
  expect(Str.split(compose([plan("a", "SPEC.md", short, "c")]), "\n")[3]).toBe(`> ${short}`);
});

test("a diff draft is located by its path and lines, and by the side as it was for removed ones", () => {
  const diff = (id: string, anchor: Omit<DiffAnchor, "_tag" | "path">) => ({
    id,
    anchor: { _tag: "Diff" as const, path: "src/a.ts", ...anchor },
    text: id,
  });
  const said = compose([
    diff("one", { side: "additions", first: 21, last: 21, lines: ["inserted"] }),
    diff("many", {
      side: "additions",
      first: 20,
      last: 22,
      lines: ["twenty", "inserted", "again"],
    }),
    diff("was", { side: "deletions", first: 1, last: 2, lines: ["one", "two"] }),
    diff("was-one", { side: "deletions", first: 2, last: 2, lines: ["two"] }),
  ]);
  expect(Arr.filter(Str.split(said, "\n"), (line) => /^\d+\. /.test(line))).toEqual([
    "1. `src/a.ts:21`",
    "2. `src/a.ts:20-22`",
    "3. `src/a.ts:1-2` (as it was)",
    "4. `src/a.ts:2` (as it was)",
  ]);
  expect(said).toContain("> twenty\n> inserted\n> again");
});

// WARNING: the fixture is written in Draft's shape, as the board's Rust test reads it too.
const cases: ReadonlyArray<{
  readonly name: string;
  readonly many: boolean;
  readonly drafts: ReadonlyArray<Draft>;
  readonly composed: ReadonlyArray<string>;
}> = fixture as never;

for (const { name, many, drafts, composed } of cases) {
  test(`the shared fixture: ${name}`, () => {
    expect(compose(drafts, many)).toBe(Arr.join(composed, "\n"));
  });
}
