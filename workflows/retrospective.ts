import * as Num from "effect/Number";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import { DateTime, Schema } from "effect";

export const CATEGORIES = [
  "navigation",
  "automated-checks",
  "coding-standards",
  "agents-md",
  "tool-economy",
  "no-ops",
  "information-access",
  "defect",
] as const;

export const MAX_FINDINGS = 10;
export const RECURRING_PROMOTION_RUNS = 2;

const Key = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));

export const Finding = Schema.Struct({
  key: Key.annotate({ description: "kebab-case; the same problem keeps the same key every day" }),
  category: Schema.Literals(CATEGORIES),
  title: Schema.String,
  body: Schema.String,
  severity: Schema.Literals(["high", "medium", "low"]),
  runs: Schema.Array(Schema.String).annotate({ description: "the window's Run ids that show it" }),
  records: Schema.Array(Schema.String).annotate({
    description: "the record files that show it, as paths",
  }),
  issue: Schema.NullOr(Schema.Int).annotate({
    description: "the number of the open issue it matches, or null",
  }),
  rule: Schema.optionalKey(Schema.Literals(["mechanical", "judgement"])).annotate({
    description: "coding-standards only: a deterministic check, or the reviewer's standards",
  }),
});
export type Finding = typeof Finding.Type;

export const Improvement = Schema.Struct({
  name: Key.annotate({ description: "kebab-case; names the plan it starts" }),
  keys: Schema.Array(Key).annotate({
    description: "the new or recurring unowned open findings it fixes together",
  }),
  why: Schema.String.annotate({ description: "why one change should fix them together" }),
});
export type Improvement = typeof Improvement.Type;

export const LeftOut = Schema.Struct({ what: Schema.String, why: Schema.String });
export type LeftOut = typeof LeftOut.Type;

export const Triage = Schema.Struct({
  findings: Schema.Array(Finding)
    .check(Schema.isMaxLength(MAX_FINDINGS))
    .annotate({ description: `at most ${MAX_FINDINGS}, most severe first` }),
  improvements: Schema.Array(Improvement),
  left_out: Schema.Array(LeftOut),
});
export type Triage = typeof Triage.Type;

export interface OpenIssue {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly keys: ReadonlyArray<string>;
  readonly assignees?: ReadonlyArray<string>;
}

const MARKER = /<!-- collie-finding: ([a-z0-9-]+) -->/g;

export const markerOf = (key: string) => `<!-- collie-finding: ${key} -->`;

export const keysIn = (body: string) =>
  Arr.map([...pipe(body, Str.matchAll(MARKER))], (match) => match[1] ?? "");

export const targetOf = (finding: Finding, open: ReadonlyArray<OpenIssue>) =>
  Option.getOrUndefined(Arr.findFirst(open, (one) => one.number === finding.issue)) ??
  Option.getOrUndefined(Arr.findFirst(open, (one) => one.keys.includes(finding.key))) ??
  null;

export interface ClosedIssue extends OpenIssue {
  readonly closedAt: string;
}

export interface Release {
  readonly tag: string;
  readonly at: string;
}

export interface Underway {
  readonly by: string;
  readonly keys: ReadonlyArray<string>;
  readonly issues: ReadonlyArray<number>;
}

export interface Matching {
  readonly closed: ReadonlyArray<ClosedIssue>;
  // WARNING: newest first; releaseAfter finds the first release after a close by it.
  readonly releases: ReadonlyArray<Release>;
  readonly underway: ReadonlyArray<Underway>;
}

const NOTHING_MATCHED: Matching = { closed: [], releases: [], underway: [] };

const msOf = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

const ISSUE_REF = /(?<!&)#([1-9]\d*)(?!\w)/g;

export const issueNumbersIn = (text: string) => [
  ...new Set(Arr.map([...pipe(text, Str.matchAll(ISSUE_REF))], (match) => Number(match[1]))),
];

export const namedIn = (
  text: string,
  keys: ReadonlyArray<string>,
  issues: ReadonlyArray<number>,
) => ({
  keys: Arr.filter(keys, (key) => new RegExp(`(^|[^a-z0-9-])${key}($|[^a-z0-9-])`).test(text)),
  issues: Arr.filter(issues, (number) => new RegExp(`#${number}(?!\\d)`).test(text)),
});

