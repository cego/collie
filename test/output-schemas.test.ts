import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Schema, flow, Result } from "effect";
import {
  CriterionSchema,
  FixOutputSchema,
  MrOutputSchema,
  PlanOutputSchema,
  PublicReassessmentSchema,
  PublicSynthesisSchema,
  ReviewOutputSchema,
  ReassessmentSchema,
  SynthesisSchema,
  afterMergeAnswers,
  parseFixOutput,
  parseReviewOutput,
  parseSynthesis,
  renderPublicReview,
  unmetCriteria,
} from "../src/output";
import type { Parsed } from "../src/output";
import { YamlValueJsonSchema } from "../src/yaml";
import { jsonSchemaFor } from "../src/sdk";
import { stringifyJson } from "../src/json";
import { AnswerSchema, PublicAnswerSchema } from "../src/review-wait";
import { Answered, PublicAnswered } from "../workflows/release.workflow";

type Readable = Schema.Codec<unknown, unknown, never, never>;

const accepts = (schema: Readable, text: string) =>
  Schema.decodeExit(schema)(flow(Schema.decodeResult(YamlValueJsonSchema), Result.getOrThrow)(text))
    ._tag === "Success";

test("a reassessment accepts only one status per supplied id and no other output", () => {
  const decode = Schema.decodeUnknownResult(ReassessmentSchema(["F1", "F2"]));
  const first = { id: "F1", status: "open", reason: "The guard is missing." };
  const second = { id: "F2", status: "fixed", reason: "The handle now closes." };
  expect(decode({ findings: [first, second] })._tag).toBe("Success");
  for (const output of [
    { findings: [first, { ...second, id: "F3" }] },
    { findings: [first, first] },
    { findings: [first] },
    { findings: [first, { ...second, status: "dropped" }] },
    { findings: [first, { ...second, reason: " " }] },
    { findings: [first, second], verdict: "clean" },
    { findings: [{ ...first, severity: "minor" }, second] },
  ]) {
    expect(decode(output)._tag).toBe("Failure");
  }
});

test("PublicReassessmentSchema rejects Collie leaks in reason while allowing Run-scoped ids and clean text", () => {
  const ids = ["run-0036fe24-F1", "run-0036fe24-F2"];
  const decodePublic = Schema.decodeUnknownResult(PublicReassessmentSchema(ids));
  const decodeInternal = Schema.decodeUnknownResult(ReassessmentSchema(ids));
  const clean = {
    findings: [
      { id: "run-0036fe24-F1", status: "fixed", reason: "The null guard now rejects empty input." },
      {
        id: "run-0036fe24-F2",
        status: "disputed",
        reason: "The caller already closes the handle.",
      },
    ],
  };
  expect(decodePublic(clean)._tag).toBe("Success");

  for (const reason of [
    "Confirmed in run-0036fe24 after pushing.",
    "Collie's review-step requires a test here.",
    "Run collie verify before merging.",
  ]) {
    const leaking = {
      findings: [{ id: "run-0036fe24-F1", status: "open", reason }, clean.findings[1]!],
    };
    const refused = decodePublic(leaking);
    expect(refused._tag).toBe("Failure");
    if (refused._tag === "Failure") {
      expect(refused.failure.message).toContain("this text names Collie or its process");
    }
    expect(decodeInternal(leaking)._tag).toBe("Success");
  }
});

