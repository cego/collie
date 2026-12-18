import * as Str from "effect/String";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import {
  AnswerSchema,
  PublicAnswerSchema,
  CONFLICTS,
  FindingSchema,
  FixOutputSchema,
  SavedAlignmentSchema,
  Host,
  MergeGoGrantSchema,
  MergeOutcomeSchema,
  ProductionReadSchema,
  ReviewStandingSchema,
  RollbackReadSchema,
  Run,
  SettledAnswersSchema,
  TagReadSchema,
  TakeoverSchema,
  WorkflowError,
  agentWork,
  ask,
  contentOf,
  defineWorkflow,
  forecast,
  forgeOfRef,
  formatFindings,
  MergeRequestReadSchema,
  mrSet,
  mrUrlOf,
  readMrRef,
  savedHead,
  savedRefusalWhy,
  renderApproved,
  settleAnswers,
  stackOrder,
  step,
  stepFailed,
  waitsOnApproval,
} from "collie";
import type { ParkCause, Finding, JobLink, OpenComment, ReviewStanding } from "collie";
import { Config, Duration, Effect, Option, Schema } from "effect";
import * as Activity from "effect/workflow/Activity";
import * as DurableDeferred from "effect/workflow/DurableDeferred";
import { connection } from "./connections.ts";
import { PUBLIC_REWORD_TEMPLATE, withPublicReword } from "./public-reword.ts";
import * as Workflow from "effect/workflow/Workflow";
import { WorkflowInstance } from "effect/workflow/WorkflowEngine";
import { shippingOffers } from "./shipping.ts";
import { GivenGo, givenAt, holdsFor } from "./release-go.ts";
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
import onGitlab from "./release.gitlab.md" with { type: "text" };
import onGithub from "./release.github.md" with { type: "text" };

const text = Schema.String;

export const ReleaseInput = Schema.Struct({
  inputs: Schema.Struct({ mr: text }),
  run: Schema.Struct({ dir: text, id: text }),
  repository: text,
  merged: text,
  head: text,
  recovery: text,
  comments: text,
  round: text,
  verify: text,
  iteration: text,
  max_iterations: text,
  findings: text,
  stage_jobs: text,
  failure: text,
  jobs: text,
  channel: text,
});

const stepsOf = (markdown: string) => {
  const content = contentOf(markdown);
  return {
    assess: content.template("assess", ReleaseInput.fields),
    answer: content.template("answer", ReleaseInput.fields),
    checkout: content.template("checkout", ReleaseInput.fields),
    fix: content.template("fix", ReleaseInput.fields),
    stageMergeRequest: content.template("stage-merge-request", ReleaseInput.fields),
    unstage: content.template("unstage", ReleaseInput.fields),
    tag: content.template("tag", ReleaseInput.fields),
    tagTested: content.template("tag-tested", ReleaseInput.fields),
    stage: content.template("stage", ReleaseInput.fields),
    rollback: content.template("rollback", ReleaseInput.fields),
    production: content.template("production", ReleaseInput.fields),
    share: content.template("share", ReleaseInput.fields),
  };
};

export const RELEASE_ON = { gitlab: stepsOf(onGitlab), github: stepsOf(onGithub) };

const pushing = (url: string) =>
  `committing to the merge request's source branch on ${url} and pushing it with a plain push, never a force push`;

const rollingBack = (url: string) =>
  `rolling ${url}'s stage back to the newest release production carries`;

const releaseCommit = (url: string) =>
  `a release commit to ${url}'s default branch, where it makes one`;

const watching = "watching the tag's pipeline there, never playing a production job";

export const RELEASE_CLEARS = {
  answer: (url: string) => [
    pushing(url),
    "never posting or resolving a thread there: Collie replies",
  ],
  fix: (url: string) => [pushing(url)],
  stageMergeRequest: (url: string) => [
    `playing, retrying and watching ${url}'s stage deploy job and stage check jobs (e2e-stage, smoke or the like) of the merge request's pipeline`,
    "rolling stage back to the newest release production carries",
    "never a production job",
  ],
  tag: (url: string) => [
    releaseCommit(url),
    "pushing an annotated version tag to origin",
    "creating its release there, where the package publishes from its tags",
    watching,
  ],
  stage: (url: string) => [
    releaseCommit(url),
    "pushing an annotated version tag to origin, with no forge release",
    "playing, retrying and watching the tag's stage deploy and check jobs",
    "rolling stage back to the newest release production carries",
    "never a production job",
  ],
  tagTested: (url: string) => [
    releaseCommit(url),
    "pushing an annotated version tag to origin, with no forge release",
    watching,
  ],
  rollback: (url: string) => [`${rollingBack(url)}, never a production job`],
  production: (url: string, jobs: ReadonlyArray<JobLink>) => {
    const playing = (named: string) => [`playing ${named} on ${url}, and no other job`];
    const under = (job: JobLink) =>
      Str.startsWith(url)(job.url) ? Str.slice(url.length)(job.url) : job.url;
    return fitting(
      playing(
        Arr.join(
          Arr.map(jobs, (job) => `\`${job.name}\` at ${under(job)}`),
          ", ",
        ),
      ),
      playing(quoted(Arr.map(jobs, (job) => job.name))),
      playing(`the ${jobs.length} production jobs its task names`),
    );
  },
};

const verdict = {
  verdict: Schema.Literals(["clean", "findings"]),
  findings: Schema.optionalKey(Schema.Array(FindingSchema)),
};

export const Answered = Schema.Struct({
  ...verdict,
  answers: Schema.Array(AnswerSchema).annotate({
    description: "one entry per comment you answered, by its id",
  }),
});

export const PublicAnswered = Schema.Struct({
  ...verdict,
  answers: Schema.Array(PublicAnswerSchema).annotate({
    description: "one entry per comment you answered, by its id",
  }),
});

const ReplyOutcome = Schema.Union([
  Schema.Literals(["posted", "already"]),
  Schema.Struct({
    ok: Schema.Literal(false),
    message: Schema.String,
    publicTextRefused: Schema.Literal(true),
  }),
]);

const RewordedReply = Schema.Struct({
  body: Schema.String.check(Schema.isNonEmpty()),
});

const namesItsTag = Schema.makeFilter(
  (said: { readonly verdict: "clean" | "findings"; readonly tag: string }) =>
    said.verdict === "findings" ||
    Str.trim(said.tag) !== "" ||
    'a "clean" verdict names the tag pushed to origin; with no tag pushed, report "findings"',
);

const taggedFields = {
  ...verdict,
  tag: Schema.String.annotate({ description: "the tag pushed to origin" }),
  version: Schema.optionalKey(Schema.String),
  pipeline_url: Schema.optionalKey(Schema.String).annotate({
    description: "the URL of the tag's pipeline or workflow run",
  }),
};

export const Tagged = Schema.Struct(taggedFields).check(namesItsTag);

export const Staged = Schema.Struct({
  ...taggedFields,
  stage_jobs: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "the stage deploy and stage check jobs of the tag's pipeline you played or checked",
  }),
  production_jobs: Schema.optionalKey(
    Schema.Array(Schema.Struct({ name: Schema.String, url: Schema.String })),
  ).annotate({
    description:
      "each production job of the tag's pipeline left waiting for somebody to start it, with its URL",
  }),
}).check(namesItsTag);

export const Played = Schema.Struct({
  ...verdict,
  played: Schema.Array(Schema.String).annotate({
    description: "the production jobs you played, by name",
  }),
});

export const Shared = Schema.Struct({
  posted: Schema.Boolean.annotate({ description: "true once the one message is posted" }),
  link: Schema.optionalKey(Schema.String).annotate({
    description: "the posted message's permalink",
  }),
  why: Schema.optionalKey(Schema.String).annotate({
    description: "why nothing was posted or its permalink is missing",
  }),
  publicTextRefused: Schema.optionalKey(Schema.Boolean),
});

const TargetRed = Schema.TaggedStruct("TargetRed", {
  head: Schema.String,
  job: Schema.String,
  branch: Schema.String,
  at: Schema.String,
  url: Schema.NullOr(Schema.String),
});
type TargetRed = typeof TargetRed.Type;

export const Checked = Schema.Struct({
  head: Schema.String,
  failed: Schema.Array(Schema.String),
  // WARNING: a Run journaled before 0.110.0 replays checks recorded without it.
  conflicting: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  target: Schema.optionalKey(TargetRed),
});

const TakeTarget = Schema.Union([
  Schema.TaggedStruct("Moved", { head: Schema.String }),
  Schema.TaggedStruct("Retried", {}),
  Schema.TaggedStruct("Take", {}),
]);

export const RELEASER = "release";

const GO = {
  merge: "Merge",
  release: "Release",
  test: "Stage the merge request",
  stage: "Merge, tag and stage",
  finish: "Finish",
} as const;
const PRODUCTION = { send: "Send to production", leave: "Leave production to me" } as const;
const UNCLAIMED = { again: "Try again", without: "Release without a Helle claim" } as const;
type ProductionGo = (typeof PRODUCTION)[keyof typeof PRODUCTION];
const SHARE = { post: "Post for approval", wait: "Wait for changes" } as const;
const SHARE_SETTINGS = {
  on: "release.share_for_approval",
  channel: "release.approval_channel",
} as const;

const ROUNDS = 4;
const MERGE_ATTEMPTS = 3;
const MERGE_SPACING = Config.Duration("COLLIE_RELEASE_MERGE_SPACING").pipe(
  Config.withDefault(Duration.seconds(10)),
  Effect.orDie,
);
const Unheld = Schema.TaggedStruct("Unheld", { standing: ReviewStandingSchema });

