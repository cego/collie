import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { Effect, FileSystem, Schema, SchemaGetter, flow, Result } from "effect";
import { isBoolean, isNumber, isString } from "./schema";
import { checkProof, owesNothingHere, unstableWhy } from "./check-proof";
import type { CheckProof } from "./check-proof";
import type { Measurement } from "./measurement-model";
import type { CheckCommand, Snapshot, Verification } from "./verify";
import { isYamlMap, YamlValueJsonSchema } from "./yaml";
import type { YamlValue } from "./yaml";
import { OutgoingFields } from "./hand-over";
import { leaksIn, refusal } from "./public-text";

const said = (field: string) =>
  Schema.refine<Schema.String, string>((value): value is string => Str.trim(value) !== "", {
    title: `${field} is required`,
    message: `${field} is required, and must not be blank`,
  });

// WARNING: absent and null both read as none, which keeps an older Output readable.
const optionalList = <S extends Schema.Top>(item: S) =>
  Schema.NullOr(Schema.Array(item)).pipe(
    Schema.decodeTo(Schema.Array(item), {
      decode: SchemaGetter.transform((value) => value ?? []),
      encode: SchemaGetter.passthrough(),
    }),
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  );

const listed = <
  S extends Schema.Top & {
    readonly Type: { readonly verdict: string; readonly findings: ReadonlyArray<unknown> };
  },
>() =>
  Schema.refine<S, S["Type"]>(
    (value): value is S["Type"] => value.verdict !== "findings" || value.findings.length > 0,
    {
      title: 'verdict "findings" with an empty findings list',
      message:
        'verdict "findings" needs at least one entry in findings; with nothing to report, write verdict "clean"',
    },
  );

// WARNING: severity is free text: only minor is non-blocking, so a closed union would throw reviews away.
export const FindingSchema = Schema.Struct({
  id: Schema.optionalKey(Schema.String.pipe(said("id"))),
  status: Schema.optionalKey(Schema.Literals(["open", "fixed", "disputed", "obsolete"])),
  head: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
  file: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Finite),
  end: Schema.optionalKey(
    Schema.Finite.annotate({ description: "the last line of the range line starts" }),
  ),
  side: Schema.optionalKey(
    Schema.Literals(["old", "new"]).annotate({
      description: "old for a line the change deletes, new for one it adds or keeps",
    }),
  ),
  quote: Schema.optionalKey(
    Schema.String.annotate({ description: "the lines cited, copied exactly from the diff" }),
  ),
  severity: Schema.String.annotate({
    description: "blocker, major or minor; any other word is treated as blocking",
  }).pipe(said("severity")),
  title: Schema.String.pipe(said("title")),
  detail: Schema.optionalKey(Schema.String),
  internal: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "true only for a finding about Collie's own process" }),
  ),
  forge: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "true only for a finding about the merge request's description, which no commit changes",
    }),
  ),
  rebuttal: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
});

export interface Finding {
  id?: string;
  status?: "open" | "fixed" | "disputed" | "obsolete";
  head?: string;
  note?: string;
  file?: string;
  line?: number;
  end?: number;
  side?: "old" | "new";
  quote?: string;
  severity: string;
  title: string;
  detail?: string;
  evidence?: string;
  basis?: string;
  suggested?: string;
  report?: string;
  internal?: boolean;
  forge?: boolean;
  rebuttal?: string;
  reason?: string;
}

export interface ReviewOutput {
  verdict: "clean" | "findings";
  findings: Array<Finding>;
  disputed: Array<Finding>;
  scope_met?: boolean;
  behavior_preserved?: boolean;
  supported?: boolean;
  accurate?: boolean;
  compatible?: boolean;
  measurement_valid?: boolean;
}

export interface Synthesis extends ReviewOutput {
  summary: string;
  public_summary?: string;
  dropped: Array<Finding>;
  fixed: Array<Fixed>;
}

export interface Fixed {
  file?: string;
  title: string;
  note?: string;
}

const VerdictSchema = Schema.Literals(["clean", "findings"]);

// WARNING: no schema is closed against extra keys: an Output may say more than a gate reads.
// WARNING: a judgement is read from a reviewer's Output only: the author of a change cannot vouch for its own scope.
const JUDGEMENTS = {
  scope_met: Schema.optionalKey(Schema.Boolean),
  behavior_preserved: Schema.optionalKey(Schema.Boolean),
  supported: Schema.optionalKey(Schema.Boolean),
  accurate: Schema.optionalKey(Schema.Boolean),
  compatible: Schema.optionalKey(Schema.Boolean),
  measurement_valid: Schema.optionalKey(Schema.Boolean),
};

export const ReviewOutputSchema = Schema.Struct({
  verdict: VerdictSchema,
  findings: optionalList(FindingSchema),
  disputed: optionalList(FindingSchema),
  ...JUDGEMENTS,
}).pipe(listed());

export const ReassessmentSchema = (ids: ReadonlyArray<string>) => {
  const status = Schema.StructWithRest(
    Schema.Struct({
      id: Schema.String,
      status: Schema.Literals(["open", "fixed", "disputed", "obsolete"]),
      reason: Schema.String.pipe(said("reason")),
    }),
    [
      Schema.Record(
        Schema.String.check(Schema.isPattern(/^(?!(?:id|status|reason)$)/u)),
        Schema.Never,
      ),
    ],
  );
  const output = Schema.StructWithRest(Schema.Struct({ findings: Schema.Array(status) }), [
    Schema.Record(Schema.String.check(Schema.isPattern(/^(?!findings$)/u)), Schema.Never),
  ]);
  return output.pipe(
    Schema.refine<typeof output, typeof output.Type>(
      (value): value is typeof output.Type =>
        value.findings.length === ids.length &&
        new Set(Arr.map(value.findings, (one) => one.id)).size === ids.length &&
        Arr.every(value.findings, (one) => ids.includes(one.id)),
      { message: "return exactly one status for each supplied finding id" },
    ),
  );
};