test("PublicAnswerSchema and PublicAnswered reject Collie leaks in note while allowing clean repository-audience text", () => {
  const cleanAnswer = {
    id: "47",
    answer: "fixed" as const,
    commit: "deadbeef",
    note: "Renamed the helper to match the module's naming convention.",
  };
  expect(Schema.decodeUnknownResult(PublicAnswerSchema)(cleanAnswer)._tag).toBe("Success");
  expect(
    Schema.decodeUnknownResult(PublicAnswered)({ verdict: "clean", answers: [cleanAnswer] })._tag,
  ).toBe("Success");

  for (const note of [
    "Fixed in run-0036fe24 as requested.",
    "Verified with collie verify on the branch.",
    "Collie's review-step rule keeps this name.",
  ]) {
    const leakingAnswer = { ...cleanAnswer, note };
    const refusedAnswer = Schema.decodeUnknownResult(PublicAnswerSchema)(leakingAnswer);
    expect(refusedAnswer._tag).toBe("Failure");
    if (refusedAnswer._tag === "Failure") {
      expect(refusedAnswer.failure.message).toContain("this text names Collie or its process");
    }
    const refusedBatch = Schema.decodeUnknownResult(PublicAnswered)({
      verdict: "clean",
      answers: [leakingAnswer],
    });
    expect(refusedBatch._tag).toBe("Failure");
    expect(Schema.decodeUnknownResult(AnswerSchema)(leakingAnswer)._tag).toBe("Success");
    expect(
      Schema.decodeUnknownResult(Answered)({ verdict: "clean", answers: [leakingAnswer] })._tag,
    ).toBe("Success");
  }
});

const agree = <T>(
  schema: Readable,
  parse: (text: string) => Parsed<T>,
  cases: ReadonlyArray<string>,
) => {
  for (const text of cases) {
    expect([text, accepts(schema, text)]).toEqual([text, parse(text).ok]);
  }
};

const REVIEWS = [
  `{"verdict": "clean"}`,
  `{"verdict": "clean", "findings": [], "disputed": []}`,
  `{"verdict": "clean", "findings": null, "disputed": null}`,
  `{"verdict": "findings", "findings": [{"file": "a.ts", "line": 3, "severity": "major", "title": "leak", "detail": "d"}]}`,
  `{"verdict": "findings", "findings": [{"severity": "nit", "title": "vocabulary"}]}`,
  `{"verdict": "findings", "findings": [{"severity": "major", "title": "t", "rebuttal": "answered"}]}`,
  `{"verdict": "clean", "disputed": [{"severity": "minor", "title": "t", "reason": "why"}]}`,
  `{"verdict": "clean", "summary": "extra keys are not an error"}`,
  `{"verdict": "ok"}`,
  `{"verdict": "findings", "findings": []}`,
  `{"verdict": "clean", "findings": {}}`,
  `{"verdict": "clean", "findings": [{"severity": "major"}]}`,
  `{"verdict": "clean", "findings": [{"title": "t"}]}`,
  `{"verdict": "clean", "findings": [{"title": "  ", "severity": "major"}]}`,
  `{"verdict": "clean", "disputed": [{"title": "t"}]}`,
  `[]`,
];

test("a review decodes the finding ledger and names an invalid status", () => {
  const findings = Arr.map(["open", "fixed", "disputed", "obsolete"], (status, index) => ({
    id: `F${index + 1}`,
    status,
    head: "abc123",
    note: "Review by Collie for @tester · r1 round 1 at abc123",
    severity: "major",
    title: "guard the input",
  }));
  const output = { verdict: "findings", findings };
  expect(Result.getOrThrow(Schema.decodeUnknownResult(ReviewOutputSchema)(output))).toMatchObject({
    findings,
  });
  expect(parseReviewOutput(stringifyJson(output), "review.json")).toMatchObject({
    ok: true,
    value: { findings },
  });
  const invalid = { ...output, findings: [{ ...findings[0], status: "ignored" }] };
  const decoded = Schema.decodeUnknownResult(ReviewOutputSchema)(invalid);
  expect(decoded._tag).toBe("Failure");
  if (decoded._tag === "Failure") {
    expect(String(decoded.failure)).toContain("status");
  }
  const parsed = parseReviewOutput(stringifyJson(invalid), "review.json");
  expect(parsed.ok).toBe(false);
  if (!parsed.ok) {
    expect(parsed.error).toContain("findings[0].status");
  }
});

