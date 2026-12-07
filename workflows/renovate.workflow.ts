import * as Arr from "effect/Array";
import type { Agents } from "collie";
import {
  FindingSchema,
  Host,
  Run,
  WorkflowError,
  agentWork,
  ask,
  contentOf,
  defineWorkflow,
  forecast,
  mrUrlOf,
  step,
  stepFailed,
} from "collie";
import { Effect, Schema } from "effect";
import * as Activity from "effect/workflow/Activity";
import * as Workflow from "effect/workflow/Workflow";
import { WorkflowInstance } from "effect/workflow/WorkflowEngine";
import type { WorkflowEngine } from "effect/workflow/WorkflowEngine";
import onGitlab from "./renovate.gitlab.md" with { type: "text" };
import onGithub from "./renovate.github.md" with { type: "text" };
import { Assessed as Staging, claiming } from "./staging.ts";
import { HasLeftStep } from "./step-history.ts";

const text = Schema.String;

export const RenovateInput = Schema.Struct({
  inputs: Schema.Struct({ repository: text, team: text, issue: text }),
  run: Schema.Struct({ dir: text, id: text }),
  mr: Schema.Struct({ assignee: text }),
  merge_request: Schema.optionalKey(text),
  merge_operation: Schema.optionalKey(text),
  config: Schema.Struct({
    linear: Schema.Struct({ team: text }),
    renovate: Schema.Struct({ logs: text }),
  }),
});

const stepsOf = (markdown: string) => {
  const content = contentOf(markdown);
  return {
    track: content.template("track", RenovateInput.fields),
    assess: content.template("assess", RenovateInput.fields),
    batch: content.template("batch", RenovateInput.fields),
    stage: content.template("stage", RenovateInput.fields),
    approval: content.template("approval", RenovateInput.fields),
    merge: content.template("merge", RenovateInput.fields),
    release: content.template("release", RenovateInput.fields),
    record: content.template("record", RenovateInput.fields),
  };
};

export const RENOVATE_ON = { gitlab: stepsOf(onGitlab), github: stepsOf(onGithub) };

export const RENOVATE = RENOVATE_ON.gitlab;

const verdict = {
  verdict: Schema.Literals(["clean", "findings"]),
  findings: Schema.optionalKey(Schema.Array(FindingSchema)),
};

export const Tracked = Schema.Struct({
  ...verdict,
  issue: Schema.String.annotate({ description: "the Linear issue id this Run records itself on" }),
  issue_url: Schema.optionalKey(Schema.String),
  team: Schema.optionalKey(Schema.String),
  repository: Schema.optionalKey(Schema.String),
  created_issue: Schema.optionalKey(Schema.Boolean),
  picked_because: Schema.optionalKey(Schema.String).annotate({
    description: "which issue among several was taken, and why",
  }),
});

const Bump = Schema.Struct({
  iid: Schema.Union([Schema.Int, Schema.String]),
  title: Schema.optionalKey(Schema.String),
  bumps: Schema.optionalKey(Schema.String).annotate({ description: "pkg 1 -> 2" }),
  needs: Schema.optionalKey(Schema.String).annotate({ description: "nothing, or what it needs" }),
  risk: Schema.optionalKey(Schema.String).annotate({ description: "routine or migration" }),
});

const Assessed = Schema.Struct({
  ...verdict,
  merge_requests: Schema.optionalKey(Schema.Array(Bump)),
  consulted: Schema.optionalKey(Schema.Array(Schema.String)),
  up_to_date: Schema.Boolean.annotate({ description: "true where Renovate has opened nothing" }),
  is_package: Schema.Boolean.annotate({
    description: "true where this repository publishes from its tag pipeline and deploys nowhere",
  }),
  kind_evidence: Schema.optionalKey(Schema.String).annotate({
    description: "what said it is a package or an application",
  }),
  stage_jobs: Staging.fields.stage_jobs,
  applications: Staging.fields.applications,
});