const checkingOut = step({
  id: "checkout",
  title: "Checkout",
  description: "The merge request's branch, checked out for this Run to work in.",
  kind: "check",
});
const assess = step({
  id: "assess",
  title: "Assess",
  description:
    "Whether the repository is a package or an application, and where it deploys to stage.",
  kind: "agent",
  role: "release",
});
const proveHead = step({
  id: "prove",
  title: "Prove the head",
  description:
    "Collie runs the checks on the merge request's head, and a fix round mends a failure.",
  kind: "check",
  produces: "evidence",
});
const reviewWait = step({
  id: "review-wait",
  title: "Review wait",
  description:
    "Collie reads the review until the merge request is approved, answered, green and mergeable.",
  kind: "check",
});
const comments = step({
  id: "comments",
  title: "Comment round",
  description:
    "The agent answers each new review comment: fixed and pushed, or disputed with a reason.",
  kind: "agent",
  role: "release",
});
const shareAsk = step({
  id: "share-for-approval",
  title: "Share for approval",
  description: "Whether the merge request, waiting on a teammate's approval, is posted for it.",
  kind: "question",
});
const sharePost = step({
  id: "share",
  title: "Share",
  description: "The host posts the merge request in the approval channel, linked by its title.",
  kind: "check",
});
const mergeGo = step({
  id: "go",
  title: "Merge go",
  description: "Whether the merge request is released at the head its review approved.",
  kind: "question",
});
const claim = step({
  id: "claim",
  title: "Helle claim",
  description: "Every Helle claim the release needs, held before anything is merged or tagged.",
  kind: "question",
});
const stageMr = step({
  id: "stage-mr",
  title: "Stage the merge request",
  description: "The merge request's own pipeline deploys its head to stage, unmerged, for testing.",
  kind: "agent",
  role: "release",
});
const merge = step({
  id: "merge",
  title: "Merge",
  description: "Collie merges at exactly the head the go named.",
  kind: "check",
});
const tag = step({
  id: "tag",
  title: "Tag",
  description:
    "The agent tags the merge, and Collie reads the tag and its pipeline back on origin.",
  kind: "agent",
  role: "release",
});
const stage = step({
  id: "stage",
  title: "Stage",
  description: "The agent tags the merge and stage gets the tag, and Collie reads stage back.",
  kind: "agent",
  role: "release",
});
const productionGo = step({
  id: "production-go",
  title: "Production go",
  description: "Whether production is played for you, or left to you.",
  kind: "question",
});
const playProduction = step({
  id: "production",
  title: "Production",
  description: "Production is played where you asked, and Collie waits until it carries the merge.",
  kind: "agent",
  role: "release",
});

const commentLines = (comments: ReadonlyArray<OpenComment>) =>
  Arr.join(
    Arr.map(comments, (one) => {
      const where =
        one.file === null ? "" : ` on ${one.file}${one.line === null ? "" : `:${one.line}`}`;
      const quoted = Arr.join(
        Arr.map(Str.split(one.body, "\n"), (line) => `  > ${line}`),
        "\n",
      );
      return `- \`${one.id}\` by ${one.author}, ${one.url}${where}:\n${quoted}`;
    }),
    "\n",
  );

const releaseRuns = step({
  id: "release-runs",
  title: "Release Runs",
  description:
    "One Release Run per merge request of the set, a blocker's before those waiting on it.",
  kind: "workflow",
});

type SetEnd =
  | { readonly _tag: "Released" | "LeftOpen" | "Failed" | "LeftOut"; readonly said: string }
  | { readonly _tag: "NotStarted"; readonly on: SetMember; readonly blocker: SetEnd };

const SetEndSchema: Schema.Codec<SetEnd> = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literals(["Released", "LeftOpen", "Failed", "LeftOut"]),
    said: text,
  }),
  Schema.TaggedStruct("NotStarted", {
    on: Schema.Struct({ id: text, target: text, url: text, checkout: Schema.optionalKey(text) }),
    blocker: Schema.suspend(() => SetEndSchema),
  }),
]);

const endLine = (member: SetMember, end: SetEnd) => {
  switch (end._tag) {
    case "Released":
      return `${member.url} released: ${end.said}`;
    case "LeftOpen":
      return `${member.url} left open: ${end.said}`;
    case "Failed":
      return `${member.url} failed: ${end.said}`;
    case "LeftOut":
      return `${member.url} left out: ${end.said}`;
    case "NotStarted":
      return `${member.url} was not started: it waits on ${end.on.url}, ${
        end.blocker._tag === "Failed"
          ? "whose release failed"
          : end.blocker._tag === "LeftOpen"
            ? "which was left open"
            : end.blocker._tag === "LeftOut"
              ? "which was left out"
              : "which was not started"
      }`;
  }
};

// WARNING: one waiting on another of the set starts only after that Run merged it, never after it failed.
const releaseEach = (members: ReadonlyArray<SetMember>) =>
  Effect.gen(function* () {
    const host = yield* Host;
    const runId = (yield* Run).id;
    const fail = (reason: string) => new WorkflowError({ reason });
    const { cwd } = yield* host.place(runId);
    const read = (name: string, member: SetMember) =>
      Activity.make({
        name,
        success: MergeRequestReadSchema,
        execute: host.readMergeRequest({ cwd, mr: member.target, checkout: true }),
      });
    const branches: Array<Parameters<typeof stackOrder>[0][number]> = [];
    const byId = new Map<string, SetMember>();
    for (const member of members) {
      const now = yield* read(`read-${invocationFor("release", member)}`, member);
      if (now._tag === "Unreadable") {
        return yield* fail(`${member.url} could not be read: ${now.why}, so nothing was released`);
      }
      branches.push({
        id: member.id,
        source: now.fork ? "" : now.source,
        target: now.target,
        wave: now.wave,
      });
      byId.set(
        member.id,
        now.checkout === undefined ? member : { ...member, checkout: now.checkout },
      );
    }
    const stacked = stackOrder(branches);
    if (stacked._tag === "Cycle") {
      return yield* fail(
        `${Arr.join(
          Arr.map(stacked.ids, (id) => byId.get(id)!.url),
          ", ",
        )} each wait on another, so nothing was released`,
      );
    }
    const projectOf = (id: string) => Str.toLowerCase(readMrRef(byId.get(id)!.target)!.project!);
    const defaults = new Map<string, string>();
    for (const [project, inRepository] of Rec.toEntries(
      Arr.groupBy(branches, (one) => projectOf(one.id)),
    )) {
      const first = byId.get(inRepository[0].id)!;
      const branch = yield* Activity.make({
        name: `${invocationFor("release", first)}.default-branch`,
        success: text,
        error: WorkflowError,
        execute: host.readDefaultBranch({ cwd, mr: first.target }),
      }).pipe(Effect.mapError((error) => fail(`${error.reason}, so nothing was released`)));
      defaults.set(project, branch);
    }
    const landsOn = (one: (typeof branches)[number]): string =>
      Option.match(
        Arr.findFirst(
          branches,
          (other) =>
            other.id !== one.id &&
            other.source === one.target &&
            projectOf(other.id) === projectOf(one.id),
        ),
        { onNone: () => one.target, onSome: landsOn },
      );
    const leftOut = new Map(
      Arr.flatMap(branches, (one) => {
        const onto = defaults.get(projectOf(one.id))!;
        const lands = landsOn(one);
        return lands === onto
          ? []
          : [[one.id, `it lands on ${lands}, and the set tags ${onto}`] as const];
      }),
    );
    const targetOf = new Map(Arr.map(branches, (one) => [one.id, one.target] as const));
    const retargetOnto = (member: SetMember) =>
      Effect.gen(function* () {
        const from = targetOf.get(member.id)!;
        const onto = defaults.get(projectOf(member.id))!;
        if (from === onto) {
          return null;
        }
        const named = invocationFor("release", member);
        const now = yield* read(`${named}.before-retarget`, member);
        if (now._tag === "Unreadable") {
          return `it could not be read: ${now.why}, and the set tags ${onto}`;
        }
        if (now.target === onto) {
          return null;
        }
        if (now.target !== from) {
          return `it now targets ${now.target}, and the set tags ${onto}`;
        }
        const moved = yield* Activity.make({
          name: `${named}.retarget`,
          success: Schema.Struct({ ok: Schema.Boolean, message: text }),
          execute: host.retargetMergeRequest({ cwd, mr: member.target, from, onto }),
        });
        if (!moved.ok) {
          return `${moved.message}, and the set tags ${onto}`;
        }
        yield* host.record(runId, `retargeted ${member.url} from ${from} to ${onto}`);
        return null;
      });
    yield* forecast([releaseRuns]);
    const items = Arr.map(stacked.order, (one) => invocationFor("release", byId.get(one.id)!));
    const ends = new Map(
      Arr.map(
        stacked.order,
        (one) =>
          [
            one.id,
            DurableDeferred.make(`${invocationFor("release", byId.get(one.id)!)}.end`, {
              success: SetEndSchema,
            }),
          ] as const,
      ),
    );
    const releaseOne = (member: SetMember) =>
      Effect.gen(function* () {
        const ran = yield* runOn("release", member, "merge");
        if (!ran.ok) {
          return { _tag: "Failed", said: ran.said } satisfies SetEnd;
        }
        const now = yield* read(`${invocationFor("release", member)}.merged`, member);
        return {
          _tag: now._tag === "Read" && now.state === "merged" ? "Released" : "LeftOpen",
          said: ran.said,
        } satisfies SetEnd;
      });
    const repositories = Arr.groupBy(stacked.order, (one) => projectOf(one.id));
    const { ended, tags } = yield* Effect.all(
      {
        ended: Effect.forEach(
          stacked.order,
          (one) =>
            Effect.gen(function* () {
              const member = byId.get(one.id)!;
              const end = yield* DurableDeferred.into(
                Effect.gen(function* () {
                  const left = leftOut.get(one.id);
                  if (left !== undefined) {
                    const end: SetEnd = { _tag: "LeftOut", said: left };
                    yield* host.record(runId, endLine(member, end));
                    return end;
                  }
                  const before = yield* Effect.forEach(one.waitsOn, (id) =>
                    Effect.map(DurableDeferred.await(ends.get(id)!), (end) => ({
                      on: byId.get(id)!,
                      end,
                    })),
                  );
                  const blocked = Arr.findFirst(before, ({ end }) => end._tag !== "Released");
                  const refused = Option.isSome(blocked) ? null : yield* retargetOnto(member);
                  const end: SetEnd = Option.isSome(blocked)
                    ? { _tag: "NotStarted", on: blocked.value.on, blocker: blocked.value.end }
                    : refused !== null
                      ? { _tag: "LeftOut", said: refused }
                      : yield* releaseRuns(releaseOne(member), {
                          item: invocationFor("release", member),
                          items,
                        });
                  yield* host.record(runId, endLine(member, end));
                  return end;
                }),
                ends.get(one.id)!,
              );
              return { member, end };
            }),
          { concurrency: "unbounded" },
        ),
        tags: Effect.forEach(
          Rec.values(repositories),
          (repository) =>
            DurableDeferred.into(
              Effect.gen(function* () {
                const settled = yield* Effect.forEach(repository, (one) =>
                  Effect.map(DurableDeferred.await(ends.get(one.id)!), (end) => ({
                    member: byId.get(one.id)!,
                    end,
                  })),
                );
                const merged = Arr.map(
                  Arr.filter(settled, ({ end }) => end._tag === "Released"),
                  ({ member }) => member,
                );
                const last = merged.at(-1);
                if (last === undefined) {
                  return null;
                }
                const item = invocationFor("tag", last);
                const tagged = yield* releaseRuns(
                  runOn(
                    "release",
                    last,
                    "tag",
                    Arr.map(merged, (one) => one.target),
                  ),
                  { item, items: [item] },
                );
                const said = `${readMrRef(last.target)!.project} ${tagged.ok ? "released" : "tag failed"}: ${tagged.said}`;
                yield* host.record(runId, said);
                return { ...tagged, said };
              }),
              DurableDeferred.make(`${repository[0].id}.tag-end`, {
                success: Schema.NullOr(Schema.Struct({ ok: Schema.Boolean, said: text })),
              }),
            ),
          { concurrency: "unbounded" },
        ),
      },
      { concurrency: "unbounded" },
    );
    const count = (tag: SetEnd["_tag"]) => Arr.filter(ended, ({ end }) => end._tag === tag).length;
    const open = count("LeftOpen");
    const out = count("LeftOut");
    const said = `${count("Released")} released, ${count("Failed")} failed, ${count("NotStarted")} not started${
      open > 0 ? `, ${open} left open` : ""
    }${out > 0 ? `, ${out} left out` : ""}: ${Arr.join(
      Arr.map(ended, ({ member, end }) => endLine(member, end)),
      "; ",
    )}${
      Arr.every(tags, (one) => one === null)
        ? ""
        : `; ${Arr.join(
            Arr.flatMap(tags, (one) => (one === null ? [] : [one.said])),
            "; ",
          )}`
    }`;
    if (count("Failed") > 0 || out > 0 || Arr.some(tags, (one) => one !== null && !one.ok)) {
      return yield* fail(said);
    }
    return said;
  });

