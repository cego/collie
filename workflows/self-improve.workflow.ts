import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Rec from "effect/Record";
import { pipe as pipe_ } from "effect/Function";
import {
  Children,
  Host,
  Run,
  WorkflowError,
  agentWork,
  contentOf,
  defineWorkflow,
  step,
} from "collie";
import { hostname } from "node:os";
import { DateTime, Duration, Effect, FileSystem, Option, Result, Schema, flow } from "effect";
import * as Activity from "effect/workflow/Activity";
import markdown from "./self-improve.md" with { type: "text" };
import {
  Ended,
  FAILED_TO_START,
  Finding,
  MAX_FINDINGS,
  QuestionMeasures,
  Triage,
  chosen,
  commentOf,
  cooledDownIssues,
  goalOf,
  issueNumbersIn,
  keysIn,
  markerOf,
  namedIn,
  releasedFix,
  questionLines,
  questionMeasures,
  repeatedAnswers,
  restartsOf,
  sortOut,
  summaryOf,
  targetOf,
} from "./retrospective";
import type { FixEffect, Outcome } from "./retrospective";

const content = contentOf(markdown);
const triage = content.template("triage", {
  checkout: Schema.String,
  state: Schema.String,
  release: Schema.String,
  since: Schema.String,
  runs: Schema.String,
  report: Schema.String,
  issues: Schema.String,
  bound: Schema.String,
  scope: Schema.String,
});

const DAY = Duration.hours(24);
const LOOKBACK = Duration.days(7);
const asJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);
const KeptJson = Schema.fromJsonString(Schema.Array(Ended));
const decodeKept = Schema.decodeUnknownOption(KeptJson);
const encodeKept = flow(Schema.encodeResult(KeptJson), Result.getOrThrow);
const KeptRuns = Schema.Struct({
  earlier: Schema.Array(Schema.Struct({ created: Schema.String, ended: Schema.Array(Ended) })),
  since: Schema.Array(
    Schema.Struct({
      created: Schema.String,
      closes: Schema.Array(Schema.Int),
      status: Schema.optionalKey(Schema.String),
    }),
  ),
});

const Count = Schema.Union([Schema.Int, Schema.NumberFromString.check(Schema.isInt())]).check(
  Schema.isGreaterThanOrEqualTo(0),
);

const Window = Schema.Struct({
  since: Schema.String,
  machine: Schema.String,
  runs: Schema.Array(Schema.String),
  report: Schema.Unknown,
  // WARNING: a completed window predating these measures stays frozen when its Run resumes.
  questions: Schema.optionalKey(QuestionMeasures),
  repeated: Schema.optionalKey(Schema.Array(Finding)),
  created: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

const Scope = Schema.Literals(["checkout", "machine"]).annotate({
  description:
    "checkout reads this project's Runs; machine reads every Run on the Machine and also files Collie's defects",
});

const Opened = Schema.Array(
  Schema.Struct({
    number: Schema.Int,
    title: Schema.String,
    body: Schema.String,
    url: Schema.String,
    keys: Schema.Array(Schema.String),
    assignees: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
);

const MatchingSchema = Schema.Struct({
  closed: Schema.Array(
    Schema.Struct({
      number: Schema.Int,
      title: Schema.String,
      url: Schema.String,
      keys: Schema.Array(Schema.String),
      closedAt: Schema.String,
    }),
  ),
  releases: Schema.Array(Schema.Struct({ tag: Schema.String, at: Schema.String })),
  underway: Schema.Array(
    Schema.Struct({
      by: Schema.String,
      keys: Schema.Array(Schema.String),
      issues: Schema.Array(Schema.Int),
    }),
  ),
});

const OutcomeSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("filed"), number: Schema.Int, url: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("commented"), number: Schema.Int, url: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("refused"), reason: Schema.String }),
]);

const windowStep = step({
  id: "window",
  title: "Retrospective window",
  kind: "check",
  description: "Read the Runs in the requested retrospective window.",
});
const retroStep = step({
  id: "retro",
  title: "Retro",
  kind: "check",
  description: "Load the retrospective rules for this Machine.",
});
const triageStep = step({
  id: "triage",
  title: "Triage",
  kind: "agent",
  role: "retrospective",
  description: "Find actionable problems in the Runs and choose improvements.",
});
const filing = step({
  id: "filing",
  title: "Filing",
  kind: "check",
  description: "File new issues and add recurring evidence to existing ones.",
});
const improvementsStep = step({
  id: "improvements",
  title: "Improvements",
  kind: "workflow",
  description: "Start a plan and implementation for each selected improvement.",
});