// WARNING: refused at submit while the reviewer can still reword, not at post.
export const PublicReassessmentSchema = (ids: ReadonlyArray<string>) =>
  ReassessmentSchema(ids).check(
    Schema.makeFilter((reassessment) => {
      const leaks = leaksIn(
        Arr.join(
          Arr.map(reassessment.findings, (one) => one.reason),
          "\n",
        ),
      );
      return leaks.length === 0 ? undefined : refusal(leaks);
    }),
  );

export const FixedSchema = Schema.Struct({
  file: Schema.optionalKey(Schema.String),
  title: Schema.String.pipe(said("title")),
  note: Schema.optionalKey(Schema.String),
});

// WARNING: a dropped finding must say why, or it is lost rather than resolved.
const DroppedSchema = FindingSchema.pipe(
  Schema.refine<typeof FindingSchema, typeof FindingSchema.Type>(
    (value): value is typeof FindingSchema.Type => Str.trim(value.reason ?? "") !== "",
    {
      title: "reason is required",
      message: "a dropped finding needs a reason saying why it was dropped",
    },
  ),
);

export const SynthesisSchema = Schema.Struct({
  verdict: VerdictSchema,
  summary: Schema.String.pipe(said("summary")),
  public_summary: Schema.optionalKey(Schema.String.pipe(said("public_summary"))),
  findings: optionalList(FindingSchema),
  disputed: optionalList(FindingSchema),
  dropped: optionalList(DroppedSchema),
  fixed: optionalList(FixedSchema),
  ...JUDGEMENTS,
}).pipe(listed());

// WARNING: refused at submit, while the reviewer can still reword, not at post, where nobody can.
export const PublicSynthesisSchema = SynthesisSchema.check(
  Schema.makeFilter((review) => {
    const leaks = leaksIn(
      Arr.join(
        [
          renderPublicReview(review),
          ...Arr.flatMap(review.findings, (one) =>
            one.internal === true ? [] : [one.rebuttal ?? "", one.reason ?? ""],
          ),
        ],
        "\n",
      ),
    );
    return leaks.length === 0 ? undefined : refusal(leaks);
  }),
);

export const CheckSchema = Schema.Struct({
  name: Schema.String.pipe(said("name")),
  note: Schema.optionalKey(Schema.String),
});

export const CriterionSchema = Schema.Struct({
  criterion: Schema.String.annotate({
    description: "the criterion, copied from the ticket",
  }).pipe(said("criterion")),
  met: Schema.String.annotate({
    description:
      'how it is met — the test or the file that shows it — "not met: <reason>", or "after merge: <reason>" where only CI, a merge or a deploy can show it',
  }).pipe(said("met")),
});
export type Criterion = typeof CriterionSchema.Type;

// WARNING: criteria compare on words, since a copy may drop formatting.
export const criterionKey = (text: string) =>
  Str.trim(
    pipe(
      Str.toLowerCase(text),
      Str.replaceAll(/[*_`]/g, ""),
      Str.replaceAll(/\s+/g, " "),
      Str.replace(/[.:;\s]+$/, ""),
    ),
  );

export const answerFor = (criterion: string, answers: ReadonlyArray<Criterion>) =>
  Option.getOrUndefined(
    Arr.findLast(answers, (one) => criterionKey(one.criterion) === criterionKey(criterion)),
  );

export function unmetCriteria(
  ticket: string,
  criteria: ReadonlyArray<string>,
  answers: ReadonlyArray<Criterion>,
) {
  return Arr.flatMap(criteria, (criterion) => {
    const met = answerFor(criterion, answers)?.met;
    if (met === undefined) {
      return [
        {
          file: ticket,
          severity: "blocker",
          title: `acceptance criterion not answered: ${criterion}`,
          detail: "The builder's Output says nothing of how this criterion is met.",
        },
      ];
    }
    if (/^not met\b/i.test(Str.trim(met))) {
      return [
        {
          file: ticket,
          severity: "blocker",
          title: `acceptance criterion not met: ${criterion}`,
          detail: met,
        },
      ];
    }
    return [];
  });
}

export const afterMergeAnswers = (
  criteria: ReadonlyArray<string>,
  answers: ReadonlyArray<Criterion>,
) =>
  Arr.flatMap(criteria, (criterion) => {
    const met = answerFor(criterion, answers)?.met;
    return met !== undefined && /^after merge\b/i.test(Str.trim(met)) ? [{ criterion, met }] : [];
  });

export const FixOutputSchema = Schema.Struct({
  verdict: VerdictSchema.annotate({
    description:
      '"findings" only where findings are left unresolved, each listed in "findings"; what you fixed goes in "fixed" and what you dispute in "disputed", and with nothing left unresolved the verdict is "clean"',
  }),
  findings: optionalList(FindingSchema),
  fixed: optionalList(FixedSchema),
  disputed: optionalList(FindingSchema),
  checks: optionalList(CheckSchema),
  ...OutgoingFields,
}).pipe(listed());

// WARNING: pushed false is a real answer, so the url is optional rather than the proof.
export const MrOutputSchema = Schema.Struct({
  pushed: Schema.Boolean,
  mr_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  note: Schema.optionalKey(Schema.String),
});

export const PlanOutputSchema = Schema.Struct({
  issues_dir: Schema.String.pipe(said("issues_dir")),
  spec: Schema.optionalKey(Schema.String),
});

export const REVIEW_FILE = "review.md";

// WARNING: the JSON a card counts; review.md is prose for the human and is never counted.
export const FINDINGS_FILE = "findings.json";

const SavedFinding = Schema.Struct({
  ...FindingSchema.fields,
  evidence: Schema.optionalKey(Schema.String),
  basis: Schema.optionalKey(Schema.String),
  suggested: Schema.optionalKey(Schema.String),
  report: Schema.optionalKey(Schema.String),
});
const FindingsJson = Schema.fromJsonString(Schema.Array(SavedFinding));
const decodeFindings = Schema.decodeUnknownEffect(FindingsJson);
export const encodeFindings = flow(Schema.encodeResult(FindingsJson), Result.getOrThrow);

export function riskLine(risks: string) {
  const asked = Str.trim(risks);
  if (asked === "") {
    return "";
  }
  return (
    `Additional axes requested for this change: ${asked}. Apply the matching skill where ` +
    `one is installed (\`security-and-hardening\`, \`performance-optimization\`) and say in ` +
    `your review which of them you applied. These are on top of the complete review, not ` +
    `instead of it.`
  );
}

export const findingsIn = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fs.exists(`${dir}/${FINDINGS_FILE}`))) {
      return [];
    }
    return yield* decodeFindings(yield* fs.readFileString(`${dir}/${FINDINGS_FILE}`));
  }).pipe(Effect.orElseSucceed(() => []));