const SYNTHESES = [
  `{"verdict": "clean", "summary": "s"}`,
  `{"verdict": "findings", "summary": "Adds a flag. It exits wrong.",
    "findings": [{"file": "cli.js", "line": 4, "severity": "blocker", "title": "exit code"}],
    "dropped": [{"file": "pkg.json", "severity": "minor", "title": "no engines field",
                 "reason": "packaging is out of scope"}]}`,
  `{"verdict": "clean", "summary": "s", "fixed": [{"title": "t", "file": "a.ts", "note": "n"}]}`,
  `{"verdict": "ok", "summary": "s"}`,
  `{"verdict": "clean"}`,
  `{"verdict": "clean", "summary": "  "}`,
  `{"verdict": "clean", "summary": "s", "dropped": [{"title": "t"}]}`,
  `{"verdict": "clean", "summary": "s", "dropped": [{"title": "t", "severity": "minor"}]}`,
  `{"verdict": "clean", "summary": "s", "fixed": [{"note": "n"}]}`,
];

const FIXES = [
  `{"verdict": "clean"}`,
  `{"verdict": "clean", "fixed": [{"title": "t"}], "checks": [{"name": "bun test"}]}`,
  `{"verdict": "clean", "checks": [{"name": "bun test", "note": "on the branch"}]}`,
  `{"verdict": "findings", "findings": [{"severity": "major", "title": "t"}]}`,
  `{"verdict": "findings", "findings": []}`,
  `{"verdict": "clean", "checks": [{}]}`,
  `{"verdict": "clean", "checks": [{"name": "  "}]}`,
];

test("a review reads the same through the shared schema and the parser", () => {
  agree(ReviewOutputSchema, (text) => parseReviewOutput(text, "review.json"), REVIEWS);
});

test("a synthesis reads the same through the shared schema and the parser", () => {
  agree(SynthesisSchema, (text) => parseSynthesis(text, "synthesized.json"), SYNTHESES);
});

test("a synthesis keeps its public summary and the internal finding classification", () => {
  const output = {
    verdict: "findings",
    summary: "This Run has no failing-first evidence.",
    public_summary: "Updates profile verification. No runtime regression was found.",
    findings: [{ severity: "major", title: "Record failing-first evidence", internal: true }],
  };
  expect(
    flow(Schema.decodeUnknownResult(SynthesisSchema), Result.getOrThrow)(output),
  ).toMatchObject(output);
  expect(parseSynthesis(stringifyJson(output), "synthesized.json")).toMatchObject({
    ok: true,
    value: output,
  });
});

test("a merge request's synthesis is refused for wording its note would be refused for", () => {
  const output = {
    verdict: "findings",
    summary: "This Run has no failing-first evidence.",
    public_summary: "Adds per-attempt tracking.",
    findings: [
      { severity: "minor", title: "Trim comments", detail: "A tautology: they restate the code." },
      { severity: "major", title: "Record failing-first evidence", internal: true },
    ],
  };
  const refused = Schema.decodeUnknownResult(PublicSynthesisSchema)(output);
  if (refused._tag === "Success") {
    throw new Error("a tautology in a public finding was accepted");
  }
  expect(refused.failure.message).toContain('"tautology" is Collie\'s review vocabulary');
  expect(refused.failure.message).not.toContain("failing-first");
  const reworded = {
    ...output,
    findings: [{ ...output.findings[0]!, detail: "They restate the code." }, output.findings[1]!],
  };
  expect(Schema.decodeUnknownResult(PublicSynthesisSchema)(reworded)._tag).toBe("Success");
  expect(Schema.decodeUnknownResult(SynthesisSchema)(output)._tag).toBe("Success");
});

test("PublicSynthesisSchema accepts Run-scoped ledger finding ids on Round 2+ while rejecting Run ids in prose fields", () => {
  const clean = {
    verdict: "findings",
    summary: "Round 2 summary mentioning run-0036fe24 internally.",
    public_summary: "One finding remains open.",
    findings: [
      {
        id: "run-0036fe24-F1",
        status: "open",
        severity: "major",
        file: "src/a.ts",
        title: "Guard null response",
        detail: "The response body can be null on 204.",
        rebuttal: "The caller still dereferences body.id.",
        reason: "Observed on empty payload.",
      },
    ],
  };
  expect(Schema.decodeUnknownResult(PublicSynthesisSchema)(clean)._tag).toBe("Success");

  for (const leaking of [
    { ...clean, public_summary: "See run-0036fe24 for context." },
    {
      ...clean,
      findings: [{ ...clean.findings[0]!, title: "Fix regression from run-0036fe24" }],
    },
    {
      ...clean,
      findings: [{ ...clean.findings[0]!, detail: "Caught in run-0036fe24." }],
    },
    {
      ...clean,
      findings: [{ ...clean.findings[0]!, rebuttal: "Still reproduces in run-0036fe24." }],
    },
    {
      ...clean,
      findings: [{ ...clean.findings[0]!, reason: "Re-checked by run-0036fe24." }],
    },
  ]) {
    const result = Schema.decodeUnknownResult(PublicSynthesisSchema)(leaking);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure.message).toContain('"run-0036fe24" is a Run id');
    }
  }
});

