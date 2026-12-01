import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import {
  Host,
  IntegrationSchema,
  PrerequisiteStandingSchema,
  Run,
  TRANSIENT,
  WorkflowError,
  agentWork,
  contentOf,
  identityProblem,
  PlanOutputSchema,
  ROUNDS,
  criteriaIn,
  findingsIn,
  isSingleRepo,
  noProgress,
  orderedTicketsOf,
  owedLocally,
  planReposOf,
  renderApproved,
  step,
  stepFailed,
} from "collie";
import type { Integration, Place, Round, Slice } from "collie";
import { Effect, FileSystem, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { WorkflowInstance } from "effect/workflow/WorkflowEngine";
import * as Workflow from "effect/workflow/Workflow";
import * as Activity from "effect/workflow/Activity";
import markdown from "./implement.md" with { type: "text" };
import { remoteHead } from "./delivering.ts";

export const building = step({
  id: "build",
  title: "Build",
  description: "The implementer builds a ticket, or the whole of the work where there is one.",
  kind: "agent",
  role: "implementer",
});

export const planning = step({
  id: "plan",
  title: "Plan",
  description: "The implementer writes the work into the Run's plan before any of it is built.",
  kind: "agent",
  role: "implementer",
});

const BUILDER = "build";
const text = Schema.String;
const content = contentOf(markdown);
const Told = {
  inputs: Schema.Struct({ plan: text, plan_kind: text, repo: text, outcome: text }),
  run: Schema.Struct({ dir: text, id: text }),
  verify: text,
  ticket: Schema.Struct({ file: text, title: text }),
};
const prompts = {
  plan: content.template("plan", {
    inputs: Told.inputs,
    run: Told.run,
    verify: text,
    source: text,
    refusal: text,
  }),
  slice: content.template("slice", { ...Told, criteria: text, conflict: text, deciding: text }),
  recovery: content.template("slice.recovery", {
    ...Told,
    criteria: text,
    conflict: text,
    deciding: text,
    parent: text,
  }),
  fix: content.template("slice.fix", { ...Told, round: text, failures: text }),
};

export const sectionOf = (
  section: string,
  input: { readonly inputs: { readonly plan: string }; readonly run: { readonly dir: string } },
) =>
  pipe(
    content.sections.get(section) ?? "",
    Str.replaceAll("{{inputs.plan}}", input.inputs.plan),
    Str.replaceAll("{{run.dir}}", input.run.dir),
  );

export const inlinePlanRefusal = (
  plan: string,
  root: string,
  source: { readonly kind: string; readonly value: string },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stated = source.kind === "text" ? criteriaIn(source.value) : [];
    const read = yield* planReposOf(plan, root);
    if (read.refusal !== null) {
      return read.refusal.message;
    }
    const tickets = yield* orderedTicketsOf(plan);
    if (tickets.length === 0) {
      return `${plan}/issues/ holds no ticket`;
    }
    if (!isSingleRepo(read)) {
      return "its tickets name more than this checkout: give every ticket **Repo:** .";
    }
    const owned = new Set(Arr.flatMap(tickets, (one) => one.criteria));
    const unowned = Arr.dedupe(
      Arr.filter(
        [...criteriaIn(yield* fs.readFileString(`${plan}/SPEC.md`)), ...stated],
        (one) => !owned.has(one),
      ),
    );
    if (unowned.length > 0) {
      return `these criteria of SPEC.md or the work you were given are no ticket's: ${Arr.join(unowned, "; ")}. Copy each, word for word, into the ticket that answers it`;
    }
    if (source.kind !== "review") {
      return null;
    }
    const texts = yield* Effect.forEach(tickets, (one) =>
      fs.readFileString(`${plan}/issues/${one.file}`),
    );
    const dropped = Arr.filter(
      yield* findingsIn(source.value),
      (one) =>
        one.status !== "fixed" &&
        one.status !== "obsolete" &&
        !Arr.some(texts, Str.includes(one.title)),
    );
    return dropped.length === 0
      ? null
      : `these findings of the review are no ticket's: ${Arr.join(
          Arr.map(dropped, (one) => one.title),
          "; ",
        )}. Name each, word for word, in the ticket that fixes it`;
  }).pipe(Effect.catch((cause) => Effect.succeed(`${plan} cannot be read: ${cause.message}`)));