const RUN_ID_FINDING_PREFIX = /^run-[0-9a-f]{8}(?:\.[\w.-]+)?-/;
const FINDING_SEQUENCE_SUFFIX = /(?:^|-)F(\d+)$/;

export const findingSequenceNumber = (id: string | undefined) => {
  if (id === undefined) {
    return null;
  }
  const match = FINDING_SEQUENCE_SUFFIX.exec(id);
  return match === null ? null : Number(match[1]);
};

const stripRunIdPrefix = (id: string) => {
  const stripped = Str.replace(RUN_ID_FINDING_PREFIX, "")(id);
  return stripped === "" ? "F" : stripped;
};

export const publicFindingLabels = (findings: ReadonlyArray<Pick<Finding, "id">>) => {
  const uniqueIds = Arr.dedupe(
    Arr.flatMap(findings, (one) => (one.id !== undefined && one.id !== "" ? [one.id] : [])),
  );
  const byBase = new Map<string, Array<string>>();
  for (const id of uniqueIds) {
    const base = stripRunIdPrefix(id);
    const group = byBase.get(base);
    if (group === undefined) {
      byBase.set(base, [id]);
    } else {
      group.push(id);
    }
  }
  const labels = new Map<string, string>();
  const used = new Set<string>();
  for (const [base, group] of byBase) {
    if (group.length === 1) {
      labels.set(group[0]!, base);
      used.add(base);
    }
  }
  for (const [base, group] of byBase) {
    if (group.length <= 1) {
      continue;
    }
    const ordered = [...group].sort();
    let ordinal = 1;
    for (const id of ordered) {
      while (used.has(`${base}-${ordinal}`)) {
        ordinal += 1;
      }
      const label = `${base}-${ordinal}`;
      labels.set(id, label);
      used.add(label);
      ordinal += 1;
    }
  }
  return labels;
};

export const publicFindingLabel = (
  id: string | undefined,
  findings?: ReadonlyArray<Pick<Finding, "id">>,
) => {
  if (id === undefined || id === "") {
    return undefined;
  }
  if (findings !== undefined) {
    return publicFindingLabels([...findings, { id }]).get(id);
  }
  return stripRunIdPrefix(id);
};

export const identified = <T extends Finding>(dir: string, findings: ReadonlyArray<T>) => {
  const used = new Set(Arr.map(findings, (one) => one.id));
  const usedNumbers = new Set(
    Arr.flatMap(findings, (one) => {
      const seq = findingSequenceNumber(one.id);
      return seq === null ? [] : [seq];
    }),
  );
  const run = Str.split(dir, "/").at(-1);
  let next = 1;
  return Arr.map(findings, (one) => {
    if (one.id !== undefined) {
      return { ...one, id: one.id };
    }
    while (used.has(`${run}-F${next}`) || usedNumbers.has(next)) {
      next++;
    }
    const id = `${run}-F${next}`;
    used.add(id);
    usedNumbers.add(next);
    next++;
    return { ...one, id };
  });
};

export const isOpenFinding = (finding: Finding) =>
  finding.status !== "fixed" && finding.status !== "obsolete";

export const openFindings = (dir: string) =>
  findingsIn(dir).pipe(Effect.map((found) => Arr.filter(found, isOpenFinding)));

export const openFindingsIn = (dir: string) =>
  openFindings(dir).pipe(Effect.map((found) => found.length));

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function parseJson(text: string, where: string) {
  try {
    const returned: Parsed<YamlValue> = {
      ok: true,
      value: flow(Schema.decodeResult(YamlValueJsonSchema), Result.getOrThrow)(text),
    };
    return returned;
  } catch (cause) {
    const returned: Parsed<YamlValue> = {
      ok: false,
      error: `${where}: not valid JSON (${String(cause)})`,
    };
    return returned;
  }
}

function display(value: YamlValue | undefined) {
  return value === undefined
    ? "undefined"
    : flow(Schema.encodeResult(YamlValueJsonSchema), Result.getOrThrow)(value);
}