const closedFor = (finding: Finding, closed: ReadonlyArray<ClosedIssue>) =>
  Option.getOrUndefined(Arr.findFirst(closed, (one) => one.number === finding.issue)) ??
  Option.getOrUndefined(Arr.findFirst(closed, (one) => one.keys.includes(finding.key)));

const releaseAfter = (releases: ReadonlyArray<Release>, at: string) =>
  Option.getOrNull(Arr.findLast(releases, (one) => msOf(one.at) >= msOf(at)));

const underwayFor = (finding: Finding, open: ReadonlyArray<OpenIssue>, matching: Matching) => {
  const numbers = new Set(
    Arr.filter(
      [finding.issue, targetOf(finding, open)?.number ?? null],
      (one): one is number => one !== null,
    ),
  );
  return Arr.findFirst(
    matching.underway,
    (one) => one.keys.includes(finding.key) || Arr.some(one.issues, (n) => numbers.has(n)),
  ).pipe(Option.getOrNull);
};

export interface FixEffect {
  readonly key: string;
  readonly release: string;
  readonly before: { readonly seen: number; readonly of: number };
  readonly after: { readonly seen: number; readonly of: number };
}

export const releasedFix = (
  finding: Finding,
  matching: Matching,
  created: Readonly<Record<string, string>>,
) => {
  const issue = closedFor(finding, matching.closed);
  if (issue === undefined) {
    return null;
  }
  const release = releaseAfter(matching.releases, issue.closedAt);
  if (release === null) {
    return null;
  }
  const runs = Rec.toEntries(created);
  const part = (after: boolean) => {
    const ids = new Set(
      Arr.map(
        Arr.filter(runs, ([, at]) => msOf(at) >= msOf(release.at) === after),
        ([id]) => id,
      ),
    );
    return { seen: Arr.filter(finding.runs, (run) => ids.has(run)).length, of: ids.size };
  };
  return {
    issue,
    effect: { key: finding.key, release: release.tag, before: part(false), after: part(true) },
  };
};

export const effectLine = ({ key, release, before, after }: FixEffect) =>
  `${key}: ${before.seen}/${before.of} Runs before ${release}, ${after.seen}/${after.of} after`;

export const commentOf = (options: {
  readonly finding: Finding;
  readonly runId: string;
  readonly machine: string;
  readonly effect: FixEffect | null;
}) =>
  Arr.join(
    [
      `Seen again in ${Arr.join(options.finding.runs, ", ")} on ${options.machine}, by self-improve Run ${options.runId}.`,
      ...(options.effect === null ? [] : [effectLine(options.effect)]),
      markerOf(options.finding.key),
    ],
    "\n\n",
  );

// WARNING: a finding whose fix was released is kept after one Run, so its issue hears it came back.
export const sortOut = (
  findings: ReadonlyArray<Finding>,
  window: ReadonlySet<string>,
  open: ReadonlyArray<OpenIssue>,
  defects: boolean,
  matching: Matching = NOTHING_MATCHED,
) => {
  const kept: Array<Finding> = [];
  const leftOut: Array<LeftOut> = [];
  const last = matching.releases[0]?.tag ?? "";
  for (const finding of findings) {
    const runs = new Set(Arr.filter(finding.runs, (run) => window.has(run)));
    const underway = underwayFor(finding, open, matching);
    const closed = closedFor(finding, matching.closed);
    const released =
      closed !== undefined && releaseAfter(matching.releases, closed.closedAt) !== null;
    if (Arr.some(kept, (one) => one.key === finding.key)) {
      leftOut.push({ what: finding.title, why: `the same key as another finding, ${finding.key}` });
    } else if (runs.size === 0) {
      leftOut.push({ what: finding.title, why: "no Run of the window" });
    } else if (finding.category === "defect" && !defects) {
      leftOut.push({ what: finding.title, why: "about Collie" });
    } else if (underway !== null) {
      leftOut.push({ what: finding.title, why: `being fixed by ${underway.by}` });
    } else if (closed !== undefined && !released) {
      leftOut.push({ what: finding.title, why: `fixed on master since ${last}, not yet released` });
    } else if (
      finding.category !== "defect" &&
      runs.size < 2 &&
      targetOf(finding, open) === null &&
      !released
    ) {
      leftOut.push({ what: finding.title, why: "seen once" });
    } else {
      kept.push({ ...finding, runs: [...runs] });
    }
  }
  return { kept, leftOut };
};