const RECOVERY: Slice = {
  file: "recovery",
  number: "",
  title: "the follow-up",
  blockedBy: [],
  checks: [],
  criteria: [],
  benchmark: null,
  prerequisites: [],
};

const SliceBuilt = Schema.Struct({
  changed: Schema.String.annotate({ description: "what this Slice changed, in one line" }),
  fixed_on_the_way: Schema.Array(Schema.String).annotate({
    description: "what you fixed that the ticket did not ask for, one line each",
  }),
  assumed: Schema.Array(Schema.String).annotate({
    description: "each decision the spec did not settle, and why, one sentence each",
  }),
  head: Schema.String.annotate({ description: "the commit you pushed last" }),
  disputed: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description: "each review finding you will not apply, and why",
    }),
  ),
});

const SliceSchema = Schema.Struct({
  file: text,
  number: text,
  title: text,
  blockedBy: Schema.Array(text),
  checks: Schema.Array(text),
  criteria: Schema.Array(text),
  benchmark: Schema.NullOr(text),
  prerequisites: Schema.Array(Schema.Struct({ run: text, change: Schema.NullOr(text) })),
});

const Checked = Schema.Struct({
  head: text,
  failures: Schema.Array(
    Schema.Struct({ key: text, files: Schema.NullOr(Schema.Array(text)), said: text }),
  ),
  changed: Schema.Array(text),
});

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make("git", [...args], { cwd, extendEnv: true }),
    );
    const read = (stream: typeof handle.stdout) => Stream.mkString(Stream.decodeText(stream));
    const [out, , code] = yield* Effect.all(
      [read(handle.stdout), read(handle.stderr), handle.exitCode],
      { concurrency: "unbounded" },
    );
    return code === 0 ? Str.trim(out) : null;
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => null),
  );

const short = (sha: string) => pipe(sha, Str.slice(0, 12));