const UNCLAIMED = {
  again: "Try again",
  without: "Renovate without a Helle claim",
  finish: "Finish",
} as const;

const earlierClaim = (runId: string, cwd: string) =>
  Effect.gen(function* () {
    const host = yield* Host;
    // WARNING: an earlier Claim journaled no result, so replay takes over nothing it would ask for.
    let declined = false;
    const held = yield* host
      .claim({
        runId,
        cwd,
        adopting: Effect.sync(() => {
          declined = true;
          return false;
        }),
        say: (line) => host.record(runId, line),
      })
      .pipe(
        Effect.catch((error) =>
          declined ? Effect.succeed({ unresolved: error.reason }) : Effect.fail(error),
        ),
      );
    if ("slugs" in held) {
      return held;
    }
    yield* host.record(
      runId,
      `◦ ${"none" in held ? held.none : held.unresolved} — carrying on without one`,
    );
    return { slugs: [] };
  });

const Batched = Schema.Struct({
  ...verdict,
  mr_url: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  included: Schema.optionalKey(Schema.Array(Schema.Union([Schema.Int, Schema.String]))),
  left_out: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        iid: Schema.Union([Schema.Int, Schema.String]),
        why: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  consulted: Schema.optionalKey(Schema.Array(Schema.String)),
});

const Staged = Schema.Struct({
  ...verdict,
  deploy_job: Schema.optionalKey(Schema.String),
  verified_by: Schema.optionalKey(Schema.String).annotate({
    description: "e2e-stage, smoke or manual check",
  }),
  verified: Schema.Boolean,
  blocked: Schema.optionalKey(Schema.String).annotate({
    description:
      "what stopped stage before it tested anything, and what would unblock it; absent where stage was tried",
  }),
  attempts: Schema.optionalKey(Schema.Int),
  rollbacks: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        to: Schema.String,
        why: Schema.optionalKey(Schema.String),
        fixed_by: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

const Approved = Schema.Struct({
  ...verdict,
  approved_by: Schema.optionalKey(Schema.Array(Schema.String)),
  head_sha: Schema.optionalKey(Schema.String),
});

export const Merged = Schema.Struct({
  ...verdict,
  remaining_requests: Schema.optionalKey(Schema.Array(Bump)),
  outcomes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        iid: Schema.Union([Schema.Int, Schema.String]),
        url: Schema.optionalKey(Schema.String),
        outcome: Schema.Literals(["merged", "closed", "deferred"]),
        reason: Schema.optionalKey(Schema.String),
        replacement: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  held_branches: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ branch: Schema.String, held_by: Schema.optionalKey(Schema.String) }),
    ),
  ),
  consulted: Schema.optionalKey(Schema.Array(Schema.String)),
});

export const Released = Schema.Struct({
  ...verdict,
  version: Schema.optionalKey(Schema.String).annotate({ description: "the tag, or empty" }),
  tagged: Schema.Boolean,
  release_url: Schema.optionalKey(Schema.String),
  is_package: Schema.optionalKey(Schema.Boolean),
  pipeline: Schema.optionalKey(Schema.String).annotate({
    description: "succeeded, not run, or waiting for production",
  }),
  prod_jobs: Schema.optionalKey(
    Schema.Array(Schema.Struct({ name: Schema.String, url: Schema.optionalKey(Schema.String) })),
  ).annotate({ description: "the production jobs left for the human to play" }),
  up_to_date: Schema.optionalKey(Schema.Boolean),
});

export const Recorded = Schema.Struct({
  ...verdict,
  issue: Schema.optionalKey(Schema.String),
  issue_url: Schema.optionalKey(Schema.String),
  checked_off: Schema.Boolean,
  status: Schema.Literals(["renovated", "renovated with exceptions", "up to date"]),
  exceptions: Schema.optionalKey(Schema.Array(Schema.String)),
});

export type Renovating = Run | Agents | Host | WorkflowEngine | WorkflowInstance;