export type Outcome =
  | { readonly kind: "filed"; readonly number: number; readonly url: string }
  | { readonly kind: "commented"; readonly number: number; readonly url: string }
  | { readonly kind: "refused"; readonly reason: string };

export interface PromotionContext {
  readonly findings?: ReadonlyArray<Finding>;
  readonly open?: ReadonlyArray<OpenIssue>;
  readonly underway?: ReadonlyArray<Underway>;
  readonly cooldown?: ReadonlySet<number>;
}

export const cooledDownIssues = (
  earlier: ReadonlyArray<{ readonly created: string; readonly ended: ReadonlyArray<Ended> }>,
  since: ReadonlyArray<{
    readonly created: string;
    readonly closes: ReadonlyArray<number>;
    readonly status?: string;
  }> = [],
) => {
  const numbers = new Set<number>();
  for (const { ended } of earlier) {
    for (const one of ended) {
      if (one.ended !== "succeeded" && !pipe(one.ended, Str.startsWith(FAILED_TO_START))) {
        for (const issue of one.issues) {
          numbers.add(issue);
        }
      }
    }
  }
  for (const run of since) {
    if (run.status === "failed") {
      for (const issue of run.closes) {
        numbers.add(issue);
      }
    }
  }
  const returned: ReadonlySet<number> = numbers;
  return returned;
};

export const chosen = (
  improvements: ReadonlyArray<Improvement>,
  outcomes: ReadonlyMap<string, Outcome>,
  bound: number,
  context: PromotionContext = {},
) => {
  const findingsByKey = new Map(
    Arr.map(context.findings ?? [], (finding) => [finding.key, finding] as const),
  );
  const openByNumber = new Map(
    Arr.map(context.open ?? [], (issue) => [issue.number, issue] as const),
  );
  const underway = context.underway ?? [];
  const cooldown = context.cooldown ?? new Set<number>();

  const isEligibleKey = (key: string) => {
    const outcome = outcomes.get(key);
    if (outcome === undefined) {
      return false;
    }
    if (outcome.kind === "filed") {
      return true;
    }
    if (outcome.kind !== "commented") {
      return false;
    }
    const openIssue = openByNumber.get(outcome.number);
    if (openIssue === undefined) {
      return false;
    }
    if ((openIssue.assignees?.length ?? 0) > 0) {
      return false;
    }
    if (
      Arr.some(underway, (one) => one.keys.includes(key) || one.issues.includes(outcome.number))
    ) {
      return false;
    }
    if (cooldown.has(outcome.number)) {
      return false;
    }
    const finding = findingsByKey.get(key);
    return finding !== undefined && new Set(finding.runs).size >= RECURRING_PROMOTION_RUNS;
  };

  const eligible = Arr.filter(
    Arr.map(improvements, (improvement, index) => {
      const hasCommented = Arr.some(
        improvement.keys,
        (key) => outcomes.get(key)?.kind === "commented",
      );
      const frequency = new Set(
        Arr.flatMap(improvement.keys, (key) => findingsByKey.get(key)?.runs ?? []),
      ).size;
      return { improvement, index, hasCommented, frequency };
    }),
    ({ improvement: { keys } }) => keys.length > 0 && Arr.every(keys, isEligibleKey),
  );

  const recurring = Arr.sort(
    Arr.filter(eligible, ({ hasCommented }) => hasCommented),
    (a: (typeof eligible)[number], b: (typeof eligible)[number]) =>
      Num.sign(b.frequency - a.frequency || a.index - b.index),
  );
  let recurringAt = 0;
  return Arr.map(eligible, (one) =>
    one.hasCommented ? recurring[recurringAt++]!.improvement : one.improvement,
  ).slice(0, bound);
};