test("public summary and internal classification reject malformed values", () => {
  for (const extra of ['"public_summary": "  "', '"public_summary": null']) {
    const text = `{"verdict": "clean", "summary": "s", ${extra}}`;
    expect(accepts(SynthesisSchema, text)).toBe(false);
    expect(parseSynthesis(text, "synthesized.json").ok).toBe(false);
  }
  const text = `{"verdict": "findings", "summary": "s", "findings": [{"severity": "major", "title": "t", "internal": "true"}]}`;
  expect(accepts(ReviewOutputSchema, text)).toBe(false);
  expect(accepts(SynthesisSchema, text)).toBe(false);
  expect(parseReviewOutput(text, "review.json").ok).toBe(false);
  expect(parseSynthesis(text, "synthesized.json").ok).toBe(false);
});

test("an older synthesis uses its summary and unmarked findings in the public rendering", () => {
  const output = {
    verdict: "findings",
    summary: "Adds a version flag. It exits with an error.",
    findings: [{ severity: "major", title: "Exit zero on success" }],
  };
  const decoded = flow(Schema.decodeUnknownResult(SynthesisSchema), Result.getOrThrow)(output);
  const parsed = parseSynthesis(stringifyJson(output), "synthesized.json");
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  expect(decoded).toEqual(parsed.value);
  expect(renderPublicReview(decoded)).toBe(
    "Adds a version flag. It exits with an error.\n\n**Major**\n\n- Exit zero on success\n",
  );
});

test("a fix report reads the same through the shared schema and the parser", () => {
  agree(
    FixOutputSchema,
    (text) =>
      parseFixOutput(
        flow(Schema.decodeResult(YamlValueJsonSchema), Result.getOrThrow)(text),
        "fix.json",
      ),
    FIXES,
  );
});

test("a fixer is told its verdict counts only what it left unresolved; a reviewer is not", () => {
  expect(jsonSchemaFor(FixOutputSchema).document).toMatchObject({
    properties: {
      verdict: {
        description: expect.stringMatching(/unresolved.*"fixed".*"disputed".*"clean"/),
      },
    },
  });
  expect(jsonSchemaFor(ReviewOutputSchema).document).not.toHaveProperty([
    "properties",
    "verdict",
    "description",
  ]);
});

test("the optional judgement fields survive the schema, and the values come back whole", () => {
  const decoded = flow(
    Schema.decodeResult(ReviewOutputSchema),
    Result.getOrThrow,
  )({
    verdict: "findings",
    findings: [
      { file: "a.ts", line: 3, severity: "major", title: "leak", detail: "d", rebuttal: "r" },
      { severity: "nit", title: "no file, no line, no detail" },
    ],
  });
  expect(decoded).toEqual({
    verdict: "findings",
    findings: [
      { file: "a.ts", line: 3, severity: "major", title: "leak", detail: "d", rebuttal: "r" },
      { severity: "nit", title: "no file, no line, no detail" },
    ],
    disputed: [],
  });
});