export interface Landed {
  readonly dir: string;
  readonly forge: keyof typeof RENOVATE_ON;
  readonly url: string;
  readonly noun: string;
  readonly input: typeof RenovateInput.Type;
  readonly tracked: typeof Tracked.Type;
  readonly assessed: typeof Assessed.Type;
}

export interface Landing {
  readonly merge: (at: Landed) => Effect.Effect<typeof Merged.Type, WorkflowError, Renovating>;
  readonly release: (at: Landed) => Effect.Effect<typeof Released.Type, WorkflowError, Renovating>;
  readonly record: (
    at: Landed,
    released: typeof Released.Type,
  ) => Effect.Effect<typeof Recorded.Type, WorkflowError, Renovating>;
}

export const TRACKER = "track";

export const asRenovator = (at: Pick<Landed, "input">, operation: string) => ({
  operation: operation === "merge" ? (at.input.merge_operation ?? operation) : operation,
  agent: TRACKER,
  role: "renovate",
  input: { ...at.input, merge_request: at.input.merge_request ?? "" },
});

export const shippedLanding: Landing = {
  merge: (at) =>
    agentWork({
      ...asRenovator(at, "merge"),
      clears: [
        `approving the reviewed head of, and merging, Renovate's own ${at.noun}s on ${at.url}`,
        `merging this Run's batch ${at.noun} there once a teammate has approved it`,
        "using the forge's own commands as this step's content names them",
      ],
      instructions: RENOVATE_ON[at.forge].merge,
      output: Merged,
    }),
  release: (at) =>
    agentWork({
      ...asRenovator(at, "release"),
      clears: [
        `pushing an annotated version tag of ${at.url}'s default branch to origin`,
        "creating its release where the repository is a package",
        "watching the tag's pipeline, never playing a production deploy job",
      ],
      instructions: RENOVATE_ON[at.forge].release,
      output: Released,
    }),
  record: (at) =>
    agentWork({
      ...asRenovator(at, "record"),
      instructions: RENOVATE_ON[at.forge].record,
      output: Recorded,
    }),
};

const trackStep = step({
  id: "track",
  title: "Bind the Renovate issue",
  kind: "agent",
  role: "renovate",
  description: "Bind this renovation to the team's shared issue.",
});
const assessStep = step({
  id: "assess",
  title: "Assess",
  kind: "agent",
  role: "renovate",
  description: "Assess every Renovate merge request before changing shared work.",
});
const claimStep = step({
  id: "claim",
  title: "Claim",
  kind: "question",
  description: "Hold the deployment claim while shared work is changed.",
});
const batchStep = step({
  id: "batch",
  title: "Batch",
  kind: "agent",
  role: "renovate",
  description: "Gather an application's dependency updates into its batch branch.",
});
const stageStep = step({
  id: "stage",
  title: "Stage",
  kind: "agent",
  role: "renovate",
  description: "Prove the application's batch on stage.",
});
const approvalStep = step({
  id: "approval",
  title: "Approval",
  kind: "agent",
  role: "renovate",
  description: "Wait for another team member to approve the batch's current head.",
});
const mergeStep = step({
  id: "merge",
  title: "Merge",
  kind: "agent",
  role: "renovate",
  description: "Settle each Renovate merge request under the approval and branch safeguards.",
});
const tagStep = step({
  id: "tag",
  title: "Tag and watch the release",
  kind: "agent",
  role: "renovate",
  description: "Tag the merged updates and watch the release pipeline.",
});
const recordStep = step({
  id: "record",
  title: "Record the result",
  kind: "agent",
  role: "renovate",
  description: "Record the repository's result on the shared Renovate issue.",
});
const productionStep = step({
  id: "production",
  title: "Watch production",
  kind: "check",
  description: "Keep the claim until the forge shows production carries the merged updates.",
});