export function parseReviewOutput(text: string, where: string) {
  const parsed = parseJson(text, where);
  if (!parsed.ok) {
    const returned: Parsed<ReviewOutput> = parsed;
    return returned;
  }
  if (!isYamlMap(parsed.value)) {
    const returned: Parsed<ReviewOutput> = { ok: false, error: `${where}: expected a JSON object` };
    return returned;
  }
  const obj = parsed.value;
  if (obj.verdict !== "clean" && obj.verdict !== "findings") {
    const returned: Parsed<ReviewOutput> = {
      ok: false,
      error: `${where}: verdict must be "clean" or "findings", got ${display(obj.verdict)}`,
    };
    return returned;
  }
  const findings = parseFindings(obj.findings, `${where}: findings`);
  if (!findings.ok) {
    const returned: Parsed<ReviewOutput> = findings;
    return returned;
  }
  const disputed = parseFindings(obj.disputed, `${where}: disputed`);
  if (!disputed.ok) {
    const returned: Parsed<ReviewOutput> = disputed;
    return returned;
  }
  if (obj.verdict === "findings" && findings.value.length === 0) {
    const returned: Parsed<ReviewOutput> = {
      ok: false,
      error: `${where}: verdict "findings" with an empty findings list`,
    };
    return returned;
  }
  const returned: Parsed<ReviewOutput> = {
    ok: true,
    value: { verdict: obj.verdict, findings: findings.value, disputed: disputed.value },
  };
  return returned;
}

export function parseFindings(raw: YamlValue | undefined, where: string) {
  if (raw === undefined || raw === null) {
    const returned: Parsed<Array<Finding>> = { ok: true, value: [] };
    return returned;
  }
  if (!Arr.isArray<typeof raw>(raw)) {
    const returned: Parsed<Array<Finding>> = { ok: false, error: `${where}: expected an array` };
    return returned;
  }
  const out: Array<Finding> = [];
  for (const [index, item] of raw.entries()) {
    if (!isYamlMap(item)) {
      const returned: Parsed<Array<Finding>> = {
        ok: false,
        error: `${where}[${index}]: expected an object`,
      };
      return returned;
    }
    if (!isString(item.title) || Str.trim(item.title) === "") {
      const returned: Parsed<Array<Finding>> = {
        ok: false,
        error: `${where}[${index}]: title is required`,
      };
      return returned;
    }
    if (!isString(item.severity) || Str.trim(item.severity) === "") {
      const returned: Parsed<Array<Finding>> = {
        ok: false,
        error: `${where}[${index}]: severity is required`,
      };
      return returned;
    }
    const finding: Finding = { severity: item.severity, title: item.title };
    if (item.id !== undefined) {
      if (!isString(item.id) || Str.trim(item.id) === "") {
        const returned: Parsed<Array<Finding>> = {
          ok: false,
          error: `${where}[${index}].id is required and must not be blank`,
        };
        return returned;
      }
      finding.id = item.id;
    }
    if (item.status !== undefined) {
      if (
        item.status !== "open" &&
        item.status !== "fixed" &&
        item.status !== "disputed" &&
        item.status !== "obsolete"
      ) {
        const returned: Parsed<Array<Finding>> = {
          ok: false,
          error: `${where}[${index}].status must be open, fixed, disputed or obsolete`,
        };
        return returned;
      }
      finding.status = item.status;
    }
    if (isString(item.head)) {
      finding.head = item.head;
    }
    if (isString(item.note)) {
      finding.note = item.note;
    }
    if (isString(item.file)) {
      finding.file = item.file;
    }
    if (isNumber(item.line)) {
      finding.line = item.line;
    }
    if (isString(item.detail)) {
      finding.detail = item.detail;
    }
    if (item.internal !== undefined) {
      if (!isBoolean(item.internal)) {
        const returned: Parsed<Array<Finding>> = {
          ok: false,
          error: `${where}[${index}]: internal must be a boolean`,
        };
        return returned;
      }
      finding.internal = item.internal;
    }
    if (isString(item.rebuttal)) {
      finding.rebuttal = item.rebuttal;
    }
    if (isString(item.reason)) {
      finding.reason = item.reason;
    }
    out.push(finding);
  }
  const returned: Parsed<Array<Finding>> = { ok: true, value: out };
  return returned;
}

// WARNING: the line is left out on purpose: it moves as the branch is fixed, and a dispute must survive that.
export function findingKey(f: Pick<Finding, "file" | "title">) {
  return `${f.file ?? ""}::${Str.toLowerCase(Str.trim(f.title))}`;
}

export function sameFinding(left: Finding, right: Finding) {
  return left.id !== undefined && right.id !== undefined
    ? left.id === right.id
    : findingKey(left) === findingKey(right);
}

export function parseSynthesis(text: string, where: string) {
  const base = parseReviewOutput(text, where);
  if (!base.ok) {
    const returned: Parsed<Synthesis> = base;
    return returned;
  }
  const parsed = parseJson(text, where);
  if (!parsed.ok || !isYamlMap(parsed.value)) {
    const returned: Parsed<Synthesis> = { ok: false, error: `${where}: expected a JSON object` };
    return returned;
  }
  const obj = parsed.value;
  if (!isString(obj.summary) || Str.trim(obj.summary) === "") {
    const returned: Parsed<Synthesis> = { ok: false, error: `${where}: summary is required` };
    return returned;
  }
  if (
    obj.public_summary !== undefined &&
    (!isString(obj.public_summary) || Str.trim(obj.public_summary) === "")
  ) {
    const returned: Parsed<Synthesis> = {
      ok: false,
      error: `${where}: public_summary must be a non-blank string`,
    };
    return returned;
  }
  const dropped = parseFindings(obj.dropped, `${where}: dropped`);
  if (!dropped.ok) {
    const returned: Parsed<Synthesis> = dropped;
    return returned;
  }
  for (const [i, finding] of dropped.value.entries()) {
    // WARNING: a finding dropped without a reason is lost, not resolved.
    if (!finding.reason || Str.trim(finding.reason) === "") {
      const returned: Parsed<Synthesis> = {
        ok: false,
        error: `${where}: dropped[${i}]: reason is required`,
      };
      return returned;
    }
  }
  const fixed = parseFixed(obj.fixed, `${where}: fixed`);
  if (!fixed.ok) {
    const returned: Parsed<Synthesis> = fixed;
    return returned;
  }
  const value: Synthesis = {
    ...base.value,
    summary: Str.trim(obj.summary),
    dropped: dropped.value,
    fixed: fixed.value,
  };
  if (isString(obj.public_summary)) {
    value.public_summary = Str.trim(obj.public_summary);
  }
  const returned: Parsed<Synthesis> = { ok: true, value };
  return returned;
}

