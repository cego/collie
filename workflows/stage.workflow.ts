import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import {
  Host,
  HoldersSchema,
  ReviewHeadSchema,
  ReviewStandingSchema,
  Run,
  WorkflowError,
  agentWork,
  ask,
  contentOf,
  defineWorkflow,
  forecast,
  forgeOfRef,
  mrSet,
  mrUrlOf,
  readMrRef,
  step,
} from "collie";
import type { Holders, ParkCause } from "collie";
import { Effect, Schema } from "effect";
import * as Activity from "effect/workflow/Activity";
import * as Workflow from "effect/workflow/Workflow";
import { WorkflowInstance } from "effect/workflow/WorkflowEngine";
import { IMPLEMENTER } from "./reviewing.ts";
import {
  Assessed,
  RolledBack,
  StagedMergeRequest,
  claiming,
  fitting,
  invocationFor,
  nth,
  plays,
  quoted,
  runOn,
  short,
  staging,
  startedWithOne,
} from "./staging.ts";
import type { SetMember } from "./staging.ts";
import onGitlab from "./stage.gitlab.md" with { type: "text" };
import onGithub from "./stage.github.md" with { type: "text" };

const text = Schema.String;

export const StageInput = Schema.Struct({
  inputs: Schema.Struct({ mr: text }),
  run: Schema.Struct({ dir: text, id: text }),
  repository: text,
  head: text,
  stage_jobs: text,
  failure: text,
});

const stepsOf = (markdown: string) => {
  const content = contentOf(markdown);
  return {
    assess: content.template("assess", StageInput.fields),
    stage: content.template("stage", StageInput.fields),
    unstage: content.template("unstage", StageInput.fields),
  };
};

export const STAGE_ON = { gitlab: stepsOf(onGitlab), github: stepsOf(onGithub) };

const naming =
  (clears: (url: string, jobs: string) => Array<string>) =>
  (url: string, jobs: ReadonlyArray<string>) =>
    fitting(clears(url, quoted(jobs)), clears(url, `the ${jobs.length} stage jobs its task names`));

export const STAGE_CLEARS = {
  stage: naming((url, jobs) => [
    `playing, retrying and watching ${jobs} of ${url}'s merge request pipeline, and the stage check jobs (e2e-stage, smoke or the like) that follow them`,
    `rolling back only the stage environments those jobs deploy to on ${url}, to the newest release production carries`,
    "never a production job",
  ]),
  unstage: naming((url, jobs) => [
    `rolling back only the stage environments ${jobs} deployed to on ${url}, to the newest release production carries, never a production job`,
  ]),
};

export const STAGER = "stage";

const STAGED = { done: "Done", again: "Stage again", leave: "Leave it on stage" } as const;
const FINISHED = "finished";
const CLAIMS = { wait: "Wait for all", free: "Stage what is free", finish: "Finish" } as const;

type Read = Extract<Holders, { readonly _tag: "Read" }>;

const named = (holders: ReadonlyMap<string, string>) =>
  Arr.join(
    Arr.map([...holders], ([slug, holder]) => `${slug} (${holder})`),
    ", ",
  );

const holding = (read: Read, held: ReadonlySet<string>) =>
  Arr.map(
    Arr.filter(read.applications, (one) => Arr.every(one.needs, (slug) => held.has(slug))),
    (one) => one.name,
  );

const jobsOf = (read: Read, jobs: ReadonlyArray<string>, applications: ReadonlyArray<string>) =>
  Arr.filter(jobs, (job) => {
    const named =
      Option.getOrUndefined(Arr.findFirst(read.jobs, (one) => one.name === job))?.applications ??
      [];
    const owners = named.length > 0 ? named : Arr.map(read.applications, (one) => one.name);
    return Arr.every(owners, (owner) => applications.includes(owner));
  });

const freeDeploys = (
  read: Read,
  jobs: ReadonlyArray<string>,
  others: ReadonlyMap<string, string>,
) => {
  const applications = holding(
    read,
    new Set(
      Arr.filter(
        Arr.map(read.projects, (one) => one.slug),
        (slug) => !others.has(slug),
      ),
    ),
  );
  return { applications, jobs: jobsOf(read, jobs, applications) };
};