export default defineWorkflow({
  id: "self-improve",
  connections: {
    uses: {
      gitlab: {
        with: "Files findings and plans improvements from issues",
        without: "Records the retrospective in the Run only",
      },
      github: {
        with: "Files findings and plans improvements from issues",
        without: "Records the retrospective in the Run only",
      },
    },
  },
  title: "self-improve — file and fix what a day of Runs shows is wrong with a project",
  description:
    "Reads the last 24 hours of Runs, this project's or the whole Machine's, with the installed retro skill, files or comments on this project's issues, and starts up to `improvements` plans that build themselves.",
  input: Schema.Struct({
    runs: Scope,
    improvements: Schema.optionalKey(
      Count.annotate({ description: "how many Improvements to start; 0 files without building" }),
    ),
  }),
  hints: { improvements: "goal" },
  checkout: "roaming",
  output: Schema.String,
  agents: { effort: "high" },
  path: [windowStep, retroStep, triageStep, filing, improvementsStep],
  run: ({ input }) =>
    Effect.gen(function* () {
      const host = yield* Host;
      const run = yield* Run;
      const children = yield* Children;
      const place = yield* host.place(run.id);
      const bound = input.improvements ?? 3;

      const window = yield* windowStep(
        Activity.make({
          name: "window",
          success: Window,
          error: WorkflowError,
          execute: Effect.gen(function* () {
            const since = DateTime.formatIso(DateTime.subtractDuration(yield* DateTime.now, DAY));
            const report = yield* host.report(since);
            const own = Option.getOrUndefined(
              Arr.findFirst(report.runs, ({ runId }) => runId === run.id),
            );
            if (own === undefined) {
              return yield* new WorkflowError({
                reason: `${run.id} is not in its Machine's report`,
              });
            }
            const kept = Arr.filter(
              report.runs,
              ({ runId, parent, project }) =>
                runId !== run.id &&
                parent !== run.id &&
                (input.runs === "machine" || project === own.project),
            );
            const ids = new Set(Arr.map(kept, ({ runId }) => runId));
            const read = <A extends { readonly runId: string }>(list: ReadonlyArray<A>) =>
              Arr.filter(list, ({ runId }) => ids.has(runId));
            return {
              since,
              machine: hostname(),
              runs: [...ids],
              created: Rec.fromEntries(
                Arr.map(kept, ({ runId, created }) => [runId, created] as const),
              ),
              questions: questionMeasures(kept),
              repeated: repeatedAnswers(kept),
              report:
                input.runs === "machine"
                  ? report
                  : {
                      since,
                      runs: kept,
                      failed: read(report.failed),
                      completed: read(report.completed),
                      stopped: read(report.stopped),
                    },
            };
          }),
        }),
      );
      const quiet = window.runs.length === 0;
      if (quiet && bound === 0) {
        return `No Runs since ${window.since}`;
      }

      const kept =
        bound === 0
          ? { earlier: [], since: [] }
          : yield* Activity.make({
              name: "kept",
              success: KeptRuns,
              error: WorkflowError,
              execute: Effect.gen(function* () {
                const fs = yield* FileSystem.FileSystem;
                const since = DateTime.formatIso(
                  DateTime.subtractDuration(yield* DateTime.now, LOOKBACK),
                );
                const report = yield* host.report(since);
                const own = Option.getOrUndefined(
                  Arr.findFirst(report.runs, ({ runId }) => runId === run.id),
                );
                const project = Arr.filter(report.runs, ({ project }) => project === own?.project);
                const earlier = yield* Effect.forEach(
                  Arr.filter(
                    project,
                    ({ runId, workflow }) => runId !== run.id && workflow === own?.workflow,
                  ),
                  ({ runId, created }) =>
                    host.place(runId).pipe(
                      Effect.flatMap(({ dir }) => fs.readFileString(`${dir}/improvements.json`)),
                      Effect.map((text) =>
                        decodeKept(text).pipe(Option.map((ended) => ({ created, ended }))),
                      ),
                      Effect.orElseSucceed(() => Option.none()),
                    ),
                );
                return {
                  earlier: Arr.flatMap(earlier, Option.toArray),
                  since: Arr.map(project, ({ created, closes, status }) => ({
                    created,
                    closes,
                    status,
                  })),
                };
              }),
            });
      const failedToStart = Arr.some(kept.earlier, ({ ended }) =>
        Arr.some(ended, (one) => pipe_(one.ended, Str.startsWith(FAILED_TO_START))),
      );
      if (quiet && !failedToStart) {
        return `No Runs since ${window.since}`;
      }

      const retro = retroStep(
        Activity.make({
          name: "retro",
          success: Schema.Void,
          error: WorkflowError,
          execute: host.skill("retro").pipe(
            Effect.flatMap((file) =>
              file === null
                ? new WorkflowError({
                    reason:
                      "the retro skill is not installed on this Machine: run prepare.sh, or collie upgrade",
                  })
                : Effect.void,
            ),
          ),
        }),
      );
      if (!quiet) {
        yield* retro;
      }

      const issues = yield* Activity.make({
        name: "issues",
        success: Schema.Union([Opened, Schema.Struct({ refused: Schema.String })]),
        error: WorkflowError,
        execute: host.issues(run.id).pipe(
          Effect.map((issues) =>
            Arr.map(issues, (issue) => ({ ...issue, keys: keysIn(issue.body) })),
          ),
          Effect.catch((failure) => Effect.succeed({ refused: failure.reason })),
        ),
      });
      const open = "refused" in issues ? [] : issues;

      const triaging = triageStep(
        agentWork({
          operation: "triage",
          role: "retrospective",
          instructions: triage,
          input: {
            checkout: place.cwd,
            state: host.dir,
            release: host.build,
            since: window.since,
            runs: Arr.join(window.runs, "\n"),
            report: asJson(window.report),
            issues:
              "refused" in issues
                ? `Unavailable: ${issues.refused}. Keep the retrospective locally; no issues or Improvements will be started.`
                : open.length === 0
                  ? "None."
                  : Arr.join(
                      Arr.map(
                        open,
                        ({ number, title, url, body, assignees }) =>
                          `### #${number} ${title}${
                            assignees !== undefined && assignees.length > 0
                              ? ` (assigned: ${Arr.join(assignees, ", ")})`
                              : ""
                          }\n\n${url}\n\n${body}`,
                      ),
                      "\n\n",
                    ),
            bound: String(bound),
            scope: content.sections.get(input.runs) ?? "",
          },
          output: Triage,
        }),
      );
      const triaged: Triage = quiet
        ? { findings: [], improvements: [], left_out: [] }
        : yield* triaging;
      const file = `${place.dir}/summary.md`;
      if ("refused" in issues) {
        yield* Activity.make({
          name: "summary",
          success: Schema.Void,
          error: WorkflowError,
          execute: FileSystem.FileSystem.pipe(
            Effect.flatMap((fs) =>
              fs.writeFileString(
                file,
                `# Retrospective ${run.id}\n\nNo issues filed: ${issues.refused}\n\n## Questions\n\n${Arr.join(questionLines(window.questions), "\n")}\n\n\`\`\`json\n${asJson({ ...triaged, findings: [...(window.repeated ?? []), ...triaged.findings] })}\n\`\`\`\n`,
              ),
            ),
            Effect.mapError((cause) => new WorkflowError({ reason: cause.message })),
          ),
        });
        yield* host.record(
          run.id,
          `Retrospective kept in ${file}; no issues filed: ${issues.refused}`,
        );
        return `Retrospective kept in ${file}; no issues filed: ${issues.refused}`;
      }

      const findings = [...(window.repeated ?? []), ...triaged.findings];
      const matching =
        findings.length === 0
          ? { closed: [], releases: [], underway: [] }
          : yield* Activity.make({
              name: "matching",
              success: MatchingSchema,
              error: WorkflowError,
              execute: Effect.gen(function* () {
                const fs = yield* FileSystem.FileSystem;
                const releases = yield* host.releases(run.id).pipe(Effect.orElseSucceed(() => []));
                const base = Arr.findFirst(releases, ({ at }) => at < window.since).pipe(
                  Option.orElse(() => Arr.last(releases)),
                  Option.getOrUndefined,
                );
                const closed =
                  base === undefined
                    ? []
                    : yield* host.issues(run.id, { closedSince: base.at }).pipe(
                        Effect.map(
                          Arr.flatMap(({ number, title, url, body, closedAt }) =>
                            closedAt === undefined
                              ? []
                              : [{ number, title, url, keys: keysIn(body), closedAt }],
                          ),
                        ),
                        Effect.orElseSucceed(() => []),
                      );
                const keys = Arr.map(findings, ({ key }) => key);
                const numbers = Arr.flatMap(findings, (finding) =>
                  Arr.filter(
                    [finding.issue, targetOf(finding, open)?.number ?? null],
                    (one): one is number => one !== null,
                  ),
                );
                const since = DateTime.formatIso(
                  DateTime.subtractDuration(yield* DateTime.now, LOOKBACK),
                );
                const report = yield* host
                  .report(since)
                  .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
                const own = Option.getOrUndefined(
                  Arr.findFirst(report.runs, ({ runId }) => runId === run.id),
                );
                const active = Arr.filter(
                  report.runs,
                  ({ runId, parent, project, status }) =>
                    runId !== run.id &&
                    parent !== run.id &&
                    project === own?.project &&
                    (status === "pending" || status === "suspended"),
                );
                const runs = yield* Effect.forEach(active, ({ runId, closes, goal }) =>
                  Effect.gen(function* () {
                    const { dir } = yield* host.place(runId);
                    const plan = yield* fs.readDirectory(`${dir}/plan`, { recursive: true }).pipe(
                      Effect.flatMap((names) =>
                        Effect.forEach(Arr.filter(names, Str.endsWith(".md")), (name) =>
                          fs.readFileString(`${dir}/plan/${name}`),
                        ),
                      ),
                      Effect.orElseSucceed(() => []),
                    );
                    const matched = namedIn(Arr.join([goal ?? "", ...plan], "\n"), keys, numbers);
                    return {
                      by: runId,
                      keys: matched.keys,
                      issues: [...new Set([...closes, ...matched.issues])],
                    };
                  }),
                );
                const requests = yield* host.requests(run.id).pipe(Effect.orElseSucceed(() => []));
                return {
                  closed,
                  releases,
                  underway: Arr.filter(
                    [
                      ...runs,
                      ...Arr.map(requests, ({ title, url, body }) => ({
                        by: url,
                        keys: keysIn(body),
                        issues: issueNumbersIn(`${title}\n${body}`),
                      })),
                    ],
                    (one) => one.keys.length > 0 || one.issues.length > 0,
                  ),
                };
              }),
            });
      const sorted = sortOut(
        findings,
        new Set(window.runs),
        open,
        input.runs === "machine",
        matching,
      );
      const acted: Array<{ finding: Finding; outcome: Outcome }> = [];
      const effects: Array<FixEffect> = [];
      yield* filing(
        Effect.gen(function* () {
          for (const finding of sorted.kept.slice(0, MAX_FINDINGS)) {
            const fix = releasedFix(finding, matching, window.created ?? {});
            const target = targetOf(finding, open) ?? fix?.issue ?? null;
            const outcome = yield* Activity.make({
              name: `finding.${finding.key}`,
              success: OutcomeSchema,
              execute: (target === null
                ? host
                    .fileIssue({
                      runId: run.id,
                      title: finding.title,
                      body: Arr.join(
                        [
                          finding.body,
                          markerOf(finding.key),
                          `Filed by Collie's self-improve Run ${run.id} on ${window.machine}.`,
                        ],
                        "\n\n",
                      ),
                    })
                    .pipe(
                      Effect.map((filed) => {
                        const returned: Outcome = { kind: "filed", ...filed };
                        return returned;
                      }),
                    )
                : host
                    .commentIssue({
                      runId: run.id,
                      number: target.number,
                      body: commentOf({
                        finding,
                        runId: run.id,
                        machine: window.machine,
                        effect: fix?.effect ?? null,
                      }),
                    })
                    .pipe(
                      Effect.as<Outcome>({
                        kind: "commented",
                        number: target.number,
                        url: target.url,
                      }),
                    )
              ).pipe(
                Effect.catch((refusal) =>
                  Effect.succeed<Outcome>({ kind: "refused", reason: refusal.reason }),
                ),
              ),
            });
            acted.push({ finding, outcome });
            if (fix !== null) {
              effects.push(fix.effect);
            }
          }
        }),
      );

      const restarts = restartsOf(kept.earlier, kept.since, open);
      if (quiet && restarts.length === 0) {
        return `No Runs since ${window.since}`;
      }
      const outcomes = new Map(Arr.map(acted, ({ finding, outcome }) => [finding.key, outcome]));
      const issueNumber = (key: string) => {
        const outcome = outcomes.get(key);
        return outcome?.kind === "filed" || outcome?.kind === "commented" ? [outcome.number] : [];
      };
      const fresh = Arr.map(
        chosen(triaged.improvements, outcomes, bound, {
          findings: Arr.map(acted, ({ finding }) => finding),
          open,
          underway: matching.underway,
          cooldown: cooledDownIssues(kept.earlier, kept.since),
        }),
        ({ name, keys }) => ({
          name,
          issues: [...new Set(Arr.flatMap(keys, issueNumber))],
        }),
      );
      const restartedIssues = new Set(Arr.flatMap(restarts, ({ issues }) => issues));
      const freshUnique = Arr.filter(
        fresh,
        ({ issues }) => !Arr.some(issues, (number) => restartedIssues.has(number)),
      );
      const starting = [
        ...Arr.filter(restarts, ({ name }) => !Arr.some(freshUnique, (one) => one.name === name)),
        ...freshUnique,
      ].slice(0, bound);
      // WARNING: read by number, since the forge's open listing can lag the issues this Run just filed.
      const published =
        starting.length === 0
          ? Result.succeed([])
          : yield* Effect.result(
              Activity.make({
                name: "published",
                success: Opened,
                error: WorkflowError,
                execute: host
                  .issues(run.id, [...new Set(Arr.flatMap(starting, ({ issues }) => issues))])
                  .pipe(
                    Effect.map((issues) => Arr.map(issues, (issue) => ({ ...issue, keys: [] }))),
                  ),
              }),
            );
      const improvements: ReadonlyArray<Ended> = yield* Effect.all(
        Arr.map(starting, (improvement) =>
          improvementsStep(
            Effect.gen(function* () {
              if (Result.isFailure(published)) {
                return yield* published.failure;
              }
              const issues = Arr.flatMap(improvement.issues, (number) =>
                Arr.filter(published.success, (one) => one.number === number),
              );
              if (issues.length < improvement.issues.length) {
                return yield* new WorkflowError({
                  reason: "an issue it fixes could not be read back from the forge",
                });
              }
              const child = yield* children.start({
                invocation: `improvement-${improvement.name}`,
                workflow: "plan",
                input: {
                  goal: goalOf(issues),
                  // oxlint-disable-next-line unicorn/no-thenable -- plan's Input is named `then`
                  then: "implement",
                },
                ownTask: true,
              });
              return yield* children.result(child).pipe(
                Effect.as<Ended>({
                  name: improvement.name,
                  issues: improvement.issues,
                  runId: child.runId,
                  ended: "succeeded",
                }),
                Effect.catch((failure) =>
                  Effect.succeed<Ended>({
                    name: improvement.name,
                    issues: improvement.issues,
                    runId: child.runId,
                    ended: `failed: ${failure.reason}`,
                  }),
                ),
              );
            }).pipe(
              Effect.catch((failure) =>
                Effect.succeed<Ended>({
                  name: improvement.name,
                  issues: improvement.issues,
                  runId: null,
                  ended: `${FAILED_TO_START}: ${failure.reason}`,
                }),
              ),
            ),
            { item: improvement.name, items: Arr.map(starting, (one) => one.name) },
          ),
        ),
        { concurrency: "unbounded" },
      );

      yield* Activity.make({
        name: "summary",
        success: Schema.Void,
        error: WorkflowError,
        execute: FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) =>
            Effect.andThen(
              fs.writeFileString(`${place.dir}/improvements.json`, encodeKept(improvements)),
              fs.writeFileString(
                file,
                summaryOf({
                  runId: run.id,
                  since: window.since,
                  questions: window.questions,
                  acted,
                  improvements,
                  leftOut: [...triaged.left_out, ...sorted.leftOut],
                  effects,
                }),
              ),
            ),
          ),
          Effect.mapError((cause) => new WorkflowError({ reason: cause.message })),
        ),
      });
      const count = (kind: Outcome["kind"]) =>
        Arr.filter(acted, ({ outcome }) => outcome.kind === kind).length;
      const failed = Arr.filter(improvements, ({ ended }) => ended !== "succeeded").length;
      return `Filed ${count("filed")}, commented ${count("commented")}, refused ${count("refused")}; ${improvements.length} Improvements, ${failed} failed. ${file}`;
    }),
});