interface Landed {
  readonly sha: string;
  readonly slugs: ReadonlyArray<string>;
  readonly recovery: string;
  readonly production: ProductionGo | null;
}

const humanVoice = (by: { readonly origin: string; readonly said?: string }) =>
  ["board", "desktop", "cli-tty"].includes(by.origin) ||
  (by.origin === "chat" && by.said !== undefined);

// WARNING: the host records a start from an offer only for a human, so only a human's start counts.
const releasedByHuman = (place: {
  readonly lineage: ReadonlyArray<string>;
  readonly authority: { readonly started: unknown };
}) =>
  Effect.gen(function* () {
    const parent = place.lineage[1];
    if (parent === undefined) {
      return false;
    }
    if (place.authority.started !== null) {
      return true;
    }
    const answered = Arr.findLast(
      yield* (yield* Host).asked(parent),
      (one) => one.answer === GO.release,
    );
    return Option.match(answered, {
      onNone: () => false,
      onSome: (one) => one.by !== undefined && humanVoice(one.by),
    });
  });

const notReady = (standing: ReviewStanding) => {
  switch (standing._tag) {
    case "Waiting":
      return Arr.join(standing.why, "; ");
    case "Moved":
      return `its head moved to ${short(standing.head)}`;
    case "Conflicting":
      return CONFLICTS;
    case "FailedCi":
      return `the pipeline at ${short(standing.head)}, whose ${standing.name} failed${standing.url ? ` (${standing.url})` : ""}`;
    case "Unanswered":
      return `${standing.comments.length} unanswered comment(s)`;
    case "Unreadable":
      return `the forge could not be read: ${standing.reason}`;
    default:
      return Str.toLowerCase(standing._tag);
  }
};

const ReleaseOptions = Schema.Struct({
  mr: Schema.String.annotate({
    description:
      "The merge request or pull request to release, or several, separated by spaces or commas",
  }),
  ship: Schema.optionalKey(Schema.Literals(["release", "merge"])).annotate({
    description:
      "release (the default) merges, tags and deploys it; merge merges it and stops, with nothing tagged or deployed",
  }),
  merge_only: Schema.optionalKey(Schema.Boolean).annotate({
    description: "A set child ends after its merge, leaving tagging to the set",
  }),
  together: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "The merged merge requests this repository's tag must carry",
  }),
  head: Schema.optionalKey(Schema.String).annotate({
    description:
      "The head the human reviewed; nothing is released once the merge request has moved off it",
  }),
});