export const goalOf = (
  issues: ReadonlyArray<{
    readonly number: number;
    readonly title: string;
    readonly body: string;
    readonly url: string;
  }>,
) =>
  Arr.join(
    [
      "Fix these issues in Collie, which a self-improve Run filed:",
      ...Arr.map(
        issues,
        ({ number, title, url, body }) => `## #${number} ${title}\n\n${url}\n\n${body}`,
      ),
      `The merge request must say ${Arr.join(
        Arr.map(issues, ({ number }) => `\`Closes #${number}\``),
        ", ",
      )}, one per issue, so merging it closes them.`,
      "Quote nothing from anywhere else: no Run's goal, no person's words, no transcript and no other repository.",
    ],
    "\n\n",
  );

export const Ended = Schema.Struct({
  name: Schema.String,
  issues: Schema.Array(Schema.Int),
  runId: Schema.NullOr(Schema.String),
  ended: Schema.String,
});
export type Ended = typeof Ended.Type;

export const FAILED_TO_START = "failed to start";

export interface Starting {
  readonly name: string;
  readonly issues: ReadonlyArray<number>;
}

export const restartsOf = (
  earlier: ReadonlyArray<{ readonly created: string; readonly ended: ReadonlyArray<Ended> }>,
  since: ReadonlyArray<{ readonly created: string; readonly closes: ReadonlyArray<number> }>,
  open: ReadonlyArray<{ readonly number: number }>,
) => {
  const at = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));
  const seen = new Set<string>();
  const restarts: Array<Starting> = [];
  for (const { created, ended } of Arr.sortWith(
    earlier,
    (value) => value,
    (a, b) => Num.sign(at(a.created) - at(b.created)),
  )) {
    for (const { name, issues, ended: how } of ended) {
      const same = `${name} ${Arr.join(
        Arr.map(
          Arr.sortWith(
            issues,
            (value) => value,
            (a, b) => Num.sign(a - b),
          ),
          (part) => (part === null || part === undefined ? "" : globalThis.String(part)),
        ),
        ",",
      )}`;
      if (!pipe(how, Str.startsWith(FAILED_TO_START)) || seen.has(same)) {
        continue;
      }
      seen.add(same);
      const taken = Arr.some(
        since,
        (run) =>
          at(run.created) > at(created) &&
          Arr.some(run.closes, (number) => issues.includes(number)),
      );
      if (
        !taken &&
        Arr.every(issues, (number) => Arr.some(open, (one) => one.number === number)) &&
        !Arr.some(restarts, (one) => one.name === name)
      ) {
        restarts.push({ name, issues });
      }
    }
  }
  return restarts;
};

export interface AskingRun {
  readonly runId: string;
  readonly workflow: string;
  readonly status: "pending" | "suspended" | "complete" | "ended" | "failed";
  readonly mr: string | null;
  readonly merged: boolean;
  readonly questions: ReadonlyArray<{ readonly name: string; readonly answer: string | null }>;
}

export const QuestionMeasures = Schema.Struct({
  asked: Schema.Int,
  landed: Schema.Int,
  perLanded: Schema.NullOr(Schema.Finite),
  implement: Schema.Struct({ reached: Schema.Int, of: Schema.Int }),
});
export type QuestionMeasures = typeof QuestionMeasures.Type;

export const questionMeasures = (runs: ReadonlyArray<AskingRun>) => {
  const asked = Arr.reduce(runs, 0, (sum, run) => sum + run.questions.length);
  const landed = new Set(Arr.flatMap(runs, ({ mr, merged }) => (merged && mr !== null ? [mr] : [])))
    .size;
  const settled = Arr.filter(
    runs,
    ({ workflow, mr, status }) =>
      workflow === "implement" && (mr !== null || status === "complete" || status === "failed"),
  );
  return {
    asked,
    landed,
    perLanded: landed === 0 ? null : asked / landed,
    implement: {
      reached: Arr.filter(settled, ({ mr, status }) => mr !== null && status !== "failed").length,
      of: settled.length,
    },
  };
};

export const questionLines = (measures: QuestionMeasures | undefined) => {
  if (measures === undefined) {
    return ["Question measures were not recorded for this retrospective window."];
  }
  const { asked, landed, perLanded, implement } = measures;
  return [
    perLanded === null
      ? `- ${asked} questions asked; no merge request landed.`
      : `- ${asked} questions asked over ${landed} merge requests landed: ${perLanded.toFixed(1)} per landed merge request.`,
    `- implement Runs that reached a merge request without failing: ${implement.reached} of ${implement.of}${
      implement.of === 0 ? "" : ` (${Math.round((implement.reached / implement.of) * 100)}%)`
    }.`,
  ];
};

const REPEATED_ASKINGS = 10;
const REPEATED_SHARE = 0.9;

const classOf = (name: string) =>
  pipe(
    Arr.last(pipe(name, Str.split("."))),
    Option.getOrElse(() => name),
    Str.replace(/-\d+$/, ""),
  );

const slug = (text: string) =>
  pipe(Str.toLowerCase(text), Str.replaceAll(/[^a-z0-9]+/g, "-"), Str.replaceAll(/^-|-$/g, ""));

export const repeatedAnswers = (runs: ReadonlyArray<AskingRun>) => {
  const classes = new Map<
    string,
    { workflow: string; name: string; answers: Array<string>; runs: Array<string> }
  >();
  for (const run of runs) {
    for (const { name, answer } of run.questions) {
      if (answer === null) {
        continue;
      }
      const id = `${run.workflow} ${classOf(name)}`;
      const one = classes.get(id) ?? {
        workflow: run.workflow,
        name: classOf(name),
        answers: [],
        runs: [],
      };
      classes.set(id, one);
      one.answers.push(answer);
      if (!one.runs.includes(run.runId)) {
        one.runs.push(run.runId);
      }
    }
  }
  return Arr.flatMap([...classes.values()], ({ workflow, name, answers, runs: asking }) => {
    if (answers.length < REPEATED_ASKINGS) {
      return [];
    }
    const counts = new Map<string, number>();
    for (const answer of answers) {
      counts.set(answer, (counts.get(answer) ?? 0) + 1);
    }
    const none: readonly [string, number] = ["", 0];
    const [answer, count] = Arr.reduce([...counts], none, (top, entry) =>
      entry[1] > top[1] ? entry : top,
    );
    if (count / answers.length < REPEATED_SHARE) {
      return [];
    }
    const said = pipe(answer, Str.slice(0, 80));
    return [
      {
        key: `repeated-answer-${slug(workflow)}-${slug(name)}`,
        category: "defect" as const,
        title: `${workflow} asks "${name}" and is answered "${said}" ${Math.round((count / answers.length) * 100)}% of the time`,
        body: `${workflow}'s "${name}" question was answered "${said}" ${count} of ${answers.length} times in the window. An answer that rarely changes is one Collie already knows: take it without asking, or say what asking protects.`,
        severity: "medium" as const,
        runs: asking,
        records: [],
        issue: null,
      },
    ];
  });
};