export function parseFixed(value: YamlValue | undefined, where: string) {
  if (value === undefined || value === null) {
    const returned: Parsed<Array<Fixed>> = { ok: true, value: [] };
    return returned;
  }
  if (!Arr.isArray<typeof value>(value)) {
    const returned: Parsed<Array<Fixed>> = { ok: false, error: `${where}: expected a list` };
    return returned;
  }
  const out: Array<Fixed> = [];
  for (const [i, item] of value.entries()) {
    if (!isYamlMap(item)) {
      const returned: Parsed<Array<Fixed>> = {
        ok: false,
        error: `${where}[${i}]: expected an object`,
      };
      return returned;
    }
    if (!isString(item.title) || Str.trim(item.title) === "") {
      const returned: Parsed<Array<Fixed>> = {
        ok: false,
        error: `${where}[${i}]: title is required`,
      };
      return returned;
    }
    const entry: Fixed = { title: Str.trim(item.title) };
    if (isString(item.file)) {
      entry.file = item.file;
    }
    if (isString(item.note)) {
      entry.note = item.note;
    }
    out.push(entry);
  }
  const returned: Parsed<Array<Fixed>> = { ok: true, value: out };
  return returned;
}

// WARNING: a passed flag in an Output is a claim and is ignored: the verification journal decides.
export interface Check {
  name: string;
  note?: string;
}

// WARNING: fixed entries are objects, not sentences, so the engine can match each to a finding.
export interface FixOutput {
  verdict: "clean" | "findings";
  findings: Array<Finding>;
  fixed: Array<Fixed>;
  disputed: Array<Finding>;
  checks: Array<Check>;
}

export function parseFixOutput(raw: YamlValue, where: string) {
  if (!isYamlMap(raw)) {
    const returned: Parsed<FixOutput> = { ok: false, error: `${where}: expected a JSON object` };
    return returned;
  }
  if (raw.verdict !== "clean" && raw.verdict !== "findings") {
    const returned: Parsed<FixOutput> = {
      ok: false,
      error: `${where}: verdict must be "clean" or "findings"`,
    };
    return returned;
  }
  const findings = parseFindings(raw.findings, `${where}: findings`);
  if (!findings.ok) {
    const returned: Parsed<FixOutput> = findings;
    return returned;
  }
  if (raw.verdict === "findings" && findings.value.length === 0) {
    const returned: Parsed<FixOutput> = {
      ok: false,
      error: `${where}: verdict "findings" with an empty findings list`,
    };
    return returned;
  }
  const fixed = parseFixed(raw.fixed, `${where}: fixed`);
  if (!fixed.ok) {
    const returned: Parsed<FixOutput> = fixed;
    return returned;
  }
  const disputed = parseFindings(raw.disputed, `${where}: disputed`);
  if (!disputed.ok) {
    const returned: Parsed<FixOutput> = disputed;
    return returned;
  }
  const checks = parseChecks(raw.checks, `${where}: checks`);
  if (!checks.ok) {
    const returned: Parsed<FixOutput> = checks;
    return returned;
  }
  const returned: Parsed<FixOutput> = {
    ok: true,
    value: {
      verdict: raw.verdict,
      findings: findings.value,
      fixed: fixed.value,
      disputed: disputed.value,
      checks: checks.value,
    },
  };
  return returned;
}

function parseChecks(value: YamlValue | undefined, where: string) {
  if (value === undefined || value === null) {
    const returned: Parsed<Array<Check>> = { ok: true, value: [] };
    return returned;
  }
  if (!Arr.isArray<typeof value>(value)) {
    const returned: Parsed<Array<Check>> = { ok: false, error: `${where}: expected a list` };
    return returned;
  }
  const out: Array<Check> = [];
  for (const [i, item] of value.entries()) {
    if (!isYamlMap(item)) {
      const returned: Parsed<Array<Check>> = {
        ok: false,
        error: `${where}[${i}]: expected an object`,
      };
      return returned;
    }
    if (!isString(item.name) || Str.trim(item.name) === "") {
      const returned: Parsed<Array<Check>> = {
        ok: false,
        error: `${where}[${i}]: name is required`,
      };
      return returned;
    }
    const check: Check = { name: Str.trim(item.name) };
    if (isString(item.note)) {
      check.note = item.note;
    }
    out.push(check);
  }
  const returned: Parsed<Array<Check>> = { ok: true, value: out };
  return returned;
}

// WARNING: a blocker needs a place and a reason, not a changed file: a broken unchanged caller is a valid blocker; minor findings are exempt.
export function substantiated(finding: Finding) {
  if (!isBlocking(finding)) {
    return true;
  }
  return Str.trim(finding.file ?? "") !== "" && Str.trim(finding.detail ?? "") !== "";
}