const UNCLAIMED = {
  again: "Try again",
  without: "Stage without a Helle claim",
  finish: "Finish",
} as const;

const checkingOut = step({
  id: "checkout",
  title: "Checkout",
  description: "The merge request's branch, checked out for this Run to work in.",
  kind: "check",
});
const assess = step({
  id: "assess",
  title: "Assess",
  description: "Whether the repository is an application, and its merge request's stage jobs.",
  kind: "agent",
  role: "implementer",
});
const helleClaim = step({
  id: "claim",
  title: "Helle claim",
  description: "The Helle projects stage deploys under, held before anything goes on stage.",
  kind: "question",
});
const putOnStage = step({
  id: "stage",
  title: "Stage",
  description:
    "The merge request's own pipeline deploys its head to stage, and Collie reads stage back.",
  kind: "agent",
  role: "implementer",
});
const testing = step({
  id: "staged",
  title: "Test on stage",
  description: "You test the head on stage, then say Done, Stage again or Leave it on stage.",
  kind: "question",
});
const rollBack = step({
  id: "unstage",
  title: "Roll stage back",
  description: "Stage goes back to what production carries, and Collie proves it off.",
  kind: "agent",
  role: "implementer",
});

const stageRuns = step({
  id: "stage-runs",
  title: "Stage Runs",
  description: "One Stage Run per merge request of the set.",
  kind: "workflow",
});

const stageEach = (members: ReadonlyArray<SetMember>) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const runId = (yield* Run).id;
    yield* forecast([stageRuns]);
    const items = Arr.map(members, (member) => invocationFor("stage", member));
    const ended = yield* Effect.forEach(
      members,
      (member) =>
        Effect.gen(function* () {
          const ran = yield* stageRuns(runOn("stage", member), {
            item: invocationFor("stage", member),
            items,
          });
          const line = `${member.url} ${ran.ok ? "staged" : "failed"}: ${ran.said}`;
          yield* host.record(runId, line);
          return { ok: ran.ok, line };
        }),
      { concurrency: "unbounded" },
    );
    const failed = Arr.filter(ended, (one) => !one.ok).length;
    const said = `${ended.length - failed} staged, ${failed} failed: ${Arr.join(
      Arr.map(ended, (one) => one.line),
      "; ",
    )}`;
    if (failed > 0) {
      return yield* new WorkflowError({ reason: said });
    }
    return said;
  });