const runRelease =
  (repair: boolean) =>
  ({ input: asked }: { input: typeof ReleaseOptions.Type }) =>
    Effect.gen(function* () {
      const host = yield* Host;
      const runId = (yield* Run).id;
      const fail = (reason: string) => new WorkflowError({ reason });
      const park = (reason: string, cause: ParkCause = "release-failed") =>
        Effect.gen(function* () {
          const why =
            cause === "target-red" || cause === "target-conflict" || cause === "forge-unavailable"
              ? reason
              : `${reason}. Repair it, then resume ${runId}.`;
          yield* host.record(runId, why);
          yield* stepFailed(why);
          yield* host.parked(runId, why, cause);
          return yield* Workflow.suspend(yield* WorkflowInstance);
        });

      const tagOnly = asked.together !== undefined;
      if (tagOnly && (asked.merge_only === true || asked.together.length === 0)) {
        return yield* fail("A tag Run needs merged merge requests and cannot also be merge-only");
      }
      const set = mrSet(asked.mr);
      const mergeAlone = repair || asked.ship === "merge";
      if (
        mergeAlone &&
        (tagOnly ||
          asked.merge_only !== undefined ||
          (set !== null && "mrs" in set && set.mrs.length > 1))
      ) {
        return yield* fail(
          "Merge takes one merge request, and a release set's own inputs are the set's to give",
        );
      }
      const setChild = asked.merge_only === true;
      const mergeOnly = setChild || mergeAlone;
      if (set !== null && "unresolved" in set) {
        return yield* fail(
          `${set.unresolved} is not a merge request this Run can find, so nothing was released`,
        );
      }
      if (tagOnly && set !== null && set.mrs.length > 1) {
        return yield* fail(
          "A tag Run takes one merge request as mr and its repository's merges as together",
        );
      }
      if (asked.head !== undefined && (tagOnly || (set !== null && set.mrs.length > 1))) {
        return yield* fail("A head names one merge request's change, so it cannot go with a set");
      }
      if (repair || (!mergeOnly && !tagOnly)) {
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
      }
      if (!tagOnly && set !== null && set.mrs.length > 1) {
        return yield* releaseEach(set.mrs);
      }
      const said = set === null ? asked.mr : set.mrs.at(-1)!.target;
      const ref = readMrRef(said);
      const mr = ref === null ? null : mrUrlOf(ref);
      if (ref === null || mr === null) {
        return yield* fail(`${said || "an empty mr"} is not a merge request this Run can find`);
      }
      if (!tagOnly) {
        yield* host.claimRepair(runId, mr);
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
            execute: host.checkoutReviewed(runId),
          });
          if ("refused" in checkout) {
            return yield* fail(`${mr} has no checkout to release from: ${checkout.refused}`);
          }
          return checkout;
        }),
      );
      const place = yield* host.place(runId);
      const forge = forgeOfRef(ref);
      const steps = RELEASE_ON[forge];
      const url = `https://${ref.project ?? ""}`;
      const input = {
        inputs: { mr },
        run: { dir: place.dir, id: runId },
        repository: url,
        merged: "",
        head: "",
        recovery: "",
        comments: "",
        round: "",
        verify: "",
        iteration: "",
        max_iterations: "",
        findings: "",
        stage_jobs: "",
        failure: "",
        jobs: "",
        channel: "",
      };
      const as = (operation: string) => ({
        operation,
        agent: RELEASER,
        role: "release",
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
      if (start._tag === "Closed") {
        return yield* fail(`${mr} is closed, so nothing was released`);
      }
      if (mergeAlone && start._tag === "Merged") {
        return yield* fail(`${mr} is already merged, so there is nothing to merge`);
      }
      if (tagOnly && start._tag !== "Merged") {
        return yield* fail(`${mr} is not merged, so nothing was tagged`);
      }
      const parent = place.lineage[1];
      const setStart =
        setChild && parent !== undefined
          ? (yield* host.place(parent)).authority.started
          : undefined;
      const reviewed = setStart?.reviewed?.[mr];
      const pinned = reviewed ?? asked.head;
      if (pinned !== undefined && !("head" in start && start.head === pinned)) {
        const now = "head" in start ? `at ${short(start.head)}` : Str.toLowerCase(start._tag);
        return yield* fail(
          `${mr} is ${now} now, not at ${short(pinned)} as reviewed, so nothing was released`,
        );
      }
      let given =
        repair || tagOnly || start._tag !== "Moved"
          ? null
          : yield* Activity.make({
              name: "given-go",
              success: Schema.NullOr(GivenGo),
              execute: Effect.gen(function* () {
                if (setChild) {
                  const approvers = setStart?.approvers?.[mr];
                  return reviewed === undefined || approvers === undefined
                    ? null
                    : {
                        head: reviewed,
                        ...(start.target !== undefined && { target: start.target }),
                        approvers,
                      };
                }
                if (!(yield* releasedByHuman(place))) {
                  return null;
                }
                const at = yield* host
                  .review({ runId, cwd, proved: start.head, seen: [] })
                  .pipe(Effect.orElseSucceed(() => null));
                return givenAt(start.head, at, start.target);
              }),
            });
      const tagMerges: Array<string> = [];
      if (tagOnly) {
        for (const target of asked.together ?? [mr]) {
          const other = readMrRef(target);
          if (
            other === null ||
            Str.toLowerCase(other.project ?? "") !== Str.toLowerCase(ref.project ?? "") ||
            forgeOfRef(other) !== forge
          ) {
            return yield* fail(`${target} is not a merge request of ${url}, so nothing was tagged`);
          }
          const now = yield* Activity.make({
            name: `tag-merge-${tagMerges.length}`,
            success: MergeRequestReadSchema,
            execute: host.readMergeRequest({ cwd, mr: target }),
          });
          if (now._tag !== "Read" || now.state !== "merged" || !now.merged) {
            return yield* fail(
              `${target} has no merged commit on the forge, so nothing was tagged`,
            );
          }
          tagMerges.push(now.merged);
        }
        if (start._tag === "Merged" && !tagMerges.includes(start.sha)) {
          tagMerges.push(start.sha);
        }
      }
      const recovering =
        start._tag !== "Merged" || tagOnly
          ? null
          : yield* Activity.make({
              name: "take-over",
              success: TakeoverSchema,
              error: WorkflowError,
              execute: host.takeOverLanding({ runId, cwd }),
            });
      if (recovering?._tag === "Refused") {
        return yield* fail(recovering.why);
      }
      if (recovering === null && !tagOnly) {
        const merging = yield* Activity.make({
          name: "auto-merging",
          success: Schema.NullOr(Schema.String),
          error: WorkflowError,
          execute: host.autoMerging(cwd),
        });
        if (merging !== null) {
          return yield* fail(
            `${mr} is set to merge itself once green, so this Run leaves it to do that`,
          );
        }
      }

      // WARNING: the go's options depend on this, so it comes before the checks and the wait; it reads only.
      const assessed: Partial<typeof Assessed.Type> = repair
        ? {}
        : yield* assess(
            agentWork({
              ...as("assess"),
              instructions: steps.assess,
              output: Assessed,
            }),
          );
      const testJobs = assessed.is_package ? [] : (assessed.stage_jobs?.merge_request ?? []);
      const stageJobs = assessed.is_package ? [] : (assessed.stage_jobs?.tag ?? []);
      if (!mergeAlone && !assessed.is_package && testJobs.length === 0 && stageJobs.length === 0) {
        return yield* fail(
          `${mr} is an application with no stage deploy that Collie can prove, on its merge request's pipeline or its tags', so nothing was released${assessed.kind_evidence ? `: ${assessed.kind_evidence}` : ""}`,
        );
      }
      if ((tagOnly || setChild) && !assessed.is_package && stageJobs.length === 0) {
        return yield* fail(
          `${mr} has no stage deploy on its tags, so the set cannot release it to stage`,
        );
      }
      const finishing = mergeOnly
        ? []
        : assessed.is_package
          ? [tag]
          : [stage, productionGo, playProduction];
      yield* forecast(
        repair
          ? [proveHead]
          : recovering === null && !tagOnly
            ? [assess, proveHead, reviewWait, mergeGo, claim, merge, ...finishing]
            : [assess, claim, ...finishing],
      );
      const goes = mergeOnly
        ? [GO.merge]
        : assessed.is_package
          ? [GO.release]
          : [
              ...(testJobs.length > 0 ? [GO.test] : []),
              ...(stageJobs.length > 0 ? [GO.stage] : []),
            ];
      const offered = setChild
        ? `${GO.merge} merges it at that head; the set tags this repository once its children have ended.`
        : mergeAlone
          ? `${GO.merge} merges it at that head and stops: nothing is tagged or deployed.`
          : assessed.is_package
            ? `${GO.release} merges it at that head and tags it;`
            : Arr.join(
                Arr.filter(
                  [
                    testJobs.length > 0
                      ? `${GO.test} deploys that head to stage for you to test, unmerged, and asks for production before it merges.`
                      : "",
                    stageJobs.length > 0
                      ? `${GO.stage} merges it at that head and tags it, and stage gets the tag; production waits for a second go.`
                      : "",
                  ],
                  (line) => line !== "",
                ),
                " ",
              );

      const deploys = {
        applications: assessed.applications ?? [],
        jobs: [...testJobs, ...stageJobs],
      };
      const claimed = claiming({
        runId,
        cwd,
        deploys,
        park,
        words: {
          adopt: "You already hold or are queued for a claim this release needs. Take it over?",
          humansSay: { grant: "release", on: "without" },
          unclaimed: (why) =>
            `${mr} cannot hold the Helle claims its release needs: ${why}. Nothing is merged or tagged without them. ${UNCLAIMED.again} claims them again; ${UNCLAIMED.without} goes on holding none; ${GO.finish} stops here.`,
          again: UNCLAIMED.again,
          without: UNCLAIMED.without,
          finish: GO.finish,
          went: (why) => `released without a Helle claim on the human's say: ${why}`,
        },
      });

      let landed: Landed;
      if (tagOnly && start._tag === "Merged") {
        const slugs = yield* claim(
          claimed("claim").pipe(Effect.map((held) => held?.slugs ?? null)),
        );
        if (slugs === null) {
          return yield* fail(`${mr} was merged, but tagging stopped without its Helle claims`);
        }
        landed = {
          sha: start.sha,
          slugs,
          recovery: `This is the set's tag Run. Release all these merged commits together: ${Arr.join(tagMerges, ", ")}. Use the merged commit in this list that carries every other one, instead of the single merged commit named below. If none carries them all, report a finding. Where a tag already carries them all, finish its release instead of creating another.`,
          production: null,
        };
      } else if (recovering !== null) {
        const slugs = yield* claim(
          claimed("claim").pipe(Effect.map((held) => held?.slugs ?? null)),
        );
        if (slugs === null) {
          return yield* fail(
            `${mr} was merged at ${recovering.sha}, and its release was stopped without the Helle claims it needs, so nothing was tagged`,
          );
        }
        landed = {
          sha: recovering.sha,
          slugs,
          recovery: `This Run recovers the release of ${mr} that ${recovering.from} merged at \`${recovering.sha}\` and then failed: ${recovering.failure} Where a tag on origin already carries \`${recovering.sha}\`, finish that tag's release and its pipeline, stage included, instead of making another.`,
          production: null,
        };
      } else {
        const alignment = (name: string, head: string, branch: string) =>
          Activity.make({
            name,
            success: SavedAlignmentSchema,
            error: WorkflowError,
            execute: Effect.gen(function* () {
              const moved = yield* host.fastForward({ runId, cwd, head, branch });
              if (moved._tag === "At" || moved.cause === "checkout-dirty-collie") {
                return moved;
              }
              // WARNING: leave the refusing read unfinished when it parks; resume must read Git again.
              return yield* park(moved.why, moved.cause);
            }),
          });
        const settled = (name: string, head: string, branch: string) =>
          Activity.make({
            name,
            success: Schema.String,
            error: WorkflowError,
            execute: Effect.gen(function* () {
              const moved = yield* host.fastForward({ runId, cwd, head, branch });
              if (moved._tag === "At") {
                return moved.head;
              }
              return yield* park(moved.why, moved.cause);
            }),
          });
        const moveTo = (name: string, head: string, branch: string) =>
          Effect.gen(function* () {
            const first = yield* alignment(name, head, branch);
            const already = savedHead(first);
            if (already !== null) {
              return already;
            }
            yield* agentWork({
              ...as(`${name}.commit`),
              pushes: true,
              instructions: steps.checkout,
              input: {
                ...input,
                findings: savedRefusalWhy(first) ?? "the checkout is not on its head",
              },
            });
            return yield* settled(`${name}.again`, head, branch);
          });
        const branchesNow = Effect.gen(function* () {
          const read = yield* host.readMergeRequest({ cwd, mr });
          if (read._tag === "Unreadable") {
            return yield* park(`Cannot read ${mr}'s branches: ${read.why}`);
          }
          if (
            !["open", "opened", "draft"].includes(read.state) ||
            read.source === "" ||
            read.target === ""
          ) {
            return yield* park(
              `Cannot align ${mr}'s checkout: its open source and target branches could not be confirmed`,
            );
          }
          return { source: read.source, target: read.target, fork: read.fork === true };
        });
        const Branches = Schema.Struct({
          source: Schema.String,
          target: Schema.String,
          fork: Schema.Boolean,
        });
        const checksNow = Effect.map(host.approved(runId), renderApproved);
        const checksAt = (
          name: string,
          pass: { readonly pass: "fix"; readonly round: number } | null,
          parkWith: string | null,
        ) =>
          Activity.make({
            name,
            success: Checked,
            execute: Effect.gen(function* () {
              const checks = yield* host.approved(runId);
              const failed: Array<string> = [];
              let conflicting = false;
              let target: TargetRed | undefined;
              for (const spec of Arr.filter(checks, (one) => one.ci === undefined)) {
                const ran = yield* host
                  .verify({ runId, name: spec.name, cwd, ...pass })
                  .pipe(Effect.result);
                if (ran._tag === "Failure") {
                  failed.push(`${spec.name}: ${ran.failure.reason}`);
                } else if (ran.success.result !== "pass") {
                  failed.push(`${spec.name} failed`);
                }
              }
              for (const spec of Arr.filter(checks, (one) => one.ci !== undefined)) {
                const read = yield* host.ciJob({
                  runId,
                  cwd,
                  name: spec.name,
                  wait: true,
                  settle: true,
                });
                if ("proved" in read) {
                  const flaked = read.proved.job?.flaked ?? [];
                  if (read.retried === true) {
                    yield* host.record(
                      runId,
                      `unsettled: ${spec.name}: job ${spec.ci} failed on ${Str.slice(0, 12)(read.proved.end.head_sha)}${
                        flaked.length === 0
                          ? ", naming no failed test"
                          : ` in ${flaked.length === 1 ? "test" : "tests"} ${Arr.join(
                              Arr.map(flaked, (one) => `"${one.name}"`),
                              ", ",
                            )}`
                      }, then passed when retried — a Flake, so this Run has not settled it.`,
                    );
                  }
                  continue;
                }
                if (read.before?.branch !== undefined) {
                  target ??= {
                    _tag: "TargetRed",
                    head: "",
                    job: spec.ci ?? "",
                    branch: read.before.branch,
                    at: read.before.at,
                    url: read.before.url,
                  };
                }
                if (read.before !== undefined) {
                  continue;
                }
                if (read.conflicts === true) {
                  conflicting = true;
                } else {
                  failed.push(read.unproved);
                }
              }
              const head = (yield* host.evidence(runId, cwd)).final.head_sha;
              if (failed.length > 0 && parkWith !== null && !conflicting) {
                return yield* park(
                  `The checks failed at ${short(head)} ${parkWith}: ${Arr.join(failed, "; ")}`,
                );
              }
              return {
                head,
                failed,
                conflicting,
                ...(target !== undefined && { target: { ...target, head } }),
              };
            }),
          });
        const treeNow = Effect.map(host.evidence(runId, cwd), ({ final }) => ({
          head: final.head_sha,
          fingerprint: final.fingerprint,
        }));
        const Tree = Schema.Struct({ head: Schema.String, fingerprint: Schema.String });
        let fixes = 0;
        const fixRound = (findings: ReadonlyArray<Finding>, round: number) =>
          Effect.gen(function* () {
            fixes += 1;
            const n = fixes;
            const before = yield* Activity.make({
              name: `fix-${n}.before`,
              success: Tree,
              execute: treeNow,
            });
            const fixed = yield* agentWork({
              ...as(`fix-${n}`),
              pushes: true,
              clears: RELEASE_CLEARS.fix(url),
              instructions: steps.fix,
              input: {
                ...input,
                verify: yield* checksNow,
                iteration: String(round),
                max_iterations: String(ROUNDS),
                findings: formatFindings(findings),
              },
              output: FixOutputSchema,
            });
            const after = yield* Activity.make({
              name: `fix-${n}.after`,
              success: Tree,
              execute: treeNow,
            });
            const disputed = fixed.disputed ?? [];
            const stalled =
              after.head === before.head &&
              after.fingerprint === before.fingerprint &&
              (fixed.fixed ?? []).length === 0
                ? `after fix-${n} changed nothing${
                    disputed.length === 0
                      ? ""
                      : `, disputing ${Arr.join(
                          Arr.map(
                            disputed,
                            (one) => `${one.title}: ${one.reason ?? "no reason given"}`,
                          ),
                          "; ",
                        )}`
                  }`
                : null;
            return { n, stalled };
          });
        const gone = (standing: ReviewStanding) =>
          standing._tag === "Merged"
            ? fail(
                `${mr} was merged outside this Run by ${standing.by || "someone"}, so nothing was tagged`,
              )
            : standing._tag === "Closed"
              ? fail(`${mr} was closed, so nothing was released`)
              : Effect.void;
        let conflicts = 0;
        let provedTarget = "";
        const spent = new Map<string, number>();
        const unconflicted = () =>
          Effect.gen(function* () {
            const n = conflicts++;
            let previous: string | null = null;
            for (let round = 0; ; round++) {
              const name = `conflict-${n}${round === 0 ? "" : `.repair-${round}`}`;
              const { at, standing, tip, branches } = yield* Activity.make({
                name,
                success: Schema.Struct({
                  at: Schema.String,
                  standing: ReviewStandingSchema,
                  tip: Schema.optionalKey(Schema.String),
                  branches: Branches,
                }),
                error: WorkflowError,
                execute: Effect.gen(function* () {
                  const at = (yield* host.evidence(runId, cwd)).final.head_sha;
                  const read = host.awaitReview({
                    runId,
                    cwd,
                    proved: at,
                    seen: [],
                    whileConflicting: true,
                    returnConflicts: true,
                  });
                  let standing = yield* read;
                  for (
                    let poll = 0;
                    previous !== null &&
                    at !== previous &&
                    standing._tag === "Conflicting" &&
                    poll < 3;
                    poll++
                  ) {
                    yield* Effect.sleep("2 seconds");
                    standing = yield* read;
                  }
                  if (standing._tag === "Held") {
                    return yield* Workflow.suspend(yield* WorkflowInstance);
                  }
                  yield* gone(standing);
                  const branches = yield* branchesNow;
                  // WARNING: leave this read unfinished when parking; resume must read the forge again.
                  if (standing._tag === "Conflicting") {
                    if (standing.head === previous) {
                      return yield* park(
                        `${mr} still conflicts with its target after fix-${fixes}; its remote head did not advance from ${short(standing.head)}`,
                      );
                    }
                    if (branches.fork) {
                      return yield* park(`Cannot confirm the target of ${mr} in this repository`);
                    }
                    const tip = yield* host.conflictTarget(runId, cwd, mr, branches.target);
                    if (tip === null) {
                      return yield* park(
                        `Cannot read origin/${branches.target}`,
                        "remote-unavailable",
                      );
                    }
                    if ((spent.get(tip) ?? 0) >= ROUNDS) {
                      return yield* park(
                        `${mr} still conflicts with its target after ${ROUNDS} repair rounds at ${short(standing.head)}. Collie rechecks when ${branches.target} moves from ${tip}`,
                        "target-conflict",
                      );
                    }
                    return { at, standing, branches, tip };
                  }
                  return { at, standing, branches };
                }),
              });
              if (standing._tag !== "Conflicting" || tip === undefined) {
                provedTarget = branches.target;
                yield* moveTo(
                  `${name}.fast-forward`,
                  standing._tag === "Moved" ? standing.head : at,
                  branches.source,
                );
                return n;
              }
              yield* moveTo(`${name}.fast-forward`, standing.head, branches.source);
              previous = standing.head;
              const attempt = (spent.get(tip) ?? 0) + 1;
              spent.set(tip, attempt);
              yield* fixRound(
                [
                  {
                    severity: "blocker",
                    title: "The merge request conflicts with its target branch",
                    detail: `The forge confirms a target conflict at ${standing.head}. Its source branch is ${branches.source}; its actual target branch is ${branches.target}. Fetch and merge the current target into this source branch, resolve the conflict preserving both branches' work, and commit and plain-push the repair. Confirm the target on the forge before working; do not assume the repository's default branch. Collie must read the pushed head and prove its checks before a new release go.`,
                  },
                ],
                attempt,
              );
            }
          });
        let targets = 0;
        const targetRound = (red: TargetRed) =>
          Effect.gen(function* () {
            const took = yield* Activity.make({
              name: `target-${targets++}`,
              success: TakeTarget,
              error: WorkflowError,
              execute: Effect.gen(function* () {
                const still = yield* host.targetFailure({ runId, cwd });
                if (still !== null) {
                  return yield* park(
                    `${mr}'s CI job ${still.job} failed at ${short(red.head)}, and fails on its target branch ${still.branch} at ${short(still.at)} too (${still.url ?? "no job URL"}). The branch's fixer cannot repair its target, so Collie resumes ${runId} once ${still.job} passes on ${still.branch}`,
                    "target-red",
                  );
                }
                return yield* host.takeTarget({ runId, cwd, head: red.head });
              }),
            });
            if (took._tag !== "Take") {
              return null;
            }
            const { n } = yield* fixRound(
              [
                {
                  severity: "blocker",
                  title: `Take the green target branch ${red.branch}`,
                  detail: `CI job ${red.job} failed at ${red.head} because ${red.branch} failed it too, and ${red.branch} passes it now. Its forge reruns this pipeline only on a new head. Fetch and merge the current ${red.branch} into this source branch, resolve nothing beyond that merge, and plain-push it. Change nothing else. Collie proves the pushed head.`,
                },
              ],
              1,
            );
            return n;
          });
        // WARNING: local success cannot restart the repair allowance on review reentry.
        let repairs = 0;
        let ciBefore: string | null = null;
        const proving = (
          name: string,
          pass: { readonly pass: "fix"; readonly round: number } | null,
          failedCi: string | null = null,
        ) =>
          Effect.gen(function* () {
            yield* unconflicted();
            let ciFailure: string | null = null;
            if (failedCi !== null) {
              const standing = yield* Activity.make({
                name: `${name}.ci`,
                success: Schema.Union([ReviewStandingSchema, TargetRed]),
                error: WorkflowError,
                execute: Effect.gen(function* () {
                  const standing = yield* host.awaitReview({
                    runId,
                    cwd,
                    proved: failedCi,
                    seen: [],
                    whileConflicting: true,
                    returnConflicts: true,
                    returnFailedCi: true,
                  });
                  if (standing._tag === "Held") {
                    return yield* Workflow.suspend(yield* WorkflowInstance);
                  }
                  if (standing._tag === "FailedCi") {
                    const red = yield* host.targetFailure({ runId, cwd });
                    if (red !== null) {
                      return {
                        _tag: "TargetRed",
                        head: standing.head,
                        job: red.job,
                        branch: red.branch,
                        at: red.at,
                        url: red.url,
                      } satisfies TargetRed;
                    }
                    const why = notReady(standing);
                    if (standing.head === ciBefore) {
                      return yield* park(
                        `${mr}: ${why}; its remote head did not advance after fix-${fixes}`,
                        repairs >= ROUNDS ? "release-failed" : "ci-failed",
                      );
                    }
                    if (repairs >= ROUNDS) {
                      return yield* park(`${mr}: ${why} after ${ROUNDS} CI repair rounds`);
                    }
                  }
                  return standing;
                }),
              });
              if (standing._tag === "TargetRed") {
                const n = yield* targetRound(standing);
                if (n !== null) {
                  name = `fix-${n}.checks`;
                  pass = { pass: "fix", round: n };
                }
              } else {
                yield* gone(standing);
              }
              if (standing._tag === "FailedCi") {
                ciFailure = notReady(standing);
                ciBefore = standing.head;
                const { n } = yield* fixRound(
                  [
                    {
                      severity: "blocker",
                      title: `CI failed: ${standing.name}`,
                      detail: `The forge reports terminal CI failure at ${standing.head}: ${standing.name}${standing.url ? ` (${standing.url})` : ""}. Inspect its job log and repair and plain-push the source branch. Passing local Checks does not clear this failure. Collie must read and prove the pushed head before a fresh release go.`,
                    },
                  ],
                  ++repairs,
                );
                name = `fix-${n}.checks`;
                pass = { pass: "fix", round: n };
              }
              yield* unconflicted();
            }
            const takenTarget = (first: typeof Checked.Type) =>
              Effect.gen(function* () {
                let at = first;
                while (at.failed.length === 0 && !at.conflicting && at.target !== undefined) {
                  const k = targets;
                  const n = yield* targetRound(at.target);
                  yield* unconflicted();
                  at = yield* checksAt(
                    n === null ? `target-${k}.checks` : `fix-${n}.checks`,
                    n === null ? null : { pass: "fix", round: n },
                    repairs >= ROUNDS ? `after ${ROUNDS} fix rounds` : null,
                  );
                }
                return at;
              });
            let at = yield* takenTarget(
              yield* checksAt(
                name,
                pass,
                repairs >= ROUNDS
                  ? `after ${ROUNDS} fix rounds${ciFailure === null ? "" : ` (${ciFailure})`}`
                  : null,
              ),
            );
            while (at.failed.length > 0 || at.conflicting) {
              if (at.conflicting) {
                const n = yield* unconflicted();
                at = yield* takenTarget(
                  yield* checksAt(
                    `conflict-${n}.checks`,
                    null,
                    repairs >= ROUNDS ? `after ${ROUNDS} fix rounds` : null,
                  ),
                );
                continue;
              }
              const findings = Arr.map(at.failed, (title) => ({
                severity: "blocker",
                title,
                detail: `Collie ran this Run's checks on ${short(at.head)}, the merge request's head, and this is what failed.`,
              }));
              const round = ++repairs;
              const { n, stalled } = yield* fixRound(findings, round);
              yield* unconflicted();
              at = yield* takenTarget(
                yield* checksAt(
                  `fix-${n}.checks`,
                  { pass: "fix", round: n },
                  stalled ??
                    (round >= ROUNDS
                      ? `after ${ROUNDS} ${ciBefore !== null ? "CI repair" : "fix"} rounds`
                      : null),
                ),
              );
            }
            return at.head;
          });
        const reviewAt = (proved: string, untilBlocked = false) =>
          Effect.gen(function* () {
            const standing = yield* host.awaitReview({
              runId,
              cwd,
              proved,
              seen: [],
              untilBlocked,
              returnConflicts: true,
              returnFailedCi: true,
            });
            if (standing._tag === "Held") {
              return yield* Workflow.suspend(yield* WorkflowInstance);
            }
            if (untilBlocked && standing._tag === "Ready") {
              const { target } = yield* branchesNow;
              if (target !== provedTarget) {
                return {
                  _tag: "Waiting",
                  why: [`${mr} was retargeted to ${target}`],
                } satisfies ReviewStanding;
              }
            }
            return standing;
          });
        const awaited = (at: number, proved: string) =>
          Activity.make({
            name: `review.${at}`,
            success: ReviewStandingSchema,
            error: WorkflowError,
            execute: reviewAt(proved),
          });

        let proved = yield* proveHead(proving("checks.0", null));
        if (repair) {
          return `${mr} proved at ${proved} and left open for Release`;
        }
        let waits = 0;
        let rounds = 0;
        let gos = 0;
        let stagings = 0;
        let merged: Omit<Landed, "recovery"> | null = null;
        // WARNING: journaled, so a replay asks what the first pass asked, whatever the settings say now.
        const sharing = yield* Activity.make({
          name: "share-settings",
          success: Schema.Struct({ on: Schema.Boolean, channel: Schema.String }),
          execute: Effect.gen(function* () {
            const on = Str.trim(yield* host.config(SHARE_SETTINGS.on)) === "true";
            const channel = Str.trim(yield* host.config(SHARE_SETTINGS.channel));
            return { on, channel };
          }),
        });
        const channel = sharing.channel;
        if (sharing.on && channel === "") {
          yield* host.record(
            runId,
            `${SHARE_SETTINGS.on} is on but ${SHARE_SETTINGS.channel} names no channel, so nothing is shared for approval`,
          );
        }
        let shared = !sharing.on || channel === "";
        const slack = sharing.on && channel !== "" ? yield* connection("slack") : null;
        if (slack !== null && slack.state !== "ok") {
          yield* host.record(runId, `not posting for approval as you: ${slack.detail}`);
        }
        let shares = 0;
        let askedAt: string | null = null;
        const standingAt = (name: string) =>
          Activity.make({
            name,
            success: ReviewStandingSchema,
            error: WorkflowError,
            execute: host.review({ runId, cwd, proved, seen: [] }),
          });
        const offerShare = (at: number) =>
          Effect.gen(function* () {
            if (!waitsOnApproval(yield* standingAt(`share-standing.${at}`))) {
              return;
            }
            shares += 1;
            askedAt = proved;
            const answer = yield* shareAsk(
              ask({
                name: nth("share-for-approval", shares),
                prompt:
                  slack !== null && slack.state !== "ok"
                    ? `${mr} at ${short(proved)} waits for a teammate's approval. Share it in ${channel} yourself: ${slack.detail}. Fix: ${slack.fix}. Confirm when shared, or wait for changes.`
                    : `${mr} at ${short(proved)} waits for a teammate's approval. Check it first. ${SHARE.post} posts it in ${channel} as its title, linked, and nothing else; ${SHARE.wait} posts nothing and asks again once its head moves.`,
                options: [
                  {
                    id: slack !== null && slack.state !== "ok" ? "I shared it" : SHARE.post,
                    recommended: true,
                    humansSay: "release",
                  },
                  SHARE.wait,
                ],
              }),
              { round: shares },
            );
            if (answer === SHARE.wait) {
              return yield* host.record(
                runId,
                `not shared at ${short(proved)}: waiting for ${mr} to change`,
              );
            }
            if (answer === "I shared it") {
              shared = true;
              return yield* host.record(runId, `shared by the operator: ${mr} in ${channel}`);
            }
            if (!waitsOnApproval(yield* standingAt(`${nth("share", shares)}.standing`))) {
              return yield* host.record(
                runId,
                `not shared: ${mr} no longer waits for a teammate's approval`,
              );
            }
            const posted = yield* sharePost(
              Activity.make({
                name: nth("share", shares),
                success: Shared,
                execute: host.shareForApproval({ runId, cwd, channel }),
              }),
              { round: shares },
            );
            shared = posted.posted;
            yield* host.record(
              runId,
              posted.posted
                ? `shared ${mr} in ${channel} for approval: ${posted.link ?? posted.why ?? "permalink missing"}`
                : `did not share ${mr} in ${channel}: ${posted.why ?? "no reason given"}`,
            );
          });
        while (merged === null) {
          waits += 1;
          if (!shared && askedAt !== proved) {
            yield* offerShare(waits);
          }
          const standing = yield* reviewWait(awaited(waits, proved));
          yield* gone(standing);
          if (
            standing._tag === "Moved" ||
            standing._tag === "Conflicting" ||
            standing._tag === "FailedCi"
          ) {
            proved = yield* proveHead(
              proving(`checks.${waits}`, null, standing._tag === "FailedCi" ? standing.head : null),
            );
            continue;
          }
          if (standing._tag === "Unanswered") {
            rounds += 1;
            const n = rounds;
            const given = standing.comments;
            const head = yield* comments(
              Effect.gen(function* () {
                const ownRepo = yield* Activity.make({
                  name: `answer-${n}.own-repo`,
                  success: Schema.Boolean,
                  execute: host.isOwnRepository({ target: url, cwd }),
                });
                const answered = yield* agentWork({
                  ...as(`answer-${n}`),
                  pushes: true,
                  clears: RELEASE_CLEARS.answer(url),
                  instructions: steps.answer,
                  input: {
                    ...input,
                    comments: commentLines(given),
                    round: String(n),
                    verify: yield* checksNow,
                  },
                  output: ownRepo ? Answered : PublicAnswered,
                });
                const settled = yield* Activity.make({
                  name: `answer-${n}.settle`,
                  success: Schema.Struct({ head: Schema.String, answers: SettledAnswersSchema }),
                  error: WorkflowError,
                  execute: Effect.gen(function* () {
                    const read = yield* host.reviewHead({
                      runId,
                      cwd,
                      commits: Arr.flatMap(answered.answers, (one) =>
                        one.commit === undefined ? [] : [one.commit],
                      ),
                    });
                    const answers = settleAnswers({
                      given,
                      answers: answered.answers,
                      onHead: read.carries,
                      open: read.open,
                    });
                    if (answers.replies.length === 0 && answers.carried.length > 0) {
                      return yield* park(
                        `answer-${n} answered none of the comments it was given: ${Arr.join(
                          Arr.map(answers.carried, (one) => one.url),
                          ", ",
                        )}`,
                      );
                    }
                    return { head: read.head, answers };
                  }),
                });
                for (const reply of settled.answers.replies) {
                  const commentUrlPrefix = Option.match(
                    Arr.findFirst(given, (one) => one.id === reply.id),
                    { onNone: () => "", onSome: (one) => `${one.url}\n\n` },
                  );
                  const replied = yield* withPublicReword({
                    initial: reply.body,
                    render: (body) =>
                      commentUrlPrefix !== "" && !Str.startsWith(commentUrlPrefix)(body)
                        ? `${commentUrlPrefix}${body}`
                        : body,
                    publish: (rendered, rewordAttempt) =>
                      Activity.make({
                        name:
                          rewordAttempt === 0
                            ? `answer-${n}.reply.${reply.id}`
                            : `answer-${n}.reply.${reply.id}-reword-${rewordAttempt}`,
                        success: ReplyOutcome,
                        error: WorkflowError,
                        execute: host.reply({
                          runId,
                          cwd,
                          comment: reply.id,
                          body: rendered,
                          ...(reply.kind !== undefined && { kind: reply.kind }),
                        }),
                      }).pipe(
                        Effect.map((outcome) =>
                          outcome === "posted" || outcome === "already"
                            ? { ok: true as const, message: outcome }
                            : outcome,
                        ),
                      ),
                    reword: ({ attempt: rewordAttempt, maxAttempts, rendered, refusal }) =>
                      agentWork({
                        ...as(`answer-${n}-reply-${reply.id}-reword-${rewordAttempt}`),
                        instructions: PUBLIC_REWORD_TEMPLATE,
                        input: {
                          attempt: String(rewordAttempt),
                          max_attempts: String(maxAttempts),
                          refusal,
                          offending: rendered,
                          guidance: Arr.join(
                            [
                              `Return \`body\` with the reply to review comment ${reply.id} rewritten for the target repository's own readers.`,
                              "Keep the technical answer accurate and do not mention Collie, Runs, Run ids, or internal workflow steps.",
                            ],
                            "\n",
                          ),
                        },
                        output: RewordedReply,
                      }).pipe(Effect.map((rewritten) => rewritten.body)),
                  });
                  if (!replied.result.ok) {
                    return yield* new WorkflowError({
                      reason: replied.exhausted
                        ? `Reply to comment ${reply.id} was refused after ${replied.attempts} automatic reword attempts: ${replied.result.message}`
                        : replied.result.message,
                    });
                  }
                }
                return settled.head;
              }),
              { round: n },
            );
            if (head !== proved) {
              proved = yield* proveHead(proving(`answer-${n}.checks`, { pass: "fix", round: n }));
            }
            continue;
          }
          if (standing._tag !== "Ready") {
            continue;
          }
          const ready = yield* Activity.make({
            name: `review.${waits}.target`,
            success: Branches,
            error: WorkflowError,
            execute: branchesNow,
          });
          if (ready.target !== provedTarget) {
            given = null;
            proved = yield* proveHead(proving(`retarget.${waits}.checks`, null));
            continue;
          }
          repairs = 0;
          ciBefore = null;

          gos += 1;
          const head = standing.head;
          const approvers = Arr.join(standing.approvers, ", ") || "nobody the forge names";
          const answer = yield* mergeGo(
            given !== null && gos === 1 && holdsFor(given, standing, ready.target)
              ? Activity.make({
                  name: `go-${gos}.given`,
                  success: Schema.String,
                  execute: host
                    .record(
                      runId,
                      `go ${gos}: the human's Release at ${short(head)} is the go, so nobody was asked`,
                    )
                    .pipe(Effect.as(goes[0] ?? GO.finish)),
                })
              : Effect.gen(function* () {
                  const grant = yield* Activity.make({
                    name: `go-${gos}.grant`,
                    success: MergeGoGrantSchema,
                    execute: host.mergeGoGrant({
                      runId,
                      cwd,
                      head,
                      mergeOnly,
                      mrs: [mr],
                    }),
                  });
                  if (grant._tag === "Granted") {
                    yield* Activity.make({
                      name: `go-${gos}.granted`,
                      execute: host.record(
                        runId,
                        `go ${gos}: the Project Manager's grant to merge into ${grant.branch} is the go, so nobody was asked`,
                      ),
                    });
                    return goes[0] ?? GO.finish;
                  }
                  return yield* ask({
                    name: `go-${gos}`,
                    shipping: {
                      action: goes[0] === GO.test ? "stage" : "merge",
                      head,
                      target: ready.target,
                    },
                    prompt: `${mergeAlone ? GO.merge : GO.release} ${mr} at ${short(head)} into ${ready.target}, approved by ${approvers}? ${offered} Finish leaves it open.`,
                    options: Arr.map([...goes, GO.finish], (id, at) => ({
                      id,
                      recommended: at === 0,
                    })),
                  });
                }),
            { round: gos },
          );
          if (answer === GO.finish) {
            yield* host.record(runId, `go ${gos}: finished with ${mr} left open`);
            return `${mr} was left open`;
          }
          const slugs = yield* claim(
            claimed(`go-${gos}.claim`).pipe(Effect.map((held) => held?.slugs ?? null)),
          );
          if (slugs === null) {
            yield* host.record(
              runId,
              `go ${gos}: finished without the Helle claims, ${mr} left open`,
            );
            return `${mr} was left open`;
          }
          const giveBack =
            slugs.length === 0
              ? Effect.void
              : Activity.make({
                  name: `go-${gos}.give-back`,
                  execute: Effect.asVoid(host.release(runId)),
                });
          // WARNING: the claim can wait on a teammate or a question, so the review is read once it is held.
          const still = yield* Activity.make({
            name: `go-${gos}.check`,
            success: ReviewStandingSchema,
            error: WorkflowError,
            execute: reviewAt(head, true),
          });
          if (still._tag !== "Ready") {
            yield* giveBack;
            yield* host.record(
              runId,
              `go ${gos} no longer holds for ${short(head)}: ${notReady(still)}`,
            );
            continue;
          }
          const policyHeld = yield* Activity.make({
            name: `go-${gos}.policy`,
            success: Schema.Boolean,
            execute: Effect.gen(function* () {
              const questions = yield* host.asked(runId);
              const goQuestion = Option.getOrUndefined(
                Arr.findFirst(questions, (one) => one.name === `go-${gos}`),
              );
              if (goQuestion?.by?.origin !== "host") {
                return true;
              }
              return (yield* host.releasePolicy(runId)) === "automatic";
            }),
          });
          if (!policyHeld) {
            yield* giveBack;
            yield* host.record(
              runId,
              `go ${gos} no longer holds for ${short(head)}: the Project's Release policy is now manual`,
            );
            continue;
          }
          let production: ProductionGo | null = null;
          const mrStage = staging({
            runId,
            cwd,
            jobs: testJobs,
            stage: (name, at) =>
              agentWork({
                ...as(name),
                input: { ...input, head: at, stage_jobs: quoted(testJobs) },
                clears: RELEASE_CLEARS.stageMergeRequest(url),
                instructions: steps.stageMergeRequest,
                output: StagedMergeRequest,
              }),
            unstage: (name, at, failure) =>
              agentWork({
                ...as(name),
                input: { ...input, head: at, failure },
                clears: RELEASE_CLEARS.rollback(url),
                instructions: steps.unstage,
                output: RolledBack,
              }),
          });
          if (answer === GO.test) {
            stagings += 1;
            const n = stagings;
            const unstage = (failure: string, failing: string) =>
              Effect.gen(function* () {
                yield* mrStage.off(nth("unstage", n), failure, failing);
                yield* giveBack;
              });
            const tested = yield* stageMr(
              Effect.gen(function* () {
                const { read: onStage, jobs } = yield* mrStage.put(nth("stage", n), head);
                const readStage = host.readStage({ runId, cwd, head, jobs });
                if (onStage._tag === "Moved") {
                  const moved = `its head moved to ${short(onStage.head)}`;
                  yield* unstage(
                    moved,
                    `stage of ${mr} at ${short(head)} no longer holds: ${moved}`,
                  );
                  yield* host.record(
                    runId,
                    `go ${gos} no longer holds for ${short(head)}: ${moved}`,
                  );
                  return { _tag: "Moved" } as const;
                }
                if (onStage._tag === "Failed") {
                  yield* unstage(
                    onStage.why,
                    `stage of ${mr} at ${short(head)} failed: ${onStage.why}`,
                  );
                  yield* host.record(
                    runId,
                    `stage of ${short(head)} failed: ${onStage.why}; stage is back on what production carries`,
                  );
                  const fixed = yield* fixRound(
                    [
                      {
                        severity: "blocker",
                        title: onStage.why,
                        detail: `Collie staged ${short(head)}, the merge request's head, from its pipeline, and this is what failed. Stage is back on what production carries.`,
                      },
                    ],
                    1,
                  );
                  return { _tag: "Fixed", n: fixed.n } as const;
                }
                return { _tag: "Staged", jobs: onStage.jobs, readStage } as const;
              }),
              { round: n },
            );
            if (tested._tag === "Moved") {
              continue;
            }
            if (tested._tag === "Fixed") {
              proved = yield* proveHead(
                proving(`fix-${tested.n}.checks`, { pass: "fix", round: tested.n }),
              );
              continue;
            }
            const go = yield* productionGo(
              Effect.gen(function* () {
                const go = yield* ask({
                  name: nth("production", n),
                  shipping: { action: "deploy", head },
                  prompt: `Stage carries ${mr} at \`${short(head)}\` for testing, unmerged: ${plays(tested.jobs)}. Test it there, then: ${PRODUCTION.send} merges it at that head, tags it and plays production with no further question; ${PRODUCTION.leave} merges and tags it, and waits until production carries it, whoever plays it; ${GO.finish} merges nothing and rolls stage back.`,
                  options: [
                    { id: PRODUCTION.send, recommended: true },
                    PRODUCTION.leave,
                    GO.finish,
                  ],
                });
                if (go === GO.finish) {
                  yield* unstage(
                    `the human finished with ${mr} unmerged`,
                    `${mr} was left open, but stage was not rolled back`,
                  );
                  yield* host.record(runId, `the production go: finished with ${mr} left open`);
                  return GO.finish;
                }
                const holds = yield* Activity.make({
                  name: `${nth("production", n)}.check`,
                  success: Schema.NullOr(Schema.String),
                  error: WorkflowError,
                  execute: Effect.gen(function* () {
                    const standing = yield* reviewAt(head, true);
                    if (standing._tag !== "Ready") {
                      return notReady(standing);
                    }
                    const now = yield* tested.readStage;
                    if (now._tag === "Moved") {
                      return `its head moved to ${short(now.head)}`;
                    }
                    return now._tag === "Failed" ? now.why : null;
                  }),
                });
                if (holds !== null) {
                  const why = `the production go no longer holds for ${short(head)}: ${holds}`;
                  yield* unstage(why, why);
                  yield* host.record(runId, why);
                  return null;
                }
                return go === PRODUCTION.send ? PRODUCTION.send : PRODUCTION.leave;
              }),
              { round: n },
            );
            if (go === GO.finish) {
              return `${mr} was left open, and stage rolled back`;
            }
            if (go === null) {
              continue;
            }
            production = go;
          }
          const outcome = yield* merge(
            Activity.make({
              name: `merge.${gos}`,
              success: Schema.Union([MergeOutcomeSchema, Unheld]),
              error: WorkflowError,
              // WARNING: parks inside, keeping the claim, so a resume merges afresh.
              execute: Effect.gen(function* () {
                for (let attempt = 1; ; attempt++) {
                  const outcome = yield* host.merge({ runId, cwd, head, target: provedTarget });
                  if (outcome._tag !== "Transient") {
                    return outcome;
                  }
                  if (outcome.inFlight === true) {
                    if (attempt === MERGE_ATTEMPTS) {
                      return yield* park(
                        `The forge could not merge ${mr} at ${short(head)} after ${attempt} attempt(s): ${outcome.reason}`,
                        "forge-unavailable",
                      );
                    }
                    yield* Effect.sleep(yield* MERGE_SPACING);
                    continue;
                  }
                  const standing = yield* host.review({ runId, cwd, proved: head, seen: [] });
                  if (standing._tag !== "Ready" && standing._tag !== "Unreadable") {
                    return Unheld.make({ standing });
                  }
                  if (standing._tag === "Unreadable" || attempt === MERGE_ATTEMPTS) {
                    return yield* park(
                      `The forge could not merge ${mr} at ${short(head)} after ${attempt} attempt(s): ${standing._tag === "Unreadable" ? standing.reason : outcome.reason}`,
                      "forge-unavailable",
                    );
                  }
                  yield* Effect.sleep(yield* MERGE_SPACING);
                }
              }),
            }),
            { round: gos },
          );
          if (outcome._tag === "Merged") {
            merged = { sha: outcome.sha, slugs, production };
            continue;
          }
          if (outcome._tag === "MergedOutside") {
            yield* giveBack;
            return yield* fail(
              `${mr} was merged outside this Run by ${outcome.by}, so nothing was tagged`,
            );
          }
          const why =
            outcome._tag === "Unheld"
              ? notReady(outcome.standing)
              : outcome._tag === "TargetMoved"
                ? `${mr} was retargeted to ${outcome.target}`
                : outcome._tag === "HeadMoved"
                  ? `the head moved to ${short(outcome.head)} before the merge`
                  : outcome.reason;
          if (production !== null) {
            yield* stageMr(
              mrStage.off(nth("unstage", stagings), why, `${mr} was not merged: ${why}`),
              { round: stagings },
            );
          }
          yield* giveBack;
          if (
            outcome._tag === "Unheld" ||
            outcome._tag === "TargetMoved" ||
            outcome._tag === "HeadMoved"
          ) {
            yield* host.record(
              runId,
              `go ${gos} no longer holds${outcome._tag === "HeadMoved" ? "" : ` for ${short(head)}`}: ${why}`,
            );
            continue;
          }
          const policyChanged = yield* Activity.make({
            name: `merge.${gos}.policy`,
            success: Schema.Boolean,
            execute: Effect.gen(function* () {
              if (outcome._tag !== "Refused") {
                return false;
              }
              const questions = yield* host.asked(runId);
              const goQuestion = Option.getOrUndefined(
                Arr.findFirst(questions, (one) => one.name === `go-${gos}`),
              );
              return (
                goQuestion?.by?.origin === "host" &&
                (yield* host.releasePolicy(runId)) !== "automatic"
              );
            }),
          });
          if (policyChanged) {
            yield* host.record(
              runId,
              `go ${gos} no longer holds for ${short(head)}: the Project's Release policy is now manual`,
            );
            continue;
          }
          const refused = yield* Activity.make({
            name: `merge.${gos}.check`,
            success: ReviewStandingSchema,
            error: WorkflowError,
            execute: Effect.gen(function* () {
              const read = yield* host.review({ runId, cwd, proved: head, seen: [] });
              if (outcome._tag === "Refused" && outcome.integration && read._tag === "Ready") {
                return yield* park(
                  `${outcome.reason}. Integrate the current target and renumber any competing migrations on ${mr}`,
                );
              }
              return read;
            }),
          });
          if (refused._tag !== "Ready") {
            yield* host.record(
              runId,
              `go ${gos} no longer holds for ${short(head)}: ${notReady(refused)}`,
            );
            continue;
          }
          return yield* fail(`the forge refused to merge ${mr}: ${outcome.reason}`);
        }
        landed = { ...merged, recovery: "" };
      }

      const released = `${mr} merged at ${landed.sha}`;
      const unreleased = (findings: ReadonlyArray<Finding> = []) =>
        `${released}, but nothing was released: ${formatFindings(findings)}`;
      const giveBack = landed.slugs.length === 0 ? Effect.void : host.release(runId);
      if (mergeOnly) {
        yield* giveBack;
        return released;
      }
      const readTag = (options: Parameters<typeof host.readTag>[0]) =>
        Effect.gen(function* () {
          let read = yield* host.readTag(options);
          if (read._tag === "Unproved" || read._tag === "StageFailed") {
            return read;
          }
          for (const merged of tagMerges) {
            if (merged === options.merged) {
              continue;
            }
            const included = yield* host.readTag({ ...options, merged });
            if (included._tag === "Unproved" || included._tag === "StageFailed") {
              return included;
            }
            if (included._tag === "Proved") {
              read = included;
            }
          }
          return read;
        });
      if (assessed.is_package) {
        const tagged = yield* tag(
          Effect.gen(function* () {
            const tagged = yield* agentWork({
              ...as("tag"),
              input: { ...input, merged: landed.sha, recovery: landed.recovery },
              clears: RELEASE_CLEARS.tag(url),
              instructions: steps.tag,
              output: Tagged,
            });
            if (tagged.verdict === "findings") {
              return yield* fail(unreleased(tagged.findings));
            }
            const read = yield* Activity.make({
              name: "read-tag",
              success: TagReadSchema,
              execute: readTag({
                runId,
                cwd,
                tag: tagged.tag,
                merged: landed.sha,
                pipeline: tagged.pipeline_url || null,
                proves: "finished",
              }),
            });
            if (read._tag === "Unproved") {
              return yield* fail(`${released}, but ${tagged.tag} is not released: ${read.why}`);
            }
            return tagged;
          }),
        );
        yield* giveBack;
        return `${released}, released as ${tagged.tag}`;
      }

      const tagStages = stageJobs.length > 0;
      const { staged, pipeline, read } = yield* stage(
        Effect.gen(function* () {
          const staged = yield* agentWork({
            ...as("tag"),
            input: {
              ...input,
              merged: landed.sha,
              recovery: landed.recovery,
              stage_jobs: quoted(stageJobs),
            },
            clears: tagStages ? RELEASE_CLEARS.stage(url) : RELEASE_CLEARS.tagTested(url),
            instructions: tagStages ? steps.stage : steps.tagTested,
            output: Staged,
          });
          if (staged.verdict === "findings" && Str.trim(staged.tag) === "") {
            return yield* fail(unreleased(staged.findings));
          }
          const pipeline = staged.pipeline_url || null;
          // WARNING: a tag that is not proved leaves shared work half-done, so the claim stays with this Run for Release again.
          const read = yield* Activity.make({
            name: "read-tag",
            success: TagReadSchema,
            execute: readTag({
              runId,
              cwd,
              tag: staged.tag,
              merged: landed.sha,
              pipeline,
              proves: "staged",
              stage: tagStages ? [...new Set([...stageJobs, ...(staged.stage_jobs ?? [])])] : [],
              production: Arr.map(staged.production_jobs ?? [], (job) => job.name),
            }),
          });
          if (read._tag === "StageFailed") {
            const stageFailed = `${released}, but stage failed after the merge: ${read.why}`;
            yield* agentWork({
              ...as("rollback"),
              input: { ...input, merged: landed.sha, failure: read.why },
              clears: RELEASE_CLEARS.rollback(url),
              instructions: steps.rollback,
              output: RolledBack,
            });
            const back = yield* Activity.make({
              name: "read-rollback",
              success: RollbackReadSchema,
              execute: host.readRollback({ runId, cwd, off: [landed.sha] }),
            });
            // WARNING: only a stage the forge shows back on production's release is safe to give back.
            if (back._tag === "Unshown") {
              return yield* fail(`${stageFailed}. Its rollback is not shown: ${back.why}`);
            }
            yield* giveBack;
            return yield* fail(
              `${stageFailed}. Stage is back on what production carries, nothing went to production, and the merge stands: the fix is a new merge request`,
            );
          }
          if (read._tag === "Unproved") {
            return yield* fail(
              `${released}, but ${staged.tag} is not ready for production: ${read.why}`,
            );
          }
          return { staged, pipeline, read };
        }),
      );

      const jobs = read._tag === "Proved" ? read.production : [];
      const answer =
        read._tag !== "Proved"
          ? null
          : (landed.production ??
            (yield* productionGo(
              ask({
                name: "production",
                shipping: { action: "deploy", tag: staged.tag },
                prompt: `${staged.tag} of ${mr} is on stage: stage carries \`${short(landed.sha)}\`. Verify stage, then: ${PRODUCTION.send} plays ${plays(jobs)}; ${PRODUCTION.leave} waits until production carries it, whoever plays it.`,
                options: [{ id: PRODUCTION.send, recommended: true }, PRODUCTION.leave],
              }),
            )));
      yield* playProduction(
        Effect.gen(function* () {
          let played = false;
          if (answer === PRODUCTION.send && read._tag === "Proved") {
            played = true;
            const now = yield* Activity.make({
              name: "production.read",
              success: ProductionReadSchema,
              execute: Effect.gen(function* () {
                let pending: typeof ProductionReadSchema.Type = { _tag: "Carried" };
                for (const merged of tagOnly ? tagMerges : [landed.sha]) {
                  const now = yield* host.readProduction({
                    runId,
                    cwd,
                    tag: staged.tag,
                    at: read.at,
                    merged,
                    pipeline: pipeline ?? "",
                    jobs: Arr.map(jobs, (job) => job.name),
                  });
                  if (now._tag === "Unproved") {
                    return now;
                  }
                  if (now._tag === "Play") {
                    pending = now;
                  }
                }
                return pending;
              }),
            });
            if (now._tag === "Unproved") {
              return yield* fail(
                `${released} and tagged ${staged.tag}, but nothing was sent to production: ${now.why}`,
              );
            }
            if (now._tag === "Play" && now.jobs.length > 0) {
              yield* agentWork({
                ...as("production"),
                input: { ...input, merged: landed.sha, jobs: plays(now.jobs) },
                clears: RELEASE_CLEARS.production(url, now.jobs),
                instructions: steps.production,
                output: Played,
              });
            } else {
              yield* host.record(
                runId,
                now._tag === "Carried"
                  ? "production already carries the merge, so nothing was played"
                  : "somebody already started the production jobs, so nothing was played",
              );
            }
          }
          // WARNING: the forge decides when production carries the merge, never an Output.
          for (const sha of tagOnly ? tagMerges : [landed.sha]) {
            const carried = yield* host.awaitProduction({
              runId,
              cwd,
              sha,
              jobs,
              played,
              url,
              slug: landed.slugs.length === 0 ? undefined : Arr.join(landed.slugs, ", "),
            });
            if (!carried) {
              return yield* Workflow.suspend(yield* WorkflowInstance);
            }
          }
        }),
      );
      yield* giveBack;
      return `${released}, released as ${staged.tag}, in production`;
    });