export const renovation = (landing: Landing = shippedLanding) =>
  defineWorkflow({
    id: "renovate",
    connections: {
      needs: {
        linear: { with: "Checks each repository off its Renovate issue" },
        gitlab: {
          with: "Assesses, merges and releases dependency updates",
        },
      },
    },
    title: "renovate — merge the month's dependency updates, tag, release and record it",
    description:
      "Lands a repository's Renovate updates: it assesses every Renovate Bot merge request or pull request, gathers an application's into one batch branch proven on stage under the shared claim and approved by a teammate, merges, tags and watches the release, then checks the repository off the team's shared Renovate issue in Linear.",
    input: Schema.Struct({
      repository: Schema.optionalKey(
        Schema.String.annotate({
          description:
            "A GitLab or GitHub URL, or an existing local checkout; empty is the checkout it started from",
        }),
      ),
      team: Schema.optionalKey(
        Schema.String.annotate({
          description:
            "The Linear team whose shared Renovate issue this Run records itself on; empty is the configured linear.team",
        }),
      ),
      issue: Schema.optionalKey(
        Schema.String.annotate({
          description:
            "The team's shared Renovate issue, where you already know it; empty finds it",
        }),
      ),
    }),
    output: Schema.String,
    agents: { harness: "claude", model: "default", effort: "high" },
    path: [trackStep, assessStep, claimStep, mergeStep, tagStep, recordStep, productionStep],
    hints: { repository: "repository" },
    checkout: "roaming",
    followUps: [
      {
        id: "recover",
        title: "Recover the retained claim",
        workflow: "self",
        when: "failed",
        inputs: { repository: "started-with", team: "started-with", issue: "started-with" },
        eligible: (facts) => facts.claim !== null,
      },
      {
        id: "renovate-again",
        title: "Renovate again",
        workflow: "self",
        when: "failed",
        inputs: { repository: "started-with", team: "started-with", issue: "started-with" },
        eligible: (facts) => facts.claim === null,
      },
    ],
    run: ({ input: asked }) =>
      Effect.gen(function* () {
        const host = yield* Host;
        const runId = (yield* Run).id;
        const place = yield* host.place(runId);
        const cwd = place.cwd;
        const inputs = {
          repository: asked.repository ?? "",
          team: asked.team ?? "",
          issue: asked.issue ?? "",
        };
        const forge = yield* host.mr({ cwd });
        if (!forge.ok || forge.provider === undefined) {
          const reason = forge.ok ? "this checkout's forge could not be read" : forge.reason;
          yield* host.record(runId, `nothing to renovate here: ${reason}`);
          return `nothing to renovate here: ${reason}`;
        }
        const steps = RENOVATE_ON[forge.provider];
        const input = {
          inputs,
          merge_request: "",
          run: { dir: place.dir, id: runId },
          mr: { assignee: forge.assignee },
          config: {
            linear: { team: yield* host.config("linear.team") },
            renovate: { logs: yield* host.config("renovate.logs") },
          },
        };
        const started = { input };
        const tracked = yield* trackStep(
          agentWork({
            ...asRenovator(started, "track"),
            permissions: "harness",
            instructions: steps.track,
            output: Tracked,
          }),
        );
        // WARNING: a long wait, resume or cycle rollover must not split the repository's issue across two.
        const bound = { input: { ...input, inputs: { ...inputs, issue: tracked.issue } } };
        const assessed = yield* assessStep(
          agentWork({
            ...asRenovator(bound, "assess"),
            instructions: steps.assess,
            output: Assessed,
          }),
        );
        const here: Landed = {
          ...bound,
          dir: place.dir,
          forge: forge.provider,
          url: forge.url ?? "",
          noun: forge.noun ?? "merge request",
          tracked,
          assessed,
        };
        const deploys = {
          applications: assessed.is_package ? [] : (assessed.applications ?? []),
          jobs: assessed.is_package
            ? []
            : [...(assessed.stage_jobs?.merge_request ?? []), ...(assessed.stage_jobs?.tag ?? [])],
        };
        // WARNING: record the decision before Claim so replay cannot mistake a new Claim for an earlier one.
        const earlier =
          !assessed.up_to_date &&
          (yield* Activity.make({
            name: "claim.earlier",
            success: Schema.Boolean,
            execute: (yield* HasLeftStep)(runId, claimStep.id),
          }));
        if (
          !earlier &&
          !assessed.is_package &&
          !assessed.up_to_date &&
          deploys.applications.length === 0 &&
          deploys.jobs.length === 0
        ) {
          return yield* new WorkflowError({
            reason: `${tracked.issue}: an application whose Assess names no application and no stage deploy job, so no Helle claim is taken and nothing is batched, staged or merged${assessed.kind_evidence ? `: ${assessed.kind_evidence}` : ""}`,
          });
        }
        if (!assessed.is_package && !assessed.up_to_date) {
          yield* forecast([
            trackStep,
            assessStep,
            claimStep,
            batchStep,
            stageStep,
            approvalStep,
            mergeStep,
            tagStep,
            recordStep,
            productionStep,
          ]);
        }

        if (assessed.up_to_date) {
          yield* host.record(runId, "nothing to renovate: Renovate has opened nothing here");
          const released = yield* tagStep(landing.release(here));
          const recorded = yield* recordStep(landing.record(here, released));
          return `${tracked.issue}: ${recorded.status}`;
        }

        // WARNING: the first thing that touches anything shared; the claim is held until the Run is settled.
        const held = yield* claimStep(
          earlier
            ? earlierClaim(runId, cwd)
            : claiming({
                runId,
                cwd,
                deploys,
                park: (reason) =>
                  Effect.gen(function* () {
                    const why = `${reason}. Repair it, then resume ${runId}.`;
                    yield* host.record(runId, why);
                    yield* stepFailed(why);
                    yield* host.parked(runId, why, "step-failed");
                    return yield* Workflow.suspend(yield* WorkflowInstance);
                  }),
                words: {
                  adopt:
                    "You already hold or are queued for a claim this renovation needs. Take it over?",
                  unclaimed: (why) =>
                    `${here.url || "This repository"} cannot hold the Helle claims its renovation needs: ${why}. Nothing is batched, staged or merged without them. ${UNCLAIMED.again} claims them again; ${UNCLAIMED.without} goes on holding none; ${UNCLAIMED.finish} stops here, with nothing merged.`,
                  again: UNCLAIMED.again,
                  without: UNCLAIMED.without,
                  finish: UNCLAIMED.finish,
                  went: (why) => `renovated without a Helle claim on the human's say: ${why}`,
                },
              })("claim"),
        );
        if (held === null) {
          return yield* new WorkflowError({
            reason: `${tracked.issue}: stopped without its Helle claims, so nothing was batched, staged or merged`,
          });
        }
        const claim = held.slugs.length > 0 ? Arr.join(held.slugs, ", ") : null;
        // WARNING: given back once work is finished, not before; holding it across a consultation stops a half-finished deploy.
        const finished = (outcome: string) =>
          (claim === null ? Effect.void : host.release(runId)).pipe(Effect.as(outcome));

        if (!assessed.is_package) {
          const batched = yield* batchStep(
            agentWork({
              ...asRenovator(here, "batch"),
              instructions: steps.batch,
              output: Batched,
            }),
          );
          const batch = mrUrlOf(batched.mr_url ?? "");
          if (batch !== null) {
            yield* host.mergeRequest(runId, batch);
          }
          const staging = (round: number) =>
            stageStep(
              agentWork({
                ...asRenovator(here, "stage"),
                operation: round === 1 ? "stage" : `stage-${round}`,
                clears: [
                  `playing, retrying and watching the stage deploy, e2e-stage and smoke jobs of ${here.url}'s pipelines`,
                  "rolling stage back to the newest tag whose production deploy succeeded, never a production job",
                ],
                instructions: steps.stage,
                output: Staged,
              }),
            );
          let staged = yield* staging(1);
          for (
            let round = 1;
            !staged.verified && staged.blocked !== undefined && batch !== null;
            round++
          ) {
            const answer = yield* stageStep(
              ask({
                name: round === 1 ? "stage-blocked" : `stage-blocked-${round}`,
                prompt: `Stage of ${batch} was blocked before it tested anything: ${staged.blocked}. Stage again once that is fixed, or leave the batch unmerged and open, with the claim kept for recovery. Nothing is merged before stage is proven.`,
                options: [
                  {
                    id: "stage-again",
                    detail:
                      "Runs the stage step again; approval and merge still wait for a proven stage.",
                    recommended: true,
                  },
                  {
                    id: "leave",
                    detail: `Fails this Run with nothing merged and ${batch} left open; the claim is kept for Recover the retained claim.`,
                  },
                ],
              }),
            );
            if (answer !== "stage-again") {
              return yield* new WorkflowError({
                reason: `${tracked.issue}: stage was blocked (${staged.blocked}), so nothing is merged and ${batch} is left open`,
              });
            }
            staged = yield* staging(round + 1);
          }
          // WARNING: nothing shows stage is back on its stable release, so the claim stays with this failed Run.
          if (!staged.verified) {
            return yield* new WorkflowError({
              reason:
                staged.blocked === undefined
                  ? `${tracked.issue}: stage was not verified, so nothing is merged`
                  : `${tracked.issue}: stage was blocked (${staged.blocked}) and the batch step named no ${here.noun}, so nothing is merged`,
            });
          }
          // WARNING: approved by another team member, never by the Run that wrote the batch.
          const approval = yield* approvalStep(
            agentWork({
              ...asRenovator(here, "approval"),
              instructions: steps.approval,
              output: Approved,
            }),
          );
          if ((approval.approved_by ?? []).length === 0) {
            yield* host.record(runId, "the batch was not approved, so nothing is merged");
            return yield* finished(`${tracked.issue}: the batch was not approved`);
          }
        } else {
          yield* host.record(
            runId,
            "a package has no batch branch: skipped batch, stage, approval",
          );
        }

        const pending = [...(assessed.merge_requests ?? [])];
        if (pending.length === 0) {
          yield* mergeStep(landing.merge(here));
        }
        for (let index = 0; index < pending.length; index++) {
          const current = pending[index]!;
          const merged = yield* mergeStep(
            landing.merge({
              ...here,
              input: {
                ...here.input,
                merge_request: String(current.iid),
                merge_operation: index === 0 ? "merge" : `merge-${index + 1}`,
              },
            }),
            { item: String(current.iid), items: Arr.map(pending, (one) => String(one.iid)) },
          );
          for (const discovered of merged.remaining_requests ?? []) {
            if (!Arr.some(pending, (one) => String(one.iid) === String(discovered.iid))) {
              pending.push(discovered);
            }
          }
        }
        const head =
          claim === null || assessed.is_package
            ? null
            : yield* Activity.make({
                name: "default-head",
                success: Schema.String,
                error: WorkflowError,
                execute: host.defaultHead(cwd),
              });
        const released = yield* tagStep(landing.release(here));
        const recorded = yield* recordStep(landing.record(here, released));
        const jobs = released.prod_jobs ?? [];
        const outcome = `${tracked.issue}: ${recorded.status}${released.version ? ` ${released.version}` : ""}`;
        if (claim === null || head === null) {
          const left = Arr.map(jobs, (job) => `\`${job.name}\`${job.url ? ` at ${job.url}` : ""}`);
          return yield* finished(
            left.length === 0
              ? outcome
              : `${outcome}; production jobs left to play: ${Arr.join(left, ", ")}`,
          );
        }
        // WARNING: the forge decides when production carries the merge, never the Output.
        const carried = yield* productionStep(
          host.awaitProduction({
            runId,
            cwd,
            sha: head,
            jobs,
            slug: claim,
            url: here.url,
          }),
        );
        if (!carried) {
          return yield* Workflow.suspend(yield* WorkflowInstance);
        }
        return yield* finished(`${outcome}; production carries it`);
      }),
  });

export default renovation();