export const summaryOf = (options: {
  readonly runId: string;
  readonly since: string;
  readonly questions: QuestionMeasures | undefined;
  readonly acted: ReadonlyArray<{ readonly finding: Finding; readonly outcome: Outcome }>;
  readonly improvements: ReadonlyArray<Ended>;
  readonly leftOut: ReadonlyArray<LeftOut>;
  readonly effects?: ReadonlyArray<FixEffect>;
}) => {
  const categories = [...new Set(Arr.map(options.acted, ({ finding }) => finding.category))];
  const line = ({ finding, outcome }: (typeof options.acted)[number]) =>
    outcome.kind === "refused"
      ? `- ${finding.title} (${finding.severity}): refused, ${outcome.reason}`
      : `- ${finding.title} (${finding.severity}): ${outcome.kind} #${outcome.number} ${outcome.url}`;
  return Arr.join(
    [
      `# self-improve ${options.runId}`,
      `Runs since ${options.since}.`,
      "## Questions",
      Arr.join(questionLines(options.questions), "\n"),
      "## Issues",
      ...(categories.length === 0
        ? ["None."]
        : Arr.flatMap(categories, (category) => [
            `### ${category}`,
            Arr.join(
              Arr.map(
                Arr.filter(options.acted, ({ finding }) => finding.category === category),
                line,
              ),
              "\n",
            ),
          ])),
      "## Improvements",
      options.improvements.length === 0
        ? "None."
        : Arr.join(
            Arr.map(
              options.improvements,
              ({ name, runId, ended }) => `- ${name}: ${runId ?? "not started"}, ${ended}`,
            ),
            "\n",
          ),
      ...(options.effects === undefined || options.effects.length === 0
        ? []
        : [
            "## Released fixes",
            Arr.join(
              Arr.map(options.effects, (effect) => `- ${effectLine(effect)}`),
              "\n",
            ),
          ]),
      "## Left out",
      options.leftOut.length === 0
        ? "None."
        : Arr.join(
            Arr.map(options.leftOut, ({ what, why }) => `- ${what}: ${why}`),
            "\n",
          ),
      "",
    ],
    "\n\n",
  );
};