export default defineWorkflow({
  shipsOnStart: "stage",
  connections: {
    needs: {
      helle: { with: "Holds the stage environment" },
      gitlab: { with: "Reads the merge request and runs its stage and rollback jobs" },
    },
  },
  id: "stage",
  title: "stage — put an open merge request on stage for testing, unmerged",
  description:
    "Puts one open merge request's head on stage for testing, unmerged, and does nothing more: it asks for no approval, answered comments, passed pipeline or Go, and never merges, tags, posts or deploys to production. It claims the Helle projects stage deploys under, plays the merge request pipeline's stage jobs, proves every stage environment carries the head, and holds stage until the human says Done, which rolls it back, Stage again, or Leave it on stage. Given several, it stages each by a Stage Run of its own.",
  input: Schema.Struct({
    mr: Schema.String.annotate({
      description:
        "The merge request or pull request to stage, or several, separated by spaces or commas",
    }),
  }),
  output: Schema.String,
  agents: { roles: { implementer: IMPLEMENTER } },
  hints: { mr: "diff-target" },
  path: [checkingOut, assess, helleClaim, putOnStage, testing, rollBack],
  followUps: [
    {
      id: "stage-again",
      title: "Stage again",
      workflow: "self",
      when: "failed",
      inputs: { mr: "started-with" },
      eligible: startedWithOne,
    },
  ],
  run: ({ input: asked }) =>
    Effect.gen(function* () {
      const host = yield* Host;
      const runId = (yield* Run).id;
      const fail = (reason: string) => new WorkflowError({ reason });
      const park = (reason: string, cause?: ParkCause) =>
        Effect.gen(function* () {
          const why = `${reason}. Repair it, then resume ${runId}.`;
          yield* host.record(runId, why);
          yield* host.parked(runId, why, cause);
          return yield* Workflow.suspend(yield* WorkflowInstance);
        });

      const set = mrSet(asked.mr);
      if (set !== null && "unresolved" in set) {
        return yield* fail(
          `${set.unresolved} is not a merge request this Run can find, so nothing was staged`,
        );
      }
      const shared = yield* Activity.make({
        name: "shared-target",
        success: Schema.NullOr(Schema.String),
        execute: Effect.gen(function* () {
          const { cwd } = yield* host.place(runId);
          for (const given of set === null ? [asked.mr] : Arr.map(set.mrs, (one) => one.target)) {
            const found = yield* host.sharedTarget(given, cwd);
            if (found !== null) {
              return found.branch;
            }
          }
          return null;
        }),
      });
      if (shared !== null) {
        return yield* fail(`Release and Stage happen on ${shared}'s final merge request`);
      }
      if (set !== null && set.mrs.length > 1) {
        return yield* stageEach(set.mrs);
      }
      const said = set === null ? asked.mr : set.mrs[0]!.target;
      const ref = readMrRef(said);
      const mr = ref === null ? null : mrUrlOf(ref);
      if (ref === null || mr === null) {
        return yield* fail(`${said || "an empty mr"} is not a merge request this Run can find`);
      }
      yield* host.mergeRequest(runId, mr);
      const { cwd } = yield* checkingOut(
        Effect.gen(function* () {
          const checkout = yield* Activity.make({
            name: "checkout",
            success: Schema.Union([
              Schema.Struct({ cwd: Schema.String, branch: Schema.String }),
              Schema.Struct({ refused: Schema.String }),
            ]),
            // WARNING: stage commits and pushes nothing, so the waiting Run's checkout will do.
            execute: host.checkoutReviewed(runId, { inStarter: true }),
          });
          if ("refused" in checkout) {
            return yield* fail(`${mr} has no checkout to stage from: ${checkout.refused}`);
          }
          return checkout;
        }),
      );
      const place = yield* host.place(runId);
      const steps = STAGE_ON[forgeOfRef(ref)];
      const url = `https://${ref.project ?? ""}`;
      const input = {
        inputs: { mr },
        run: { dir: place.dir, id: runId },
        repository: url,
        head: "",
        stage_jobs: "",
        failure: "",
      };
      const as = (operation: string) => ({
        operation,
        agent: STAGER,
        role: "implementer",
        input,
      });

      const start = yield* Activity.make({
        name: "start",
        success: ReviewStandingSchema,
        error: WorkflowError,
        execute: host.review({ runId, cwd, proved: "", seen: [] }),
      });
      if (start._tag === "Unreadable") {
        return yield* fail(`${mr} could not be read: ${start.reason}`);
      }
      if (start._tag === "Merged") {
        return yield* fail(`${mr} is merged, so its stage is its release's: nothing was staged`);
      }
      if (start._tag === "Closed") {
        return yield* fail(`${mr} is closed, so nothing was staged`);
      }

      const assessed = yield* assess(
        agentWork({
          ...as("assess"),
          instructions: steps.assess,
          output: Assessed,
        }),
      );
      const evidence = assessed.kind_evidence ? `: ${assessed.kind_evidence}` : "";
      if (assessed.is_package) {
        return yield* fail(`${mr} is a package, so there is nothing to stage${evidence}`);
      }
      const jobs = assessed.stage_jobs?.merge_request ?? [];
      if (jobs.length === 0) {
        return yield* fail(
          `${mr} is an application with no stage deploy job on its merge request's pipeline, so nothing was staged${evidence}`,
        );
      }

      const moveTo = (name: string, head: string) =>
        Activity.make({
          name,
          success: Schema.String,
          error: WorkflowError,
          execute: Effect.gen(function* () {
            const read = yield* host.readMergeRequest({ cwd, mr });
            if (read._tag === "Unreadable") {
              return yield* park(`Cannot read ${mr}'s branches: ${read.why}`);
            }
            if (read.source === "") {
              return yield* park(
                `Cannot align ${mr}'s checkout: its source branch is not confirmed`,
              );
            }
            const moved = yield* host.fastForward({ runId, cwd, head, branch: read.source });
            if (moved._tag === "Refused") {
              return yield* park(moved.why, moved.cause);
            }
            return moved.head;
          }),
        });
      yield* moveTo("fast-forward", "head" in start ? start.head : "");

      const deploys = { applications: assessed.applications ?? [], jobs };
      const claimed = claiming({
        runId,
        cwd,
        deploys,
        park,
        words: {
          adopt: "You already hold or are queued for a claim this stage needs. Take it over?",
          humansSay: { grant: "stage", on: "all" },
          unclaimed: (why, retaining) =>
            retaining
              ? `${mr} cannot refresh its Helle claims: ${why}. Its existing claims stay held. ${UNCLAIMED.again} tries the refresh again; ${UNCLAIMED.without} stages only the applications it already holds; ${UNCLAIMED.finish} rolls stage back before giving its claims back.`
              : `${mr} cannot hold the Helle claims its stage needs: ${why}. Nothing goes on stage without them. ${UNCLAIMED.again} claims them again; ${UNCLAIMED.without} goes on holding none; ${UNCLAIMED.finish} stops here.`,
          ...UNCLAIMED,
          went: (why, retaining) =>
            retaining
              ? `staged with existing Helle claims only on the human's say: ${why}`
              : `staged without a Helle claim on the human's say: ${why}`,
        },
      });

      const holders = yield* Activity.make({
        name: "holders",
        success: HoldersSchema,
        error: WorkflowError,
        execute: host.holders({ runId, cwd, deploys }),
      }).pipe(Effect.result);
      const read =
        holders._tag === "Success" && holders.success._tag === "Read" ? holders.success : null;
      const others = new Map<string, string>(
        Arr.flatMap(read?.projects ?? [], (one) =>
          one.holder === null ? [] : [[one.slug, one.holder] as const],
        ),
      );
      const freeNow = read === null ? null : freeDeploys(read, jobs, others);
      let free = false;
      const first = yield* helleClaim(
        Effect.gen(function* () {
          if (freeNow !== null && others.size > 0) {
            const offered = freeNow.jobs.length > 0;
            const answer = yield* ask({
              name: "claims-1",
              humansSay: "stage",
              prompt: `${mr}'s stage needs Helle projects someone else holds: ${named(others)}. ${CLAIMS.wait} queues for every project and stages everything once all are handed over${offered ? `; ${CLAIMS.free} takes only what is free and stages only ${Arr.join(freeNow.applications, ", ")}, leaving every other application's stage as it is` : ""}; ${CLAIMS.finish} stops here, claiming nothing.`,
              options: offered
                ? [CLAIMS.wait, { id: CLAIMS.free, recommended: true }, CLAIMS.finish]
                : [{ id: CLAIMS.wait, recommended: true }, CLAIMS.finish],
            });
            if (answer === CLAIMS.finish) {
              return null;
            }
            free = answer === CLAIMS.free;
          }
          return yield* claimed(
            "claim",
            free && freeNow !== null ? { deploys: freeNow, free: true } : {},
          );
        }),
      );
      if (first === null) {
        return `${mr} was not staged`;
      }
      if (first.left === undefined) {
        free = false;
      }
      const held = new Set(first.slugs);
      const take = (claim: { readonly left?: ReadonlyArray<{ slug: string; holder: string }> }) => {
        for (const one of claim.left ?? []) {
          others.set(one.slug, one.holder);
        }
        for (const slug of held) {
          others.delete(slug);
        }
      };
      take(first);
      const staged = () => (free && read !== null ? holding(read, held) : deploys.applications);
      const playing = () => (free && read !== null ? jobsOf(read, jobs, staged()) : jobs);
      const giveBack = Effect.suspend(() =>
        held.size === 0
          ? Effect.void
          : Activity.make({
              name: "give-back",
              execute: Effect.flatMap(host.release(runId), (kept) =>
                kept.length === 0
                  ? Effect.void
                  : park(
                      `Helle would not take back ${Arr.join(kept, ", ")}, which this Run still holds`,
                    ),
              ),
            }),
      );
      if (playing().length === 0) {
        yield* giveBack;
        return `${mr} was not staged: someone else took every project it was to stage`;
      }

      const stage = staging({
        runId,
        cwd,
        jobs,
        links: true,
        stage: (name, head, only) =>
          agentWork({
            ...as(name),
            input: { ...input, head, stage_jobs: quoted(only) },
            clears: STAGE_CLEARS.stage(url, only),
            instructions: steps.stage,
            output: StagedMergeRequest,
          }),
        unstage: (name, head, failure, played) =>
          agentWork({
            ...as(name),
            input: { ...input, head, failure, stage_jobs: quoted(played) },
            clears: STAGE_CLEARS.unstage(url, played),
            instructions: steps.unstage,
            output: RolledBack,
          }),
      });
      let asks = 0;
      for (let n = 1; ; n++) {
        const { head, read: onStage } = yield* putOnStage(
          Effect.gen(function* () {
            // WARNING: hours may pass since the head was read, waiting on claims or the human; read it again.
            const now = yield* Activity.make({
              name: `head.${n}`,
              success: ReviewHeadSchema,
              execute: host
                .reviewHead({ runId, cwd, commits: [] })
                .pipe(Effect.catch((failed) => park(failed.reason))),
            });
            const head = yield* moveTo(`fast-forward.${n}`, now.head);
            const { read } = yield* stage.put(nth("stage", n), head, playing());
            return { head, read };
          }),
          { round: n },
        );
        if (onStage._tag === "Moved") {
          yield* host.record(
            runId,
            `the head moved from ${short(head)} to ${short(onStage.head)} before stage was proved, so that head is staged instead`,
          );
          continue;
        }
        if (onStage._tag === "Failed") {
          const failed = `stage of ${mr} at ${short(head)} failed: ${onStage.why}`;
          yield* rollBack(stage.off(nth("unstage", n), onStage.why, failed));
          yield* giveBack;
          return yield* fail(`${failed}; stage is back on what production carries`);
        }
        asks += 1;
        const leftApps = Arr.filter(deploys.applications, (app) => !staged().includes(app));
        const leftOff =
          leftApps.length === 0
            ? ""
            : ` Left off stage: ${Arr.join(leftApps, ", ")}. Their Helle projects are held by others: ${named(others)}.`;
        const holds =
          held.size === 0
            ? "This Run holds no Helle claim."
            : `This Run holds the Helle claims of ${Arr.join([...held], ", ")}.`;
        const answer = yield* testing(
          Effect.gen(function* () {
            const answer = yield* ask({
              name: `staged-${asks}`,
              humansSay: "stage",
              prompt: `Stage carries ${mr} at \`${short(head)}\` for testing, unmerged: ${plays(onStage.jobs)}.${leftOff} ${holds} Test it there, then: ${STAGED.done} rolls stage back and gives the claims back; ${STAGED.again} stages the merge request's head as it is then, keeping the claims${leftApps.length === 0 ? "" : " and taking any left-off project that is free by then"}; ${STAGED.leave} gives the claims back and leaves stage as it is.`,
              options: [{ id: STAGED.done, recommended: true }, STAGED.again, STAGED.leave],
            });
            if (answer === STAGED.again && leftApps.length > 0 && read !== null) {
              const more = yield* claimed(`staged-${asks}.claim`, {
                deploys,
                free: true,
                retaining: true,
              });
              if (more === null) {
                return FINISHED;
              }
              if (more.left !== undefined) {
                for (const slug of more.slugs) {
                  held.add(slug);
                }
                take(more);
              }
            }
            return answer;
          }),
          { round: asks },
        );
        if (answer === STAGED.again) {
          continue;
        }
        if (answer === STAGED.leave) {
          yield* giveBack;
          return `stage carries ${mr} at ${short(head)}, unmerged`;
        }
        yield* rollBack(
          stage.off(
            nth("unstage", n),
            answer === FINISHED
              ? `the human finished testing ${mr}`
              : `the human is done testing ${mr}`,
            `${mr} was staged at ${short(head)} for testing`,
          ),
        );
        yield* giveBack;
        return `${mr} was staged at ${short(head)} for testing; stage is rolled back`;
      }
    }),
});