test("the merge request and plan steps carry what a card reads, and no more", () => {
  expect(
    flow(
      Schema.decodeResult(MrOutputSchema),
      Result.getOrThrow,
    )({ pushed: false, note: "auto-merge is on" }),
  ).toEqual({ pushed: false, note: "auto-merge is on" });
  expect(
    flow(
      Schema.decodeResult(MrOutputSchema),
      Result.getOrThrow,
    )({ pushed: true, mr_url: "https://example/mr/1" }),
  ).toEqual({ pushed: true, mr_url: "https://example/mr/1" });
  // WARNING: pushed is never absent; a step silent on it has not reported whether a pipeline was started.
  expect(Schema.decodeUnknownExit(MrOutputSchema)({ mr_url: "u" })._tag).toBe("Failure");

  expect(
    flow(Schema.decodeResult(PlanOutputSchema), Result.getOrThrow)({ issues_dir: "plan/issues" }),
  ).toEqual({
    issues_dir: "plan/issues",
  });
  expect(Schema.decodeExit(PlanOutputSchema)({ issues_dir: " " })._tag).toBe("Failure");
});

test("each criterion is answered with how it is met, and one unanswered or unmet blocks", () => {
  const Built = Schema.Struct({ criteria: Schema.optionalKey(Schema.Array(CriterionSchema)) });
  expect(flow(Schema.decodeResult(Built), Result.getOrThrow)({})).toEqual({});
  expect(
    flow(
      Schema.decodeResult(Built),
      Result.getOrThrow,
    )({
      criteria: [{ criterion: "**A.** it does a", met: "test/a.test.ts" }],
    }),
  ).toEqual({ criteria: [{ criterion: "**A.** it does a", met: "test/a.test.ts" }] });
  expect(Schema.decodeExit(Built)({ criteria: [{ criterion: "a", met: " " }] })._tag).toBe(
    "Failure",
  );

  const criteria = [
    "**A.** It does `a`, with one entry per thing.",
    "**B.** It does b.",
    "**C.** It does c.",
  ];
  const unmet = unmetCriteria("05-x.md", criteria, [
    { criterion: "A. It does a, with one entry per thing", met: "test/a.test.ts" },
    { criterion: "**B.** It does b.", met: "Not met: b needs a service nobody has" },
  ]);
  expect(unmet).toEqual([
    {
      file: "05-x.md",
      severity: "blocker",
      title: "acceptance criterion not met: **B.** It does b.",
      detail: "Not met: b needs a service nobody has",
    },
    {
      file: "05-x.md",
      severity: "blocker",
      title: "acceptance criterion not answered: **C.** It does c.",
      detail: "The builder's Output says nothing of how this criterion is met.",
    },
  ]);
  expect(unmetCriteria("05-x.md", [], [])).toEqual([]);
  expect(
    Arr.map(
      unmetCriteria("05-x.md", criteria.slice(0, 1), [{ criterion: "A.", met: "t" }]),
      (one) => one.title,
    ),
  ).toEqual(["acceptance criterion not answered: **A.** It does `a`, with one entry per thing."]);
});

test("an answer to a criterion's earlier wording does not answer it once amended", () => {
  const answers = [{ criterion: "All six tests pass.", met: "one run of test/flake.test.ts" }];
  expect(unmetCriteria("01.md", ["All six tests pass."], answers)).toEqual([]);
  expect(
    Arr.map(
      unmetCriteria(
        "01.md",
        ["**All six tests pass.** Each passes twenty consecutive runs."],
        answers,
      ),
      (one) => one.title,
    ),
  ).toEqual([
    "acceptance criterion not answered: **All six tests pass.** Each passes twenty consecutive runs.",
  ]);
});

test("a criterion only a deploy can show is answered after merge, and neither blocks nor is lost", () => {
  const criteria = ["**A.** It does a.", "**B.** It does b.", "**C.** It does c."];
  const answers = [
    { criterion: "**A.** It does a.", met: "After merge: only the deploy shows it" },
    { criterion: "**B.** It does b.", met: "not met: b needs a service nobody has" },
  ];
  expect(Arr.map(unmetCriteria("05-x.md", criteria, answers), (one) => one.title)).toEqual([
    "acceptance criterion not met: **B.** It does b.",
    "acceptance criterion not answered: **C.** It does c.",
  ]);
  expect(afterMergeAnswers(criteria, answers)).toEqual([
    { criterion: "**A.** It does a.", met: "After merge: only the deploy shows it" },
  ]);
});