export function unsubstantiated(findings: ReadonlyArray<Finding>) {
  const bad = Arr.filter(findings, (f) => !substantiated(f));
  if (bad.length === 0) {
    return null;
  }
  const named = Arr.join(
    Arr.map(bad, (f) => `"${f.title}"`),
    ", ",
  );
  return (
    `${bad.length} blocking finding(s) say neither where nor why: ${named}. ` +
    `Every blocker and major needs a "file" it is about and a "detail" of one or two ` +
    `sentences. The file need not be one the change touched.`
  );
}

// WARNING: an unrecognised severity blocks: only minor does not.
export function isBlocking(finding: Finding) {
  return (
    finding.status !== "fixed" && finding.status !== "obsolete" && finding.severity !== "minor"
  );
}

export type Halt =
  | "no_progress"
  | "dispute_unresolved"
  | "fix_unverified"
  | "definition_changed"
  | "evidence_missing";

// WARNING: a disputed finding is not part of the same-set check: the argument is moving, not standing.
export function blockingKeys(findings: ReadonlyArray<Finding>) {
  return [
    ...new Set(
      Arr.map(
        Arr.filter(findings, (f) => isBlocking(f) && !f.rebuttal),
        findingKey,
      ),
    ),
  ].sort();
}

export type Rally =
  | { readonly go: "clean"; readonly remaining: Array<Finding> }
  | {
      readonly go: "fix";
      readonly live: Array<Finding>;
      readonly blocking: Array<Finding>;
      readonly keys: ReadonlyArray<string>;
    }
  | {
      readonly go: "halt";
      readonly halt: Halt;
      readonly reason: string;
      readonly outstanding: Array<Finding>;
    };

// WARNING: the same blocking set twice is no progress, since a third attempt would raise it again.
export function settleRound(round: {
  readonly live: ReadonlyArray<Finding>;
  readonly disputed: ReadonlyArray<Finding>;
  // WARNING: reopened disputes drive the loop whatever their severity, as a human resumed the Run for them.
  readonly reopened?: ReadonlyArray<Finding>;
  readonly at: number;
  readonly seen?: { readonly at: number; readonly keys: ReadonlyArray<string> } | null;
}) {
  const live = Arr.filter(round.live, (f) => f.status !== "fixed" && f.status !== "obsolete");
  const reopened = [...(round.reopened ?? [])];
  const blocking = [...Arr.filter(live, isBlocking), ...reopened];
  if (blocking.length === 0) {
    const standing = Arr.dedupeWith(
      Arr.filter(round.disputed, isBlocking),
      (left: Finding, right: Finding) => sameFinding(left, right),
    );
    if (standing.length > 0) {
      const returned: Rally = {
        go: "halt",
        halt: "dispute_unresolved",
        reason: `${standing.length} disputed blocking finding(s) stand unanswered — your call, not the loop's`,
        outstanding: [...standing, ...live],
      };
      return returned;
    }
    const returned: Rally = { go: "clean", remaining: live };
    return returned;
  }
  const keys = blockingKeys(live);
  const seen = round.seen;
  if (
    seen &&
    seen.at < round.at &&
    keys.length > 0 &&
    keys.length === seen.keys.length &&
    Arr.every(keys, (key, at) => key === seen.keys[at])
  ) {
    const returned: Rally = {
      go: "halt",
      halt: "no_progress",
      reason: `no progress: review ${round.at} raised the same ${keys.length} blocking finding(s) as review ${seen.at}`,
      outstanding: live,
    };
    return returned;
  }
  const returned: Rally = { go: "fix", live: [...live, ...reopened], blocking, keys };
  return returned;
}

export type FinalFix =
  | { ok: true; attestation: string; outstanding: Array<Finding> }
  | {
      ok: false;
      halt: "dispute_unresolved";
      attestation: string;
      reasons: Array<string>;
      outstanding: Array<Finding>;
    }
  | { ok: false; halt: "fix_unverified"; reasons: Array<string>; outstanding: Array<Finding> };

export interface FixReport {
  readonly verdict: "clean" | "findings";
  readonly findings: ReadonlyArray<Finding>;
  readonly fixed: ReadonlyArray<Fixed>;
  readonly disputed: ReadonlyArray<Finding>;
  readonly checks: ReadonlyArray<Check>;
}

export interface CheckEvidence {
  readonly verifications: ReadonlyArray<Verification>;
  readonly final: Snapshot;
  readonly commands?: ReadonlyArray<CheckCommand>;
  readonly measurements?: ReadonlyArray<Measurement>;
  readonly mergeBase?: string | null;
  readonly content?: string;
}

// WARNING: an agent's own check record counts: what binds it is the collector, not who called it.
function checkGap(name: string, proof: CheckProof, evidence: CheckEvidence) {
  switch (proof.state) {
    case "passed":
    case "waiting":
    case "proved":
    case "earlier":
      return null;
    case "never":
      return Option.getOrUndefined(
        Option.map(Option.fromNullishOr(evidence.commands), (present_) =>
          Arr.some(present_, (command) => command.name === name),
        ),
      )
        ? null
        : `check "${name}" has no verification record — run it through collie verify`;
    case "failed":
      return `check failed: ${name}`;
    case "unstable":
      return `check "${name}" ${unstableWhy(proof.runs)}`;
  }
}