export const slicePath = (ask: {
  readonly place: Place;
  readonly source: { readonly kind: string; readonly value: string };
  readonly recovery: string | undefined;
}) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const runId = (yield* Run).id;
    const { place } = ask;
    let source = ask.source;
    const cwd = place.cwd;
    // WARNING: an empty Input is one left out, so an empty recovery is new work.
    const recovers = ask.recovery === "" ? undefined : ask.recovery;
    const planned = source.kind !== "plan-dir" && recovers === undefined;
    const parent =
      recovers === undefined
        ? ""
        : (yield* host.place(Str.split(recovers, "/").at(-1) ?? recovers)).dir;
    let told = {
      inputs: {
        plan: source.value,
        plan_kind: source.kind,
        repo: place.options.repo ?? "",
        outcome: place.options.outcome ?? "",
      },
      run: { dir: place.dir, id: runId },
    };
    const checksNow = Effect.map(host.approved(runId), renderApproved);
    const parks = (name: string, why: string, cause: "no-progress" | "step-failed") =>
      Activity.make({
        name: `${name}.park`,
        execute: Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const marker = `${place.dir}/${name}.parked`;
          if (yield* fs.exists(marker).pipe(Effect.orDie)) {
            return yield* host.parked(runId, null);
          }
          yield* fs.writeFileString(marker, "").pipe(Effect.orDie);
          yield* host.record(runId, why);
          yield* stepFailed(why);
          yield* host.parked(runId, why, cause);
          return yield* Workflow.suspend(yield* WorkflowInstance);
        }),
      });

    const planFirst = Effect.gen(function* () {
      const planDir = `${place.dir}/plan`;
      let refusal = "";
      let last = "";
      let tries = 0;
      for (let n = 1; ; n++) {
        const operation = n === 1 ? "plan" : `plan-${n}`;
        yield* agentWork({
          operation,
          agent: BUILDER,
          role: "implementer",
          repairs: "until-no-progress",
          instructions: prompts.plan,
          input: {
            ...told,
            verify: yield* checksNow,
            source: sectionOf(`plan.${source.kind}`, told),
            refusal,
          },
          output: PlanOutputSchema,
        });
        const refused = yield* Activity.make({
          name: `${operation}.check`,
          success: Schema.NullOr(Schema.String),
          execute: inlinePlanRefusal(planDir, cwd, source),
        });
        if (refused === null) {
          return { kind: "plan-dir", value: planDir };
        }
        tries += 1;
        if (refused === last || tries >= ROUNDS) {
          yield* parks(
            operation,
            `the plan at ${planDir} cannot be built: ${refused}`,
            "no-progress",
          );
          [last, tries] = ["", 0];
        } else {
          last = refused;
        }
        refusal = `The plan you wrote cannot be built: ${pipe(refused, Str.replace(/\.+$/, ""))}. Correct it in place.`;
      }
    });
    if (planned) {
      source = yield* planning(planFirst);
      told = { ...told, inputs: { ...told.inputs, plan: source.value, plan_kind: source.kind } };
    }

    let readings = 0;
    const ticketsNow = Effect.suspend(() => {
      if (recovers !== undefined) {
        return Effect.succeed([RECOVERY]);
      }
      readings += 1;
      return Activity.make({
        name: `tickets.${readings}`,
        success: Schema.Array(SliceSchema),
        execute: orderedTicketsOf(
          source.value,
          place.options.repo ?? "",
          place.options.change ?? "",
        ),
      });
    });

    const needing = (one: Slice) => ({ runId, cwd, ticket: `${source.value}/issues/${one.file}` });
    let prerequisiteReads = 0;
    const landed = (one: Slice) =>
      Effect.suspend(() => {
        prerequisiteReads += 1;
        return Activity.make({
          name: `prerequisites.${prerequisiteReads}`,
          success: PrerequisiteStandingSchema,
          error: WorkflowError,
          execute: host.prerequisites(needing(one)),
        });
      }).pipe(Effect.map((standing) => standing._tag === "Landed"));
    let prerequisiteWaits = 0;
    const awaited = (one: Slice) =>
      Effect.gen(function* () {
        prerequisiteWaits += 1;
        const standing = yield* Activity.make({
          name: `prerequisites-wait.${prerequisiteWaits}`,
          success: PrerequisiteStandingSchema,
          error: WorkflowError,
          execute: Effect.gen(function* () {
            const standing = yield* host.awaitPrerequisites(needing(one));
            if (standing._tag === "Held") {
              return yield* Workflow.suspend(yield* WorkflowInstance);
            }
            return standing;
          }),
        });
        if (standing._tag === "Never") {
          yield* parks(
            `${one.file}.prerequisites-${prerequisiteWaits}`,
            `${one.file}: ${standing.why}. Correct it, then resume ${runId}.`,
            "step-failed",
          );
        }
      });
    const pickable = (tickets: ReadonlyArray<Slice>, done: ReadonlySet<string>) =>
      Effect.gen(function* () {
        for (;;) {
          const left = Arr.filter(tickets, (one) => !done.has(one.file));
          if (left.length === 0) {
            return undefined;
          }
          const unblocked = Arr.filter(left, (one) =>
            Arr.every(one.blockedBy, (id) => !Arr.some(left, (other) => other.number === id)),
          );
          for (const one of unblocked) {
            if (one.prerequisites.length === 0 || (yield* landed(one))) {
              return one;
            }
          }
          const waiting = unblocked[0];
          if (waiting === undefined) {
            return yield* new WorkflowError({
              reason: `these tickets block each other, so none of them can be built first: ${Arr.join(
                Arr.map(left, (one) => one.file),
                ", ",
              )}`,
            });
          }
          yield* building(awaited(waiting), {
            item: waiting.file,
            items: Arr.map(tickets, (one) => one.file),
          });
        }
      });

    let integrations = 0;
    const integrateNow = Effect.gen(function* () {
      integrations += 1;
      const done: Integration = yield* Activity.make({
        name: `integrate.${integrations}`,
        success: IntegrationSchema,
        execute: Effect.gen(function* () {
          const done = yield* host.integrate(runId, cwd);
          if (done.status !== "unavailable") {
            return done;
          }
          yield* host.record(runId, `not integrated: ${done.reason}`);
          yield* host.parked(
            runId,
            `not integrated: ${pipe(done.reason, Str.replace(/\.+$/, ""))}. Resume ${runId} once it can be read.`,
          );
          return yield* Workflow.suspend(yield* WorkflowInstance);
        }),
      });
      yield* host.parked(runId, null);
      if (done.status === "waiting") {
        yield* host.record(runId, `not integrated: ${done.reason}`);
      }
      return done.status === "conflicted"
        ? `Collie merged ${done.ref} (${done.sha}) into this branch, and the merge stopped on conflicts in: ${Arr.join(done.files, ", ")}. Finish that merge first: resolve those files, \`git add\` them and \`git commit --no-edit\`. Never rebase, reset or abort it.`
        : "";
    });

    const checked = (name: string, since: string) =>
      Activity.make({
        name,
        success: Checked,
        error: WorkflowError,
        execute: Effect.gen(function* () {
          const head = (yield* host.evidence(runId, cwd)).final.head_sha;
          const failures: Array<(typeof Checked.Type.failures)[number]> = [];
          const branch = (yield* git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])) ?? "";
          const remote = yield* remoteHead(cwd, branch).pipe(
            Effect.flatMap((read) =>
              read.ok ? Effect.succeed(read.head) : Effect.fail(read.reason),
            ),
            Effect.retry(TRANSIENT),
            Effect.catch((reason) =>
              Effect.gen(function* () {
                const why = `Cannot read ${branch}'s head on origin: ${reason}. Repair it, then resume ${runId}.`;
                yield* host.record(runId, why);
                yield* host.parked(runId, why, "forge-unavailable");
                return yield* Workflow.suspend(yield* WorkflowInstance);
              }),
            ),
          );
          if (remote !== head) {
            failures.push({
              key: "unpushed",
              files: null,
              said: `Your head ${short(head)} is not what origin has for ${branch || "this checkout's branch"} (${remote === null ? "nothing" : short(remote)}): push it with \`collie run publish ${runId} --push-only --skip-ci --request-id <request>\`.`,
            });
          }
          const checks = yield* host.approved(runId);
          if (checks.length === 0) {
            failures.push({
              key: "no-checks",
              files: null,
              said: `This Run names no Check. Name the commands that prove work in this repository, each with \`collie run intent verification ${runId} --name <name> [--cwd <dir>] -- <command>\`.`,
            });
          }
          for (const spec of owedLocally(checks)) {
            const ran = yield* host.verify({ runId, name: spec.name, cwd, pass: "gate" });
            if (ran.result === "pass") {
              continue;
            }
            const tests = ran.failed ?? [];
            failures.push({
              key: `check:${spec.name}`,
              files: tests.length === 0 ? null : Arr.dedupe(Arr.map(tests, (one) => one.file)),
              said: `Check ${spec.name} was ${ran.result} (exit ${ran.exit}) at ${short(head)}${
                tests.length === 0
                  ? ""
                  : `, failing ${Arr.join(
                      Arr.map(tests, (one) => `${one.file}: ${one.name}`),
                      "; ",
                    )}`
              }. Read its output with \`collie run read ${runId} verification:${ran.id}\`.`,
            });
          }
          // WARNING: a diff that cannot be read counts as no change; the park it may cause is resumed with a fresh budget.
          const changed =
            since === "" || since === head
              ? null
              : yield* git(cwd, ["diff", "--name-only", since, head]);
          return {
            head,
            failures,
            changed: changed === null || changed === "" ? [] : Str.split(changed, "\n"),
          };
        }),
      });

    const accepted: Array<string> = [];
    const done = new Set<string>();
    let holder: { readonly agent: string; readonly last: string } | null = null;
    const buildSlice = (ticket: Slice) =>
      Effect.gen(function* () {
        const stem = pipe(ticket.file, Str.replace(/\.md$/, ""));
        const agent = holder === null ? BUILDER : `${BUILDER}-${stem}`;
        const about = { ticket: { file: ticket.file, title: ticket.title } };
        const doing = {
          agent,
          role: "implementer",
          pushes: true,
          repairs: "until-no-progress",
          output: SliceBuilt,
        } as const;
        yield* host.checkpoint(runId, { ticket: ticket.file, status: "started", claims: [] });
        const conflict = yield* integrateNow;
        const first = {
          ...doing,
          operation: ticket.file,
          instructions: recovers === undefined ? prompts.slice : prompts.recovery,
          input: {
            parent,
            ...told,
            ...about,
            verify: yield* checksNow,
            criteria:
              ticket.criteria.length === 0
                ? "None beyond what the ticket says."
                : Arr.join(
                    Arr.map(ticket.criteria, (one) => `- ${one}`),
                    "\n",
                  ),
            conflict,
            deciding:
              place.task === null
                ? ""
                : ` and on the Task, where the agents that build it read it: \`collie_do\` with \`{"kind":"task_decision","task":"${place.task}","text":"<the assumption>"}\``,
          },
        };
        const handOver = {
          slice: true,
          ticket: ticket.file,
          accepted: [...accepted],
          checks: ticket.checks,
        } as const;
        // WARNING: the agent that planned builds Slice 1; a plan written elsewhere goes to a fresh agent with the Hand-over.
        let built = yield* holder === null
          ? agentWork(planned ? first : { ...first, handOver })
          : agentWork({
              ...first,
              takesOver: { agent: holder.agent, why: `finished ${holder.last}` },
              handOver,
            });
        let last = ticket.file;
        let rounds: Array<Round> = [];
        let since = "";
        for (let n = 1; ; n++) {
          const now = yield* checked(`${stem}.round-${n}.checks`, since);
          if (now.failures.length === 0) {
            break;
          }
          rounds.push({
            head: now.head,
            failures: Arr.map(now.failures, ({ key, files }) => ({ key, files })),
            changedSinceLast: now.changed,
          });
          const stop = noProgress(rounds);
          if (stop !== null) {
            yield* parks(`${stem}.round-${n}`, `${ticket.file}: ${stop}`, "no-progress");
            rounds = [];
          }
          since = now.head;
          last = `${stem}.round-${n + 1}`;
          built = yield* agentWork({
            ...doing,
            operation: last,
            instructions: prompts.fix,
            input: {
              ...told,
              ...about,
              verify: yield* checksNow,
              round: String(n + 1),
              failures: Arr.join(
                Arr.map(now.failures, (one) => `- ${one.said}`),
                "\n",
              ),
            },
          });
        }
        holder = { agent, last };
        accepted.push(`${ticket.file} — ${built.changed}`);
        done.add(ticket.file);
        yield* host.checkpoint(runId, {
          ticket: ticket.file,
          status: "done",
          claims: [ticket.title],
        });
      });

    let tickets: ReadonlyArray<Slice> = yield* ticketsNow;
    for (;;) {
      const clash = identityProblem(Arr.map(tickets, (one) => one.file));
      if (clash !== null) {
        return yield* new WorkflowError({ reason: clash });
      }
      const ticket = yield* pickable(tickets, done);
      if (ticket === undefined) {
        break;
      }
      yield* building(buildSlice(ticket), {
        item: ticket.file,
        items: Arr.map(tickets, (one) => one.file),
      });
      tickets = yield* ticketsNow;
    }
    if (accepted.length === 0) {
      return yield* new WorkflowError({ reason: `${source.value}/issues/ holds no ticket` });
    }
    return Arr.join(
      [`${accepted.length} Slice(s) accepted:`, ...Arr.map(accepted, (one) => `- ${one}`)],
      "\n",
    );
  });