export default defineWorkflow({
  id: "release",
  shipsOnStart: "release",
  shipsOnStartUnless: { ship: "merge" },
  connections: {
    needs: {
      helle: { with: "Holds the release while it ships" },
      gitlab: { with: "Merges, tags and watches the pipeline" },
    },
    uses: {
      slack: {
        with: "Posts it for approval as you",
        without: "Asks you to share it yourself",
      },
    },
  },
  title: "release — merge and tag a merge request on a human's go",
  releaseSet: "mr",
  description:
    "Takes one merge request the rest of the way: it waits, at no model cost, until the merge request is approved, answered, green and mergeable at a head the Run's checks proved, asks the human for the go, then claims the repository, merges at that head, tags the release and reads the tag back on origin. An application is staged, from its merge request before the merge or from its tag after it, and goes to production on the human's go. Given several, it releases each by a Release Run of its own, a blocker's before those waiting on it.",
  input: ReleaseOptions,
  output: Schema.String,
  agents: { roles: { release: {} } },
  hints: { mr: "diff-target", merge_only: "internal", together: "internal", head: "internal" },
  path: [
    checkingOut,
    assess,
    proveHead,
    reviewWait,
    mergeGo,
    claim,
    merge,
    stage,
    productionGo,
    playProduction,
  ],
  followUps: [
    {
      id: "release-again",
      title: "Release again",
      workflow: "self",
      when: "failed",
      inputs: { mr: "started-with", ship: "started-with", together: "started-with" },
      eligible: startedWithOne,
    },
  ],
  run: runRelease(false),
});

export const repair = defineWorkflow({
  id: "repair",
  connections: {
    needs: { gitlab: { with: "Reads the merge request and proves its repaired head" } },
  },
  title: "Repair a target conflict",
  description:
    "Merge the current target into an open merge request, plain-push the repair and prove its Checks. Leave it open for Release.",
  input: Schema.Struct({ mr: Schema.String }),
  hints: { mr: "diff-target" },
  output: Schema.String,
  agents: { roles: { release: {} } },
  path: [checkingOut, proveHead],
  followUps: shippingOffers,
  run: runRelease(true),
});