// WARNING: the review before the last fix is history, and a fix's own word is not a review.
export function settleFinalFix(
  live: ReadonlyArray<Finding>,
  fix: FixReport,
  evidence: CheckEvidence,
) {
  const fixed = new Set(Arr.map(fix.fixed, findingKey));
  const disputed = new Map(Arr.map(fix.disputed, (d) => [findingKey(d), d]));
  const disputeLine = (f: Finding) => {
    const reason = disputed.get(findingKey(f))?.reason;
    return `disputed blocking finding: ${oneLine(f)}${reason ? `: ${reason}` : ""}`;
  };
  const disputes: Array<string> = [];
  const unverified: Array<string> = [];
  const ownBlocking = Arr.filter(fix.findings, isBlocking);
  const ownMinor = Arr.filter(fix.findings, (f) => !isBlocking(f));
  if (fix.verdict !== "clean" && fix.findings.length === 0) {
    unverified.push(`the fix reports verdict "findings"`);
  }
  if (ownBlocking.length > 0) {
    unverified.push(
      `the fix reports ${ownBlocking.length} blocking finding(s) of its own: ${Arr.join(Arr.map(ownBlocking, oneLine), ", ")}`,
    );
  }
  const seen = new Set<string>();
  for (const entry of [...fix.fixed, ...fix.disputed]) {
    const key = findingKey(entry);
    if (seen.has(key) && !(fixed.has(key) && disputed.has(key))) {
      unverified.push(`duplicate disposition: ${key}`);
    }
    seen.add(key);
  }
  for (const finding of Arr.filter(live, isBlocking)) {
    const key = findingKey(finding);
    if (fixed.has(key) && disputed.has(key)) {
      unverified.push(`both fixed and disputed: ${oneLine(finding)}`);
    } else if (fixed.has(key)) {
      continue;
    } else if (disputed.has(key)) {
      disputes.push(disputeLine(finding));
    } else {
      unverified.push(`no disposition for ${oneLine(finding)}`);
    }
  }
  // WARNING: a blocking dispute not raised again is still a dispute: leaving it out is not the human deciding.
  const raised = new Set(Arr.map(live, findingKey));
  const standing = Arr.filter(fix.disputed, (d) => isBlocking(d) && !raised.has(findingKey(d)));
  for (const d of standing) {
    disputes.push(disputeLine(d));
  }
  if (fix.checks.length === 0) {
    unverified.push("no checks reported");
  }
  const verifiedHere: Array<string> = [];
  const leftToGate: Array<string> = [];
  for (const check of fix.checks) {
    const proof = checkProof(evidence, check.name);
    const gap = checkGap(check.name, proof, evidence);
    if (gap !== null) {
      unverified.push(`${gap}${check.note ? ` (${check.note})` : ""}`);
    } else if (owesNothingHere(proof)) {
      verifiedHere.push(check.name);
    } else {
      leftToGate.push(check.name);
    }
  }
  const unresolved = [...live, ...fix.findings, ...standing];
  if (unverified.length > 0) {
    const returned: FinalFix = {
      ok: false,
      halt: "fix_unverified",
      reasons: [...unverified, ...disputes],
      outstanding: unresolved,
    };
    return returned;
  }
  const reportedFixed = Arr.filter(live, (f) => isBlocking(f) && fixed.has(findingKey(f))).length;
  const disputedToo = disputes.length > 0 ? `, ${disputes.length} disputed` : "";
  const gateToo =
    leftToGate.length > 0
      ? `, ${leftToGate.length} left to the gate on the final tree (${Arr.join(leftToGate, ", ")})`
      : "";
  const leftOpen =
    ownMinor.length > 0
      ? `, ${ownMinor.length} non-blocking finding(s) of its own left open (${Arr.join(Arr.map(ownMinor, oneLine), ", ")})`
      : "";
  const attestation = `last fix: ${reportedFixed} blocking finding(s) reported fixed${disputedToo}, ${verifiedHere.length} check(s) verified on this tree${gateToo}${leftOpen} — implementer-reported, not re-reviewed`;
  if (disputes.length > 0) {
    const returned: FinalFix = {
      ok: false,
      halt: "dispute_unresolved",
      attestation,
      reasons: disputes,
      outstanding: unresolved,
    };
    return returned;
  }
  const returned: FinalFix = {
    ok: true,
    attestation,
    outstanding: [...Arr.filter(live, (f) => !fixed.has(findingKey(f))), ...ownMinor],
  };
  return returned;
}

const oneLine = (f: Finding) => `[${f.severity}] ${f.title}${f.file ? ` (${f.file})` : ""}`;

const SEVERITIES = ["blocker", "major", "minor"];

function severityOrder(findings: ReadonlyArray<Finding>) {
  const present = [...new Set(Arr.map(findings, (f) => f.severity))];
  const known = Arr.filter(SEVERITIES, (s) => present.includes(s));
  return [...known, ...Arr.filter(present, (s) => !SEVERITIES.includes(s)).sort()];
}

function renderReviewWith(
  synthesis: typeof SynthesisSchema.Type,
  labelOf: (finding: Finding) => string | undefined,
) {
  const blocks = [Str.trim(synthesis.summary)];
  if (synthesis.fixed.length > 0) {
    blocks.push(
      "**Fixed since last review**",
      Arr.join(
        Arr.map(synthesis.fixed, (f) => {
          const at = f.file ? `\`${f.file}\` — ` : "";
          const text = Option.getOrElse(
            Option.map(Option.fromNullishOr(f.note), Str.trim),
            () => "",
          );
          const note = text ? `\n  ${pipe(text, Str.replaceAll(/\s*\n\s*/g, " "))}` : "";
          return `- ${at}${Str.trim(f.title)}${note}`;
        }),
        "\n",
      ),
    );
  }
  if (synthesis.findings.length === 0) {
    blocks.push("Nothing to fix.");
  } else {
    for (const severity of severityOrder(synthesis.findings)) {
      const group = Arr.filter(synthesis.findings, (f) => f.severity === severity);
      blocks.push(
        `**${Str.toUpperCase(Option.getOrElse(Str.charAt(severity, 0), () => ""))}${pipe(severity, Str.slice(1))}**`,
        Arr.join(
          Arr.map(group, (finding) => reviewBullet(finding, labelOf(finding))),
          "\n",
        ),
      );
    }
  }
  return `${Arr.join(blocks, "\n\n")}\n`;
}

export function renderReview(synthesis: typeof SynthesisSchema.Type) {
  return renderReviewWith(synthesis, (finding) => finding.id);
}

export function renderPublicReview(synthesis: typeof SynthesisSchema.Type) {
  const labels = publicFindingLabels(synthesis.findings);
  return renderReviewWith(
    {
      ...synthesis,
      summary: synthesis.public_summary ?? synthesis.summary,
      findings: Arr.filter(synthesis.findings, (finding) => finding.internal !== true),
      fixed: [],
    },
    (finding) => (finding.id === undefined ? undefined : labels.get(finding.id)),
  );
}

function reviewBullet(finding: Finding, label?: string) {
  const at = finding.file ? `\`${finding.file}${finding.line ? `:${finding.line}` : ""}\` — ` : "";
  const text = Option.getOrElse(
    Option.map(Option.fromNullishOr(finding.detail), Str.trim),
    () => "",
  );
  const detail = text ? `\n  ${pipe(text, Str.replaceAll(/\s*\n\s*/g, " "))}` : "";
  const identity = label ? `${label}: ${finding.status ?? "open"} — ` : "";
  return `- ${identity}${at}${Str.trim(finding.title)}${detail}`;
}

export interface Split {
  live: Array<Finding>;
  settled: Array<Finding>;
  rebutted: Array<Finding>;
}

type Disposed = {
  readonly findings: ReadonlyArray<Finding>;
  readonly disputed: ReadonlyArray<Finding>;
  readonly dropped: ReadonlyArray<Finding>;
  readonly fixed: ReadonlyArray<Fixed>;
};

const isOpen = (finding: Finding) =>
  finding.status === undefined || finding.status === "open" || finding.status === "disputed";

function standingIn(review: Disposed) {
  return [...Arr.filter(review.findings, isOpen), ...review.disputed];
}

const withdrawnIn = (review: Disposed) =>
  Arr.filter(review.dropped, (one) => Str.trim(one.reason ?? "") !== "");

function sameEvidence(left: Finding, right: Finding) {
  return (
    findingKey(left) === findingKey(right) &&
    left.line === right.line &&
    Str.trim(left.detail ?? "") === Str.trim(right.detail ?? "")
  );
}

// WARNING: a dispute raised again with new evidence is a new finding, not the old one.
export function remainingDisputes(disputed: ReadonlyArray<Finding>, review: Disposed) {
  const standing = standingIn(review);
  const resolved = new Set(Arr.map([...review.fixed, ...withdrawnIn(review)], findingKey));
  return Arr.filter(
    disputed,
    (one) =>
      !resolved.has(findingKey(one)) || Arr.some(standing, (echo) => sameEvidence(echo, one)),
  );
}

export function conflictingDispositions(review: Disposed) {
  const withdrawn = withdrawnIn(review);
  const lines = Arr.flatMap(standingIn(review), (one) => {
    const resolutions = [
      ...(Arr.some(withdrawn, (drop) => sameEvidence(drop, one)) ? ["withdrawn"] : []),
      ...(Arr.some(review.fixed, (fix) => findingKey(fix) === findingKey(one)) ? ["fixed"] : []),
    ];
    if (resolutions.length === 0) {
      return [];
    }
    const raised = one.status === "disputed" || review.disputed.includes(one) ? "disputed" : "open";
    const at = one.file ? ` (${one.file})` : "";
    return [
      `conflicting dispositions of [${one.severity}] ${one.title}${at}: ${Arr.join([raised, ...resolutions], " and ")}`,
    ];
  });
  return [...new Set(lines)];
}

// WARNING: a rejected finding stops driving the loop; only a reviewer's rebuttal brings it back.
export function splitDisputed(findings: ReadonlyArray<Finding>, disputed: ReadonlyArray<Finding>) {
  const split: Split = { live: [], settled: [], rebutted: [] };
  for (const finding of findings) {
    if (finding.status === "fixed" || finding.status === "obsolete") {
      continue;
    }
    if (finding.status === "disputed" && !finding.rebuttal) {
      split.settled.push(finding);
    } else if (!Arr.some(disputed, (one) => sameFinding(one, finding))) {
      split.live.push(finding);
    } else if (finding.rebuttal) {
      split.live.push(finding);
      split.rebutted.push(finding);
    } else {
      split.settled.push(finding);
    }
  }
  return split;
}

function formatFindingsWith(
  findings: ReadonlyArray<Finding>,
  labelOf: (finding: Finding) => string | undefined,
) {
  if (findings.length === 0) {
    return "(none)";
  }
  return Arr.join(
    Arr.map(findings, (f) => {
      const at = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
      const detail = f.detail ? `\n  ${pipe(f.detail, Str.replaceAll("\n", "\n  "))}` : "";
      const rebuttal = f.rebuttal
        ? `\n  answers your dispute: ${pipe(f.rebuttal, Str.replaceAll("\n", "\n  "))}`
        : "";
      const label = labelOf(f);
      const identity = label ? `${label}: ${f.status ?? "open"} — ` : "";
      return `- ${identity}[${f.severity}] ${f.title}${at}${detail}${rebuttal}`;
    }),
    "\n",
  );
}

export function formatFindings(findings: ReadonlyArray<Finding>) {
  return formatFindingsWith(findings, (f) => f.id);
}

export function formatPublicFindings(
  findings: ReadonlyArray<Finding>,
  allFindings?: ReadonlyArray<Pick<Finding, "id">>,
) {
  const labels = publicFindingLabels(allFindings ?? findings);
  return formatFindingsWith(findings, (f) => (f.id === undefined ? undefined : labels.get(f.id)));
}
