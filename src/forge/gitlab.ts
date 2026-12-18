import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Arr from "effect/Array";
import { stripVTControlCharacters } from "node:util";
import {
  DateTime,
  Effect,
  FileSystem,
  Option,
  Order,
  Path,
  Redacted,
  Result,
  Schema,
} from "effect";
import { CommandLine } from "effect/process";
import { mrWords } from "../board-model";
import type {
  ApprovalRule,
  Approver,
  ForgeChecks,
  Mergeability,
  MrDetails,
  MrPanel,
  MrRef,
  MrUnavailable,
  ChangeDiff,
  ChangeDiffRead,
  ChangeThread,
  ChangeThreadsRead,
  DiffLine,
  ThreadWrite,
} from "../board-model";
import { epochMs } from "../time";
import { failedTestsIn } from "../own-tests";
import { keepCredentialHelper, projectHere, whatItSaid } from "../mr";
import type { Runner } from "../mr";
import type {
  DeployTier,
  ProductionWaitRead,
  ReleasedRead,
  DeployedRead,
  StagingEnvironment,
  StagingRead,
  Forge,
  ForBranch,
  FromBranchList,
  BaseJobRead,
  TargetJobRead,
  FailedAttempt,
  JobRead,
  JobState,
  PipelineRead,
  PipelineStart,
  TagPipelineRead,
  ReviewRequest,
} from "./forge";
import type { ForgeHttp } from "./http";
import { loginReadiness, pagesAs, recheckLogin, request, requestAs, requestText } from "./http";
import type { Answered, ForgeLogin } from "./http";
import {
  listIssues,
  listRequests,
  createIssue,
  commentIssue,
  postReview,
  approveReview,
  descendsFrom,
  approvedAt,
  findReviewNote,
  reviewChanges,
  viewerLogin,
  myMergeRequests,
} from "./threads";
import {
  changeFileOf,
  judgeComments,
  mergeReadback,
  REVISION,
  shortSha,
  unavailable,
} from "./review";
import { markedBody, threadNote, writeThread } from "./discussion";
import type { ForgeComment, MergeAnswer, ReviewRead } from "./review";

export const MR_TEMPLATE = ".gitlab/merge_request_templates/default.md";
export const GLAB_RELOGIN = "glab auth login";

export function repoArgs(project: string | null) {
  return project ? ["--repo", project] : [];
}

const whereOf = (ref: MrRef) => (ref.project ? `${ref.project}!${ref.iid}` : `!${ref.iid}`);

export function hostOf(project: string | null) {
  const host = Option.getOrUndefined(
    Option.map(Option.fromNullishOr(project), (present) => Str.split(present, "/")[0]),
  );
  return host && pipe(host, Str.includes(".")) ? host : null;
}

// WARNING: GitLab sends null for an absent value, so every field it may omit is also nullable.
const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String));
const optionalFlag = Schema.optionalKey(Schema.NullOr(Schema.Boolean));
const optionalCount = Schema.optionalKey(Schema.NullOr(Schema.Finite));
const optionalStatus = Schema.optionalKey(
  Schema.NullOr(Schema.Struct({ status: optionalText, sha: optionalText, web_url: optionalText })),
);

const MrFields = Schema.Struct({
  iid: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  title: optionalText,
  state: optionalText,
  draft: optionalFlag,
  work_in_progress: optionalFlag,
  author: Schema.optionalKey(Schema.NullOr(Schema.Struct({ username: optionalText }))),
  assignees: Schema.optionalKey(
    Schema.NullOr(Schema.Array(Schema.Struct({ username: optionalText }))),
  ),
  source_branch: optionalText,
  source_project_id: optionalCount,
  target_project_id: optionalCount,
  target_branch: optionalText,
  sha: optionalText,
  merge_commit_sha: optionalText,
  squash_commit_sha: optionalText,
  merged_at: optionalText,
  updated_at: optionalText,
  web_url: optionalText,
  head_pipeline: optionalStatus,
  pipeline: optionalStatus,
  blocking_discussions_resolved: optionalFlag,
  merge_when_pipeline_succeeds: optionalFlag,
  user_notes_count: optionalCount,
  approvals_required: optionalCount,
  approvals_left: optionalCount,
  detailed_merge_status: optionalText,
  merge_status: optionalText,
});

const Approvals = Schema.Struct({
  approvals_required: optionalCount,
  approvals_left: optionalCount,
  approved_by: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({})))),
});
const Discussion = Schema.Struct({
  notes: Schema.Array(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Finite),
      body: Schema.optionalKey(Schema.String),
      system: optionalFlag,
      resolvable: optionalFlag,
      resolved: optionalFlag,
    }),
  ),
});

const SETTLING_MERGE = new Set([
  "checking",
  "unchecked",
  "preparing",
  "approvals_syncing",
  "cannot_be_merged_recheck",
]);

function mergeabilityOf(detailed: string | null | undefined, legacy: string | null | undefined) {
  const said = detailed ?? (legacy === "can_be_merged" ? "mergeable" : legacy);
  if (said === undefined || said === null || said === "") {
    const returned: Mergeability | undefined = undefined;
    return returned;
  }
  const words = pipe(said, Str.replaceAll("_", " "));
  if (said === "mergeable") {
    const returned: Mergeability | undefined = { state: "mergeable", said: words };
    return returned;
  }
  const returned: Mergeability | undefined = {
    state: SETTLING_MERGE.has(said) ? "unknown" : "blocked",
    said: words,
  };
  return returned;
}

// WARNING: never called from a render path or for a list; fetched once per Selection and cached per ref.
export function mrDetails<R>(ref: MrRef, cwd: string, run: Runner<R>) {
  const returned: Effect.Effect<MrPanel, never, R | ForgeHttp> = Effect.gen(function* () {
    const where = whereOf(ref);
    const named = ref.project ?? (yield* projectHere(cwd, run));
    const reached = projectRest({ ...ref, project: named }, cwd);
    if (!reached.ok) {
      return { _tag: "Unavailable", reason: reached.reason } satisfies MrUnavailable;
    }
    const { rest, login, project } = reached;
    const route = `${project}/merge_requests/${ref.iid}`;
    const [read, approvals, discussions] = yield* Effect.all(
      [
        rest(MrFields, `merge_requests/${ref.iid}`),
        rest(Approvals, `merge_requests/${ref.iid}/approvals`),
        pagesAs(Discussion, login, cwd, `${route}/discussions?`),
      ],
      { concurrency: "unbounded" },
    );
    if (!read.ok) {
      return {
        _tag: "Unavailable",
        reason: `could not read ${where}: ${read.reason}`,
        transient: read.transient,
      } satisfies MrUnavailable;
    }
    for (const part of [approvals, discussions]) {
      if (!part.ok && part.transient) {
        return {
          _tag: "Unavailable",
          reason: part.reason,
          transient: true,
        } satisfies MrUnavailable;
      }
    }
    const mr = read.value;
    const draft = mr.draft === true || mr.work_in_progress === true;
    const pipeline = mr.head_pipeline?.status ?? mr.pipeline?.status ?? "";
    const updated = mr.updated_at ? epochMs(mr.updated_at) : Number.NaN;
    const mergeable = mergeabilityOf(mr.detailed_merge_status, mr.merge_status);
    const details = {
      _tag: "Details",
      iid: mr.iid === undefined || mr.iid === null ? ref.iid : String(mr.iid),
      project: ref.project,
      title: mr.title ?? "",
      state: draft && mr.state === "opened" ? "draft" : (mr.state ?? ""),
      author: mr.author?.username ?? "",
      assignees: Arr.filter(
        Arr.map(mr.assignees ?? [], (one) => one.username ?? ""),
        (name) => name !== "",
      ),
      sourceBranch: mr.source_branch ?? "",
      fork: mr.source_project_id !== mr.target_project_id,
      targetBranch: mr.target_branch ?? "",
      pipeline,
      checks: yield* headChecks(rest, mr.head_pipeline ?? mr.pipeline ?? null, mr.sha ?? ""),
      approvals: approvals.ok
        ? approvalsOf(approvals.value)
        : approvalsLine(mr.approvals_required, mr.approvals_left),
      unresolved: discussions.ok
        ? Arr.some(discussions.value, (one) =>
            Arr.some(one.notes, (note) => note.resolvable === true && note.resolved !== true),
          )
        : mr.blocking_discussions_resolved === false,
      notes: mr.user_notes_count ?? 0,
      ...(discussions.ok && {
        comments: Arr.flatMap(discussions.value, (one) =>
          Arr.flatMap(one.notes, (note) =>
            note.system === true || note.id === undefined
              ? []
              : [{ id: String(note.id), body: note.body ?? "" }],
          ),
        ),
      }),
      headSha: pipe(mr.sha ?? "", Str.slice(0, 7)),
      head: mr.sha ?? "",
      mergedSha:
        mr.state === "merged" ? (mr.merge_commit_sha ?? mr.squash_commit_sha ?? mr.sha ?? "") : "",
      updatedAt: Number.isFinite(updated) ? updated : 0,
      url: mr.web_url ?? "",
      autoMerge: mr.merge_when_pipeline_succeeds === true,
    } satisfies MrDetails;
    const merged = mr.merged_at ? { ...details, mergedAt: mr.merged_at } : details;
    return mergeable === undefined ? merged : { ...merged, mergeable };
  });
  return returned;
}

const approvalsOf = (approvals: typeof Approvals.Type) =>
  approvals.approvals_required === 0 && (approvals.approved_by ?? []).length === 0
    ? ""
    : approvalsLine(approvals.approvals_required, approvals.approvals_left);

// WARNING: where neither approval field answers, say nothing rather than guess zero.
function approvalsLine(
  requiredOrNull: number | null | undefined,
  leftOrNull: number | null | undefined,
) {
  const required = requiredOrNull ?? undefined;
  const left = leftOrNull ?? undefined;
  if (required === undefined && left === undefined) {
    return "";
  }
  if (left === 0) {
    return "approved";
  }
  if (required === undefined) {
    return `${left} still needed`;
  }
  if (left === undefined) {
    return `${required} approval(s) required`;
  }
  return `${left} of ${required} still needed`;
}

function headChecks(
  rest: Rest,
  pipeline: {
    readonly status?: string | null;
    readonly sha?: string | null;
    readonly web_url?: string | null;
  } | null,
  head: string,
) {
  return Effect.gen(function* () {
    if (pipeline === null) {
      const returned: ForgeChecks = { state: "none" };
      return returned;
    }
    let matches = true;
    if (pipeline.sha && head !== "" && pipeline.sha !== head) {
      const commit = yield* rest(Commit, `repository/commits/${pipeline.sha}`);
      matches = commit.ok && commit.value.parent_ids.includes(head);
    }
    const checks: ForgeChecks = matches
      ? pipelineChecks(pipeline.status ?? "")
      : { state: "unknown" };
    const returned: ForgeChecks = pipeline.web_url ? { ...checks, url: pipeline.web_url } : checks;
    return returned;
  });
}

export function pipelineChecks(status: string) {
  if (status === "") {
    const returned: ForgeChecks = { state: "none" };
    return returned;
  }
  if (status === "success" || status === "passed") {
    const returned: ForgeChecks = { state: "passed" };
    return returned;
  }
  if (status === "failed") {
    const returned: ForgeChecks = { state: "failed", name: "pipeline" };
    return returned;
  }
  if (
    ["running", "pending", "created", "preparing", "waiting_for_resource", "scheduled"].includes(
      status,
    )
  ) {
    const returned: ForgeChecks = { state: "running" };
    return returned;
  }
  const returned: ForgeChecks = { state: "unknown" };
  return returned;
}

export function gitlabForProject<R>(project: string | null, cwd: string, run: Runner<R>) {
  return Effect.gen(function* () {
    const glab = yield* run("glab", ["--version"], cwd);
    if (glab.code !== 0) {
      return { ok: false, reason: "glab is not installed" };
    }

    const host = hostOf(project);
    if (!host) {
      return { ok: true, reason: "" };
    }
    return yield* loginReadiness(glabLoginTo(host), cwd, run);
  });
}

// WARNING: the authenticated user, not the assignee: a branch belongs to whoever pushes it.
export function glabLogin<R>(cwd: string, run: Runner<R>, project: string | null = null) {
  return Effect.gen(function* () {
    const named = project ?? (yield* projectHere(cwd, run));
    return yield* viewerLogin(glabLoginTo(hostOf(named) ?? "gitlab.com"), cwd);
  });
}

const ReviewRequested = Schema.Struct({
  web_url: Schema.String,
  title: Schema.String,
  author: Schema.Struct({ username: Schema.String }),
});

const reviewRequests = (host: string, login: string, cwd: string) =>
  Effect.map(
    pagesAs(
      ReviewRequested,
      glabLoginTo(host),
      cwd,
      `merge_requests?scope=all&state=opened&reviewer_username=${encodeURIComponent(login)}`,
    ),
    (listed) => {
      const returned: Answered<ReadonlyArray<ReviewRequest>> = listed.ok
        ? {
            ok: true,
            value: Arr.map(listed.value, (one) => ({
              url: one.web_url,
              title: one.title,
              author: one.author.username,
            })),
          }
        : listed;
      return returned;
    },
  );

const Environments = Schema.Array(
  Schema.Struct({ name: Schema.String, tier: optionalText, external_url: optionalText }),
);
const DeploymentItem = Schema.Struct({
  id: Schema.optionalKey(Schema.Finite),
  created_at: optionalText,
  sha: Schema.String,
  environment: Schema.Struct({ name: Schema.String }),
});
const Deployments = Schema.Array(DeploymentItem);
const DEPLOYMENT_MAX_PAGES = 10;
const isNewerDeployment = (
  candidate: typeof DeploymentItem.Type,
  current: typeof DeploymentItem.Type,
) => {
  const candidateTime = candidate.created_at ? epochMs(candidate.created_at) : Number.NaN;
  const currentTime = current.created_at ? epochMs(current.created_at) : Number.NaN;
  if (
    Number.isFinite(candidateTime) &&
    Number.isFinite(currentTime) &&
    candidateTime !== currentTime
  ) {
    return candidateTime > currentTime;
  }
  return (candidate.id ?? -1) > (current.id ?? -1);
};
const MergeBase = Schema.Struct({ id: optionalText });

export function liveTier(ref: MrRef, mergedSha: string, cwd: string) {
  return Effect.gen(function* () {
    if (mergedSha === "") {
      return null;
    }
    const api = projectRest(ref, cwd);
    if (!api.ok) {
      return null;
    }
    const tiers = new Map<string, DeployTier>();
    for (let page = 1; ; page++) {
      const environments = yield* api.rest(Environments, `environments?per_page=100&page=${page}`);
      if (!environments.ok) {
        return null;
      }
      for (const env of environments.value) {
        if (env.tier === "production" || env.tier === "staging") {
          tiers.set(env.name, env.tier);
        }
      }
      if (environments.value.length < 100) {
        break;
      }
    }
    if (tiers.size === 0) {
      return null;
    }
    const carries = (sha: string) =>
      Effect.gen(function* () {
        if (sha === mergedSha) {
          return true;
        }
        const base = yield* api.rest(
          MergeBase,
          `repository/merge_base?refs[]=${mergedSha}&refs[]=${sha}`,
        );
        return base.ok && base.value.id === mergedSha;
      });
    for (const tier of ["production", "staging"] as const) {
      for (const [name, envTier] of tiers) {
        if (envTier !== tier) {
          continue;
        }
        const deployments = yield* api.rest(
          Deployments,
          `deployments?environment=${encodeURIComponent(name)}&status=success&order_by=created_at&sort=desc&per_page=1`,
        );
        if (!deployments.ok) {
          return null;
        }
        const newest = deployments.value[0];
        if (newest !== undefined && (yield* carries(newest.sha))) {
          return tier;
        }
      }
    }
    return null;
  });
}

function productionListed(ref: MrRef, cwd: string) {
  const returned: Effect.Effect<boolean | null, never, ForgeHttp> = Effect.gen(function* () {
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return null;
    }
    for (let page = 1; ; page++) {
      const listed = yield* reached.rest(Environments, `environments?per_page=100&page=${page}`);
      if (!listed.ok) {
        return null;
      }
      if (Arr.some(listed.value, (env) => env.tier === "production")) {
        return true;
      }
      if (listed.value.length < 100) {
        return false;
      }
    }
  });
  return returned;
}

function productionWait(ref: MrRef, mergedSha: string, cwd: string) {
  const returned: Effect.Effect<ProductionWaitRead, never, ForgeHttp> = Effect.gen(function* () {
    const listed = yield* productionListed(ref, cwd);
    if (listed === false) {
      return "none";
    }
    if ((yield* liveTier(ref, mergedSha, cwd)) === "production") {
      return "carries";
    }
    return listed === null ? "unread" : "listed";
  });
  return returned;
}

const TagRefs = Schema.Array(Schema.Struct({ name: Schema.String }));

function releasedIn(ref: MrRef, mergedSha: string, cwd: string) {
  const returned: Effect.Effect<ReleasedRead, never, ForgeHttp> = Effect.gen(function* () {
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return reached;
    }
    if (mergedSha === "") {
      return { ok: false, reason: "no merged commit to look for" };
    }
    const refs = yield* reached.rest(
      TagRefs,
      `repository/commits/${mergedSha}/refs?type=tag&per_page=100`,
    );
    if (!refs.ok) {
      return refs;
    }
    const names = Arr.sort(
      Arr.map(refs.value, (one) => one.name),
      Order.make<string>((a, b) => Str.localeCompare(b, undefined, { numeric: true })(a)),
    );
    return { ok: true, tag: names.at(-1) ?? null };
  });
  return returned;
}

function deployed(ref: MrRef, tier: DeployTier, cwd: string) {
  const returned: Effect.Effect<DeployedRead, never, ForgeHttp> = Effect.gen(function* () {
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return reached;
    }
    const { rest } = reached;
    const names = new Set<string>();
    for (let page = 1; ; page++) {
      const listed = yield* rest(Environments, `environments?per_page=100&page=${page}`);
      if (!listed.ok) {
        return listed;
      }
      for (const env of listed.value) {
        if (env.tier === tier) {
          names.add(env.name);
        }
      }
      if (listed.value.length < 100) {
        break;
      }
    }
    if (names.size === 0) {
      return { ok: true, sha: null };
    }
    if (names.size > 1) {
      for (let page = 1; page <= DEPLOYMENT_MAX_PAGES; page++) {
        const newest = yield* rest(
          Deployments,
          `deployments?status=success&order_by=created_at&sort=desc&per_page=100&page=${page}`,
        );
        if (!newest.ok) {
          return newest;
        }
        const found = Option.getOrUndefined(
          Arr.findFirst(newest.value, (one) => names.has(one.environment.name)),
        );
        if (found !== undefined) {
          return { ok: true, sha: found.sha };
        }
        if (newest.value.length < 100) {
          return { ok: true, sha: null };
        }
      }
    }
    let best: typeof DeploymentItem.Type | null = null;
    for (const name of names) {
      const newest = yield* rest(
        Deployments,
        `deployments?environment=${encodeURIComponent(name)}&status=success&order_by=created_at&sort=desc&per_page=1`,
      );
      if (!newest.ok) {
        return newest;
      }
      const found = newest.value[0];
      if (found !== undefined && (best === null || isNewerDeployment(found, best))) {
        best = found;
      }
    }
    return { ok: true, sha: best?.sha ?? null };
  });
  return returned;
}

const EnvironmentDeployment = Schema.Struct({
  sha: Schema.String,
  status: Schema.String,
  deployable: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.String,
        pipeline: Schema.optionalKey(
          Schema.NullOr(Schema.Struct({ ref: Schema.String, sha: Schema.String })),
        ),
      }),
    ),
  ),
});

function stagingEnvironments<R>(
  ref: MrRef,
  commit: string | null,
  cwd: string,
  _run: Runner<R>,
  jobs?: ReadonlyArray<string>,
) {
  const returned: Effect.Effect<StagingRead, never, ForgeHttp> = Effect.gen(function* () {
    const api = projectRest(ref, cwd);
    if (!api.ok) {
      return api;
    }
    const unread = (reason: string) => ({
      ok: false as const,
      reason: `GitLab could not read ${ref.project}'s stage environments: ${reason}`,
    });
    const names: Array<string> = [];
    const addresses = new Map<string, string>();
    for (let page = 1; ; page++) {
      const listed = yield* api.rest(Environments, `environments?per_page=100&page=${page}`);
      if (!listed.ok) {
        return unread(listed.reason);
      }
      for (const env of listed.value) {
        if (env.tier === "staging") {
          names.push(env.name);
          if (env.external_url) {
            addresses.set(env.name, env.external_url);
          }
        }
      }
      if (listed.value.length < 100) {
        break;
      }
    }
    const environments: Array<StagingEnvironment> = [];
    const builtFrom = new Map<string, boolean>();
    for (const name of names) {
      let live: string | null = null;
      let hasCommit = false;
      for (
        let page = 1;
        page <= DEPLOYMENT_MAX_PAGES && (live === null || (commit !== null && !hasCommit));
        page++
      ) {
        const newest = yield* api.rest(
          Schema.Array(EnvironmentDeployment),
          `deployments?environment=${encodeURIComponent(name)}&order_by=created_at&sort=desc&per_page=100&page=${page}`,
        );
        if (!newest.ok) {
          return unread(newest.reason);
        }
        for (const one of newest.value) {
          if (live !== null && (commit === null || hasCommit)) {
            break;
          }
          if (live === null && one.status === "success") {
            live = one.sha;
          }
          if (hasCommit || commit === null) {
            continue;
          }
          if (jobs !== undefined && !jobs.includes(one.deployable?.name ?? "")) {
            continue;
          }
          if (one.sha === commit) {
            hasCommit = true;
          } else if (
            jobs !== undefined &&
            one.deployable?.pipeline?.ref === `refs/merge-requests/${ref.iid}/merge` &&
            one.deployable.pipeline.sha === one.sha
          ) {
            let matches = builtFrom.get(one.sha);
            if (matches === undefined) {
              const parents = yield* api.rest(Commit, `repository/commits/${one.sha}`);
              if (!parents.ok) {
                return unread(parents.reason);
              }
              matches = parents.value.parent_ids.includes(commit);
              builtFrom.set(one.sha, matches);
            }
            hasCommit = matches;
          }
        }
        if (newest.value.length < 100) {
          break;
        }
      }
      const url = addresses.get(name);
      environments.push(
        url === undefined ? { name, live, hasCommit } : { name, live, hasCommit, url },
      );
    }
    return { ok: true, environments };
  });
  return returned;
}

const BranchMr = Schema.Struct({
  iid: Schema.Union([Schema.String, Schema.Finite]),
  web_url: optionalText,
  merge_when_pipeline_succeeds: optionalFlag,
  state: Schema.String,
  created_at: Schema.String,
  merged_at: optionalText,
  closed_at: optionalText,
});

const mrsFrom: (
  project: string,
  branch: string,
  state: "opened" | "all",
  cwd: string,
) => Effect.Effect<Answered<Array<typeof BranchMr.Type>>, never, ForgeHttp> = (
  project,
  branch,
  state,
  cwd,
) => {
  const reached = projectRest({ project, iid: "" }, cwd);
  if (!reached.ok) {
    return Effect.succeed({ ok: false, reason: reached.reason });
  }
  const query = `source_branch=${encodeURIComponent(branch)}&state=${state}`;
  return Effect.map(
    pagesAs(BranchMr, reached.login, cwd, `${reached.project}/merge_requests?${query}`),
    (listed) =>
      listed.ok
        ? listed
        : ({
            ok: false,
            reason: `could not list ${project}'s merge requests from ${branch}: ${listed.reason}`,
          } as const),
  );
};

function forBranch(project: string, branch: string, cwd: string) {
  const returned: Effect.Effect<ForBranch, never, ForgeHttp> = Effect.map(
    mrsFrom(project, branch, "opened", cwd),
    (listed) => {
      if (!listed.ok) {
        return listed;
      }
      const mr =
        Option.getOrUndefined(
          Arr.findFirst(listed.value, (one) => one.merge_when_pipeline_succeeds === true),
        ) ?? listed.value[0];
      if (mr === undefined) {
        return { ok: true, open: null };
      }
      const iid = String(mr.iid);
      return {
        ok: true,
        open: {
          iid,
          url: mr.web_url ?? `https://${project}/-/merge_requests/${iid}`,
          autoMerge: mr.merge_when_pipeline_succeeds === true,
        },
      };
    },
  );
  return returned;
}

const DefaultBranch = Schema.Struct({ default_branch: Schema.String });
const ProtectedBranch = Schema.Struct({ name: Schema.String });
const PAGE = 100;

// WARNING: GitLab's * matches across / too, unlike a glob.
const wildcard = (pattern: string) =>
  new RegExp(
    `^${pipe(pattern, Str.replaceAll(/[.+?^${}()|[\]\\]/g, String.raw`\$&`), Str.replaceAll("*", ".*"))}$`,
  );

function protects(project: string, branch: string, cwd: string) {
  return Effect.gen(function* () {
    const host = hostOf(project);
    if (host === null) {
      return null;
    }
    const route = `projects/${encodeURIComponent(pipe(project, Str.slice(host.length + 1)))}`;
    const login = glabLoginTo(host);
    const repo = yield* requestAs(DefaultBranch, login, cwd, route);
    if (!repo.ok) {
      return null;
    }
    if (repo.value.default_branch === branch) {
      return true;
    }
    const rules = yield* pagesAs(ProtectedBranch, login, cwd, `${route}/protected_branches`);
    if (!rules.ok) {
      return null;
    }
    return Arr.some(rules.value, (rule) => wildcard(rule.name).test(branch));
  });
}

function fromBranch(project: string, branch: string, cwd: string) {
  const returned: Effect.Effect<FromBranchList, never, ForgeHttp> = Effect.map(
    mrsFrom(project, branch, "all", cwd),
    (listed) => {
      if (!listed.ok) {
        return listed;
      }
      return {
        ok: true,
        mrs: Arr.map(listed.value, (mr) => {
          const iid = String(mr.iid);
          return {
            iid,
            url: mr.web_url ?? `https://${project}/-/merge_requests/${iid}`,
            state:
              mr.state === "merged"
                ? "merged"
                : mr.state === "opened" || mr.state === "locked"
                  ? "open"
                  : "closed",
            created: mr.created_at,
            ended: mr.merged_at ?? mr.closed_at ?? null,
          };
        }),
      };
    },
  );
  return returned;
}

const MrHead = Schema.Struct({
  sha: optionalText,
  target_branch: optionalText,
  head_pipeline: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ id: Schema.Finite, sha: optionalText })),
  ),
});
const Commit = Schema.Struct({ parent_ids: Schema.Array(Schema.String) });
const Job = Schema.Struct({
  id: Schema.Finite,
  name: Schema.String,
  status: Schema.String,
  web_url: optionalText,
  finished_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const Jobs = Schema.Array(Job);
const AttemptJob = Schema.Struct({
  web_url: optionalText,
  pipeline: Schema.Struct({ id: Schema.Finite }),
});
const Pipelines = Schema.Array(Schema.Struct({ id: Schema.Finite, sha: Schema.String }));
const MrBase = Schema.Struct({
  target_branch: optionalText,
  diff_refs: Schema.optionalKey(Schema.NullOr(Schema.Struct({ base_sha: optionalText }))),
});

const JOB_STATES = new Map<string, JobState>([
  ["success", "passed"],
  ["failed", "failed"],
  ["canceled", "cancelled"],
  ["canceling", "cancelled"],
  ["skipped", "skipped"],
  ["manual", "skipped"],
  ["running", "running"],
]);

// WARNING: a merged-results pipeline counts for the head only where its merge commit's parent is the head.
function job(ref: MrRef, name: string, cwd: string) {
  const returned: Effect.Effect<JobRead, never, ForgeHttp> = Effect.gen(function* () {
    const where = whereOf(ref);
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return reached;
    }
    const { rest } = reached;
    const mr = yield* rest(MrHead, `merge_requests/${ref.iid}`);
    if (!mr.ok) {
      return { ok: false, reason: `could not read ${where}: ${mr.reason}` };
    }
    const head = mr.value.sha ?? "";
    const target = mr.value.target_branch ?? null;
    const pipeline = mr.value.head_pipeline ?? null;
    const waiting = {
      ok: true,
      head,
      state: "pending",
      url: null,
      id: null,
      merge: null,
      retryOf: [],
      target,
    } as const;
    if (pipeline === null) {
      return waiting;
    }
    let merge: string | null = null;
    if (pipeline.sha && pipeline.sha !== head) {
      const commit = yield* rest(Commit, `repository/commits/${pipeline.sha}`);
      if (!commit.ok) {
        return {
          ok: false,
          reason: `GitLab would not say which head ${where}'s pipeline ${pipeline.id} at ${pipeline.sha} was built from: ${commit.reason}`,
        };
      }
      if (!commit.value.parent_ids.includes(head)) {
        return waiting;
      }
      merge = pipeline.sha;
    }
    const found = yield* jobIn(reached, cwd, pipeline.id, name);
    if (!found.ok) {
      return {
        ok: false,
        reason: `could not list the jobs of ${where}'s pipeline ${pipeline.id}: ${found.reason}`,
      };
    }
    return { ok: true, head, ...found.value, merge, target };
  });
  return returned;
}

// WARNING: glab answers an env token for any host, so only a stored login is the host's own.
export function glabLoginTo(host: string, stored = false) {
  const glab = <R>(args: ReadonlyArray<string>, run: Runner<R>, cwd: string) =>
    stored
      ? run(
          "env",
          ["-u", "GITLAB_TOKEN", "-u", "GITLAB_ACCESS_TOKEN", "-u", "OAUTH_TOKEN", "glab", ...args],
          cwd,
        )
      : run("glab", [...args], cwd);
  const value = <R>(key: string, run: Runner<R>, cwd: string) =>
    Effect.map(glab(["config", "get", key, "--host", host], run, cwd), (ran) =>
      ran.code === 0 ? Str.trim(ran.stdout) : "",
    );
  const returned: ForgeLogin = {
    forge: "gitlab",
    host,
    key: stored ? `${host} stored` : host,
    display: "GitLab",
    cli: "glab",
    notReady: `glab is not logged in to ${host}`,
    relogin: `${GLAB_RELOGIN} --hostname ${host}`,
    expiry: (run, cwd) =>
      Effect.map(value("oauth2_expiry_date", run, cwd), (said) =>
        said === "" ? null : glabExpiry(said),
      ),
    token: (run, cwd) =>
      Effect.map(value("token", run, cwd), (said) => (said === "" ? null : said)),
    // WARNING: glab refreshes an expired OAuth token only when it builds an API client.
    refresh: (run, cwd) =>
      Effect.map(run("glab", ["auth", "status", "--hostname", host], cwd), (ran) => ran.code === 0),
  };
  return returned;
}

export const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

// WARNING: glab writes expiry in Go's RFC 822 layout, in the Machine's own zone.
export function glabExpiry(said: string) {
  const m = /^(\d{2}) (\w{3}) (\d{2}) (\d{2}):(\d{2}) (\S+)$/.exec(Str.trim(said));
  if (m === null) {
    return null;
  }
  const [, day, month, year, hour, minute, zone = ""] = m;
  const offset = /^([+-])(\d{2})(\d{2})$/.exec(zone);
  const timeZone =
    zone === "UTC" || zone === "GMT"
      ? 0
      : offset === null
        ? DateTime.zoneMakeLocal()
        : (offset[1] === "-" ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3])) * 60_000;
  const at = DateTime.makeZoned(
    {
      year: 2000 + Number(year),
      month: MONTHS.indexOf(month!) + 1,
      day: Number(day),
      hour: Number(hour),
      minute: Number(minute),
    },
    { timeZone, adjustForTimeZone: true },
  );
  return MONTHS.includes(month!) ? Option.getOrNull(Option.map(at, DateTime.toEpochMillis)) : null;
}

type Rest = <S extends Schema.Decoder<unknown>>(
  schema: S,
  route: string,
) => Effect.Effect<Answered<S["Type"]>, never, ForgeHttp>;

const projectRest = (ref: MrRef, cwd: string) => {
  const host = hostOf(ref.project);
  if (host === null || ref.project === null) {
    return { ok: false, reason: `${whereOf(ref)} names no GitLab project` } as const;
  }
  const login = glabLoginTo(host);
  const project = `projects/${encodeURIComponent(pipe(ref.project, Str.slice(host.length + 1)))}`;
  const rest: Rest = (schema, route) => requestAs(schema, login, cwd, `${project}/${route}`);
  return { ok: true, login, project, rest } as const;
};

type Reached = Extract<ReturnType<typeof projectRest>, { ok: true }>;

const pipelineJobs = (reached: Reached, cwd: string, id: number) =>
  pagesAs(Job, reached.login, cwd, `${reached.project}/pipelines/${id}/jobs?include_retried=true`);

const jobIn = (reached: Reached, cwd: string, id: number, name: string) =>
  Effect.map(pipelineJobs(reached, cwd, id), (listed) => {
    if (!listed.ok) {
      return listed;
    }
    const [found, ...before] = Arr.filter(listed.value, (one) => one.name === name);
    const failed = Arr.filter(before, (one) => one.status === "failed");
    return {
      ok: true,
      value: {
        state: found === undefined ? "missing" : (JOB_STATES.get(found.status) ?? "pending"),
        url: found?.web_url ?? null,
        id: found === undefined ? null : String(found.id),
        retryOf: Arr.map(failed, (one) => String(one.id)),
      },
    } as const;
  });

const plainTrace = (trace: string) =>
  pipe(
    stripVTControlCharacters(
      pipe(trace, Str.replaceAll(/section_(?:start|end):\d+:[^\r\n]*\r/g, "")),
    ),
    Str.replaceAll("\r", ""),
  );

function failedAttempt(ref: MrRef, id: string, cwd: string) {
  return Effect.gen(function* () {
    const unread: FailedAttempt = { url: null, tests: [], jobs: null };
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return unread;
    }
    const attempt = yield* reached.rest(AttemptJob, `jobs/${id}`);
    if (!attempt.ok) {
      return unread;
    }
    const url = attempt.value.web_url ?? null;
    const jobs = yield* pipelineJobs(reached, cwd, attempt.value.pipeline.id);
    if (!jobs.ok) {
      return { url, tests: [], jobs: null };
    }
    const self = Option.getOrUndefined(Arr.findFirst(jobs.value, (one) => String(one.id) === id));
    const ended = (one: typeof Job.Type) => epochMs(one.finished_at ?? "");
    const selfAttempts = pipe(
      jobs.value,
      Arr.filter(
        (one) => one.name === self?.name && one.status === "failed" && !Number.isNaN(ended(one)),
      ),
      Arr.sortWith(ended, Order.Number),
    );
    const attemptOf = (one: typeof Job.Type) =>
      pipe(
        Arr.findFirst(selfAttempts, (attempt) => ended(attempt) >= ended(one)),
        Option.orElse(() => Arr.last(selfAttempts)),
        Option.getOrUndefined,
      );
    const failed = Arr.filter(jobs.value, (one) => {
      if (one.status !== "failed") {
        return false;
      }
      if (self === undefined) {
        return true;
      }
      if (one.name === self.name) {
        return one === self;
      }
      if (Number.isNaN(ended(one)) || Number.isNaN(ended(self))) {
        return true;
      }
      return attemptOf(one) === self;
    });
    const traces = yield* Effect.forEach(failed, (one) =>
      requestText(reached.login, cwd, `${reached.project}/jobs/${one.id}/trace`),
    );
    const named = Arr.map(traces, (trace) =>
      trace.ok ? failedTestsIn(plainTrace(trace.value)) : null,
    );
    const tests = Arr.flatMap(named, (one) => one ?? []);
    const newest = pipe(
      jobs.value,
      Arr.sortWith((one) => -one.id, Order.Number),
      Arr.dedupeWith((a, b) => a.name === b.name),
    );
    return {
      url,
      tests: Arr.dedupeWith(tests, (a, b) => a.name === b.name && a.file === b.file),
      jobs: Arr.flatMap(newest, (one) => {
        const at = failed.indexOf(one);
        return at === -1 ? [] : [{ name: one.name, tests: named[at]! }];
      }),
    };
  });
}

function baseJob(ref: MrRef, name: string, cwd: string) {
  const returned: Effect.Effect<BaseJobRead, never, ForgeHttp> = Effect.gen(function* () {
    const where = whereOf(ref);
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return reached;
    }
    const { rest } = reached;
    const mr = yield* rest(MrBase, `merge_requests/${ref.iid}`);
    if (!mr.ok) {
      return { ok: false, reason: `could not read ${where}: ${mr.reason}` };
    }
    const base = mr.value.diff_refs?.base_sha;
    const target = mr.value.target_branch;
    if (!base || !target) {
      return {
        ok: false,
        reason: `GitLab would not say where ${where} leaves its target branch`,
      };
    }
    const latest = (query: string) =>
      Effect.map(rest(Pipelines, `pipelines?${query}&per_page=1`), (listed) =>
        listed.ok ? ({ ok: true, value: listed.value[0] } as const) : listed,
      );
    const at = yield* latest(`sha=${base}`);
    if (!at.ok) {
      return {
        ok: false,
        reason: `could not list the pipelines of ${where}'s target: ${at.reason}`,
      };
    }
    const tip = at.value === undefined ? yield* latest(`ref=${encodeURIComponent(target)}`) : at;
    if (!tip.ok) {
      return {
        ok: false,
        reason: `could not list the pipelines of ${where}'s target: ${tip.reason}`,
      };
    }
    const pipeline = tip.value;
    if (pipeline === undefined) {
      return {
        ok: false,
        reason: `no pipeline at ${pipe(base, Str.slice(0, 12))} or on ${target}`,
      };
    }
    const found = yield* jobIn(reached, cwd, pipeline.id, name);
    if (!found.ok) {
      return {
        ok: false,
        reason: `could not list the jobs of pipeline ${pipeline.id}: ${found.reason}`,
      };
    }
    return {
      ok: true,
      at: pipeline.sha,
      state: found.value.state,
      url: found.value.url,
      id: found.value.id,
    };
  });
  return returned;
}

function targetJob(ref: MrRef, name: string, cwd: string) {
  const returned: Effect.Effect<TargetJobRead, never, ForgeHttp> = Effect.gen(function* () {
    const where = whereOf(ref);
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return reached;
    }
    const mr = yield* reached.rest(MrBase, `merge_requests/${ref.iid}`);
    if (!mr.ok) {
      return { ok: false, reason: `could not read ${where}: ${mr.reason}` };
    }
    const branch = mr.value.target_branch;
    if (!branch) {
      return { ok: false, reason: `GitLab would not say what ${where} targets` };
    }
    const listed = yield* reached.rest(
      Pipelines,
      `pipelines?ref=${encodeURIComponent(branch)}&per_page=1`,
    );
    if (!listed.ok) {
      return { ok: false, reason: `could not list the pipelines on ${branch}: ${listed.reason}` };
    }
    const pipeline = listed.value[0];
    if (pipeline === undefined) {
      return { ok: true, branch, at: null, state: "missing", url: null, id: null };
    }
    const found = yield* jobIn(reached, cwd, pipeline.id, name);
    if (!found.ok) {
      return {
        ok: false,
        reason: `could not list the jobs of pipeline ${pipeline.id}: ${found.reason}`,
      };
    }
    const { state, url, id } = found.value;
    return { ok: true, branch, at: pipeline.sha, state, url, id };
  });
  return returned;
}

const Username = Schema.Struct({ username: Schema.String });
const ReviewMr = Schema.Struct({
  state: Schema.String,
  sha: optionalText,
  merge_commit_sha: optionalText,
  squash_commit_sha: optionalText,
  merged_at: optionalText,
  merge_user: Schema.optionalKey(Schema.NullOr(Username)),
  merged_by: Schema.optionalKey(Schema.NullOr(Username)),
  head_pipeline: optionalStatus,
  pipeline: optionalStatus,
  detailed_merge_status: optionalText,
  merge_status: optionalText,
  web_url: optionalText,
  target_branch: optionalText,
});
const ApprovalState = Schema.Struct({
  rules: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      rule_type: optionalText,
      approvals_required: Schema.Finite,
      approved_by: Schema.optionalKey(Schema.NullOr(Schema.Array(Username))),
      eligible_approvers: Schema.optionalKey(Schema.NullOr(Schema.Array(Username))),
      groups: Schema.optionalKey(
        Schema.NullOr(Schema.Array(Schema.Struct({ full_path: Schema.String }))),
      ),
    }),
  ),
});
const ReviewApprovals = Schema.Struct({
  approvals_required: optionalCount,
  approved_by: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({ user: Username })))),
  user_can_approve: optionalFlag,
});
const Discussions = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    individual_note: Schema.Boolean,
    notes: Schema.Array(
      Schema.Struct({
        id: Schema.Finite,
        body: Schema.String,
        author: Schema.Struct({ username: Schema.String, bot: optionalFlag }),
        created_at: Schema.String,
        system: Schema.Boolean,
        resolvable: optionalFlag,
        resolved: optionalFlag,
        position: Schema.optionalKey(
          Schema.NullOr(
            Schema.Struct({
              new_path: optionalText,
              old_path: optionalText,
              new_line: optionalCount,
              old_line: optionalCount,
            }),
          ),
        ),
      }),
    ),
  }),
);

const TOKEN_BOT = /^(project|group)_\d+_bot(_\w+)?$/;

function approvalOf(
  rules: ReadonlyArray<{
    readonly name: string;
    readonly required: number;
    readonly by: ReadonlyArray<string>;
  }>,
  login: string,
  changesRequested: boolean,
) {
  const requiring = Arr.filter(rules, (rule) => rule.required > 0);
  if (requiring.length === 0) {
    return changesRequested ? "changes were requested" : "";
  }
  return Arr.join(
    Arr.flatMap(requiring, (rule) => {
      const others = Arr.filter(rule.by, (who) => who !== login).length;
      return others >= rule.required
        ? []
        : [
            `${rule.name} needs ${rule.required} approval(s) and has ${others} besides ${login}'s own`,
          ];
    }),
    "; ",
  );
}

function readReview(ref: MrRef, cwd: string) {
  const returned: Effect.Effect<ReviewRead, never, ForgeHttp> = Effect.gen(function* () {
    const where = whereOf(ref);
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return reached;
    }
    const { rest } = reached;
    const login = yield* viewerLogin(reached.login, cwd);
    if (login === null) {
      return { ok: false, reason: "glab will not say who it is logged in as" };
    }
    const route = `merge_requests/${ref.iid}`;
    const mr = yield* rest(ReviewMr, route);
    if (!mr.ok) {
      return mr;
    }
    const approved = yield* rest(ReviewApprovals, `${route}/approvals`);
    if (!approved.ok) {
      return approved;
    }
    const listed = Arr.map(approved.value.approved_by ?? [], (one) => one.user.username);
    // WARNING: approval state is a Premium or Ultimate feature; elsewhere approvals read as one rule.
    const state = yield* rest(ApprovalState, `${route}/approval_state`);
    const rules: ReadonlyArray<{
      readonly name: string;
      readonly shown: string;
      readonly kind: ApprovalRule["kind"];
      readonly required: number;
      readonly by: ReadonlyArray<string>;
      readonly who: ApprovalRule["who"];
    }> = !state.ok
      ? [
          {
            name: "the merge request",
            shown: "the merge request",
            kind: "rule",
            required: approved.value.approvals_required ?? 0,
            by: listed,
            who: null,
          },
        ]
      : Arr.map(state.value.rules, (rule) => {
          const who: ReadonlyArray<Approver> = [
            ...Arr.map(rule.eligible_approvers ?? [], (one) => ({
              kind: "user" as const,
              name: one.username,
            })),
            ...Arr.map(rule.groups ?? [], (one) => ({
              kind: "group" as const,
              name: one.full_path,
            })),
          ];
          const owners = rule.rule_type === "code_owner";
          return {
            name: `rule "${rule.name}"`,
            shown: owners
              ? `the code owners of ${pipe(rule.name, Str.replaceAll(/^\/+|\/+$/g, ""))}`
              : rule.name,
            kind: owners ? "code_owner" : "rule",
            required: rule.approvals_required,
            by: Arr.map(rule.approved_by ?? [], (one) => one.username),
            who: who.length === 0 ? null : who,
          };
        });
    const wanting = Arr.flatMap(rules, (rule) => {
      const given = Arr.filter(rule.by, (who) => who !== login).length;
      return rule.required > given
        ? [{ name: rule.shown, kind: rule.kind, required: rule.required, given, who: rule.who }]
        : [];
    });
    // WARNING: names bound to a release come from the same snapshot as its required approvals.
    const approvers =
      state.ok && rules.length > 0 ? Arr.dedupe(Arr.flatMap(rules, (rule) => rule.by)) : listed;
    const comments: Array<ForgeComment> = [];
    const resolved = new Set<string>();
    const web = mr.value.web_url ?? mrWords(ref).url ?? "";
    for (let page = 1; ; page++) {
      const discussions = yield* rest(
        Discussions,
        `${route}/discussions?per_page=${PAGE}&page=${page}`,
      );
      if (!discussions.ok) {
        return {
          ok: false,
          reason: `could not read ${where}'s discussions: ${discussions.reason}`,
        };
      }
      for (const discussion of discussions.value) {
        const thread = discussion.individual_note ? null : discussion.id;
        const resolvable = Arr.filter(discussion.notes, (note) => note.resolvable === true);
        if (
          thread !== null &&
          resolvable.length > 0 &&
          Arr.every(resolvable, (note) => Boolean(note.resolved))
        ) {
          resolved.add(thread);
        }
        for (const note of discussion.notes) {
          comments.push({
            id: String(note.id),
            url: `${web}#note_${note.id}`,
            thread,
            author: note.author.username,
            kind: note.system
              ? "system"
              : note.author.bot === true || TOKEN_BOT.test(note.author.username)
                ? "bot"
                : "person",
            at: note.created_at,
            body: note.body,
            file: note.position?.new_path ?? note.position?.old_path ?? null,
            line: note.position?.new_line ?? note.position?.old_line ?? null,
          });
        }
      }
      if (discussions.value.length < PAGE) {
        break;
      }
    }
    const said = mr.value;
    const changesRequested = said.detailed_merge_status === "requested_changes";
    const unapproved = approvalOf(rules, login, changesRequested);
    const head = said.sha ?? "";
    return {
      ok: true,
      login,
      state:
        said.state === "merged"
          ? "merged"
          : said.state === "opened" || said.state === "locked"
            ? "open"
            : "closed",
      ...(said.state === "locked" && { locked: true }),
      head,
      target: said.target_branch ?? "",
      merged:
        said.state === "merged"
          ? {
              sha: said.merge_commit_sha ?? said.squash_commit_sha ?? head,
              by: said.merge_user?.username ?? said.merged_by?.username ?? "",
              at: said.merged_at ?? "",
            }
          : null,
      approved: unapproved === "",
      unapproved,
      approvers: Arr.filter(approvers, (who) => who !== login),
      changesRequested,
      mergeable: mergeabilityOf(said.detailed_merge_status, said.merge_status) ?? null,
      pipeline: yield* headChecks(reached.rest, said.head_pipeline ?? said.pipeline ?? null, head),
      comments: judgeComments(comments, login, resolved),
      ...(wanting.length > 0 && {
        approval: {
          branch: said.target_branch ?? "",
          rules: wanting,
          mine: approved.value.user_can_approve ?? null,
        },
      }),
    };
  });
  return returned;
}

function reply(ref: MrRef, to: Pick<ForgeComment, "thread">, body: string, cwd: string) {
  return Effect.gen(function* () {
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return reached;
    }
    const route =
      to.thread === null
        ? `merge_requests/${ref.iid}/notes`
        : `merge_requests/${ref.iid}/discussions/${encodeURIComponent(to.thread)}/notes`;
    const posted = yield* request(reached.login, cwd, "POST", `${reached.project}/${route}`, {
      body,
    });
    return posted.ok
      ? { ok: true, reason: "" }
      : {
          ok: false,
          reason: `could not reply on ${whereOf(ref)}: ${posted.reason}; inspect the thread before retrying, since the reply may have landed`,
        };
  });
}

// WARNING: a merge at the same head may or may not clear this failure.
const unmerged: (
  failed: Extract<Answered<unknown>, { ok: false }>,
  reason: string,
) => MergeAnswer = (failed, reason) => ({
  _tag:
    failed.transient === true ||
    (failed.status === 422 && Str.includes("Branch cannot be merged")(failed.reason))
      ? "Transient"
      : "Refused",
  reason,
});

// WARNING: never `glab mr merge`, whose --auto-merge defaults on.
function merge<R>(ref: MrRef, head: string, cwd: string, _run: Runner<R>, expectedTarget?: string) {
  const returned: Effect.Effect<MergeAnswer, never, ForgeHttp> = Effect.gen(function* () {
    const where = whereOf(ref);
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return { _tag: "Refused", reason: reached.reason };
    }
    const route = `merge_requests/${ref.iid}`;
    const merging = yield* request(reached.login, cwd, "PUT", `${reached.project}/${route}/merge`, {
      sha: head,
    });
    const after = yield* reached.rest(ReviewMr, route);
    const mr = after.ok
      ? after.value
      : merging.ok
        ? Option.getOrNull(Schema.decodeUnknownOption(ReviewMr)(merging.value))
        : null;
    if (mr?.state === "merged") {
      return mergeReadback(
        expectedTarget,
        {
          target: mr.target_branch ?? "",
          sha: mr.merge_commit_sha ?? mr.squash_commit_sha ?? mr.sha ?? "",
          head: mr.sha ?? "",
          by: mr.merge_user?.username ?? mr.merged_by?.username ?? "",
          at: mr.merged_at ?? "",
        },
        merging.ok && mr.sha === head,
      );
    }
    if (merging.ok) {
      return {
        _tag: "Transient",
        reason: `GitLab has not confirmed the merge of ${where}`,
        inFlight: true,
      };
    }
    if (mr?.state === "locked") {
      return {
        _tag: "Transient",
        reason: `GitLab is still merging ${where}`,
        inFlight: true,
      };
    }
    const refusal = unmerged(merging, `GitLab refused to merge ${where}: ${merging.reason}`);
    if (mr === null) {
      return refusal;
    }
    if ((mr.sha ?? "") !== head) {
      return { _tag: "HeadMoved", head: mr.sha ?? "" };
    }
    return refusal;
  });
  return returned;
}

function retryJob(ref: MrRef, id: string, cwd: string) {
  return Effect.gen(function* () {
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return reached;
    }
    const ran = yield* request(reached.login, cwd, "POST", `${reached.project}/jobs/${id}/retry`);
    return ran.ok
      ? { ok: true, reason: "" }
      : { ok: false, reason: `could not retry job ${id} of ${whereOf(ref)}: ${ran.reason}` };
  });
}

const ShaPipelines = Schema.Array(Schema.Struct({ status: Schema.String, web_url: optionalText }));
const SourceBranch = Schema.Struct({ source_branch: optionalText });
const StartedPipeline = Schema.Struct({
  web_url: optionalText,
  sha: optionalText,
  ref: optionalText,
});

function startPipeline(ref: MrRef, head: string, cwd: string) {
  const returned: Effect.Effect<PipelineStart, never, ForgeHttp> = Effect.gen(function* () {
    const where = whereOf(ref);
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return { _tag: "Failed", reason: reached.reason };
    }
    const { rest, login, project } = reached;
    const on = yield* rest(ShaPipelines, `pipelines?sha=${head}`);
    if (!on.ok) {
      return { _tag: "Failed", reason: `could not list the pipelines on ${head}: ${on.reason}` };
    }
    const running = Arr.findFirst(on.value, (one) => one.status !== "skipped");
    if (Option.isSome(running)) {
      return { _tag: "Has", url: running.value.web_url ?? "" };
    }
    const started = (answer: Answered<unknown>) =>
      Effect.gen(function* () {
        if (!answer.ok) {
          return {
            _tag: "Failed",
            reason: `could not start a pipeline for ${where}: ${answer.reason}`,
          } as const;
        }
        const pipeline = Option.getOrUndefined(
          Schema.decodeUnknownOption(StartedPipeline)(answer.value),
        );
        const url = pipeline?.web_url ?? "";
        const sha = pipeline?.sha ?? "";
        if (sha === head) {
          return { _tag: "Started", url } as const;
        }
        const merged =
          pipeline?.ref === `refs/merge-requests/${ref.iid}/merge`
            ? yield* rest(Commit, `repository/commits/${sha}`)
            : null;
        if (merged?.ok === true && merged.value.parent_ids[1] === head) {
          return { _tag: "Started", url } as const;
        }
        return {
          _tag: "Failed",
          reason: `GitLab started ${url || "a pipeline"} for ${where} on ${sha === "" ? "a revision it did not name" : pipe(sha, Str.slice(0, 12))}, not on ${pipe(head, Str.slice(0, 12))}`,
        } as const;
      });
    const asMr = yield* request(
      login,
      cwd,
      "POST",
      `${project}/merge_requests/${ref.iid}/pipelines`,
    );
    if (asMr.ok || asMr.status !== 400) {
      return yield* started(asMr);
    }
    const mr = yield* rest(SourceBranch, `merge_requests/${ref.iid}`);
    if (!mr.ok || !mr.value.source_branch) {
      return {
        _tag: "Failed",
        reason: `could not read ${where}'s source branch: ${mr.ok ? "GitLab named none" : mr.reason}`,
      };
    }
    const asBranch = yield* request(
      login,
      cwd,
      "POST",
      `${project}/pipeline?ref=${encodeURIComponent(mr.value.source_branch)}`,
    );
    if (!asBranch.ok && asBranch.status === 400) {
      return { _tag: "NoneByRules", message: asBranch.reason };
    }
    return yield* started(asBranch);
  });
  return returned;
}

const jobLog = (ref: MrRef, id: string) =>
  Result.getOrThrow(CommandLine.join(["glab", "ci", "trace", id, ...repoArgs(ref.project)]));

function template(cwd: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return (yield* fs.exists(path.join(cwd, MR_TEMPLATE))) ? MR_TEMPLATE : null;
  });
}

const PipelineState = Schema.Struct({ status: Schema.String });

function pipelineStatus(url: string, cwd: string) {
  return Effect.gen(function* () {
    const m = /^https?:\/\/([^/\s]+)\/(.+?)\/-\/pipelines\/(\d+)(?:[/?#]\S*)?$/.exec(Str.trim(url));
    if (!m) {
      return null;
    }
    const [, host, project, id] = m;
    // WARNING: the address is agent text; only a host the human logged glab in to is asked.
    const said = yield* requestAs(
      PipelineState,
      glabLoginTo(host!, true),
      cwd,
      `projects/${encodeURIComponent(project!)}/pipelines/${id}`,
    );
    return said.ok ? said.value.status : null;
  });
}

const PipelineIdentity = Schema.Struct({
  status: Schema.String,
  ref: Schema.String,
  sha: Schema.String,
});

function tagPipeline(ref: MrRef, tag: string, cwd: string) {
  const returned: Effect.Effect<TagPipelineRead, never, ForgeHttp> = Effect.gen(function* () {
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return reached;
    }
    const pipelines = yield* reached.rest(
      Pipelines,
      `pipelines?ref=${encodeURIComponent(tag)}&order_by=id&sort=desc&per_page=1`,
    );
    if (!pipelines.ok) {
      return pipelines;
    }
    const newest = pipelines.value[0];
    return {
      ok: true,
      url: newest === undefined ? null : `https://${ref.project}/-/pipelines/${newest.id}`,
    };
  });
  return returned;
}

function pipeline(url: string, cwd: string) {
  const returned: Effect.Effect<PipelineRead, never, ForgeHttp> = Effect.gen(function* () {
    const m = /^https?:\/\/([^/\s]+)\/(.+?)\/-\/pipelines\/(\d+)(?:[/?#]\S*)?$/.exec(Str.trim(url));
    if (!m) {
      return { ok: false, reason: `${url} is not a GitLab pipeline` };
    }
    const [, host, project, id] = m;
    const login = glabLoginTo(host!, true);
    const route = `projects/${encodeURIComponent(project!)}/pipelines/${id}`;
    const status = yield* requestAs(PipelineIdentity, login, cwd, route);
    if (!status.ok) {
      return status;
    }
    const jobs: Array<(typeof Jobs.Type)[number]> = [];
    for (let page = 1; ; page++) {
      const some = yield* requestAs(Jobs, login, cwd, `${route}/jobs?per_page=100&page=${page}`);
      if (!some.ok) {
        return some;
      }
      jobs.push(...some.value);
      if (some.value.length < 100) {
        break;
      }
    }
    return {
      ok: true,
      succeeded: status.value.status === "success",
      project: `${host}/${project}`,
      ref: status.value.ref,
      sha: status.value.sha,
      jobs: Arr.map(jobs, (one) => ({
        name: one.name,
        state: one.status === "manual" ? "manual" : (JOB_STATES.get(one.status) ?? "pending"),
        url: one.web_url ?? null,
      })),
    };
  });
  return returned;
}

function clone<R>(project: string, into: string, cwd: string, run: Runner<R>) {
  return Effect.gen(function* () {
    const host = hostOf(project) ?? Str.split(project, "/")[0];
    const token = Str.trim(
      (yield* run("glab", ["config", "get", "token", "--host", host], cwd)).stdout,
    );
    if (token === "") {
      return { ok: false, reason: `could not authenticate to ${host}` };
    }
    const credentials = Buffer.from(`oauth2:${token}`).toString("base64");
    const cloned = yield* run("git", ["clone", "--quiet", `https://${project}.git`, into], cwd, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: Redacted.make(`Authorization: Basic ${credentials}`),
    });
    return cloned.code === 0
      ? { ok: true, reason: "" }
      : { ok: false, reason: whatItSaid(cloned) || "git clone failed" };
  });
}

const Version = Schema.Struct({
  id: Schema.Finite,
  head_commit_sha: Schema.String,
  base_commit_sha: Schema.String,
  start_commit_sha: Schema.String,
});

const VersionDiffs = Schema.Struct({
  ...Version.fields,
  state: optionalText,
  real_size: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  diffs: Schema.Array(
    Schema.Struct({
      old_path: Schema.String,
      new_path: Schema.String,
      a_mode: optionalText,
      b_mode: optionalText,
      new_file: optionalFlag,
      renamed_file: optionalFlag,
      deleted_file: optionalFlag,
      diff: optionalText,
      too_large: optionalFlag,
      collapsed: optionalFlag,
    }),
  ),
});

function versionOmitted(version: typeof VersionDiffs.Type) {
  if (version.state === "overflow") {
    return `GitLab stopped collecting this version's files at its limit, of ${version.real_size ?? "more"} changes`;
  }
  return version.state === "without_files" ? "GitLab kept no files for this version" : null;
}

function changeDiff(ref: MrRef, head: string | null, cwd: string) {
  const returned: Effect.Effect<ChangeDiffRead, never, ForgeHttp> = Effect.gen(function* () {
    const where = whereOf(ref);
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return unavailable(reached.reason);
    }
    if (head !== null && !REVISION.test(head)) {
      return unavailable(`${head} is not a commit of ${where}`);
    }
    yield* recheckLogin(reached.login, cwd);
    const route = `merge_requests/${ref.iid}/versions`;
    const versions = yield* pagesAs(Version, reached.login, cwd, `${reached.project}/${route}`);
    if (!versions.ok) {
      return unavailable(
        `could not list ${where}'s versions: ${versions.reason}`,
        versions.transient,
      );
    }
    const chosen = Arr.findFirst(versions.value, (one) =>
      head === null ? true : pipe(one.head_commit_sha, Str.startsWith(head)),
    );
    if (Option.isNone(chosen)) {
      return unavailable(`GitLab keeps no version of ${where} at ${head ?? "its head"}`);
    }
    const read = yield* reached.rest(VersionDiffs, `${route}/${chosen.value.id}`);
    if (!read.ok) {
      return unavailable(
        `could not read ${where} at ${shortSha(chosen.value.head_commit_sha)}: ${read.reason}`,
        read.transient,
      );
    }
    const version = read.value;
    const files = Arr.map(version.diffs, (one) => {
      const text = one.diff ?? "";
      const omitted =
        one.too_large === true
          ? "GitLab does not show this file's diff: it is too large"
          : one.collapsed === true
            ? "GitLab collapsed this file's diff; it shows it on request"
            : null;
      return changeFileOf({
        path: one.new_path,
        oldPath: one.old_path,
        status:
          one.new_file === true
            ? "added"
            : one.deleted_file === true
              ? "deleted"
              : one.renamed_file === true
                ? "renamed"
                : "modified",
        binary: pipe(text, Str.startsWith("Binary files ")),
        hunks: text,
        omitted,
        modes: { old: one.a_mode ?? null, new: one.b_mode ?? null },
      });
    });
    const diff: ChangeDiff = {
      _tag: "ChangeDiff",
      base: version.base_commit_sha,
      start: version.start_commit_sha,
      head: version.head_commit_sha,
      files,
      omitted: versionOmitted(version),
    };
    return diff;
  });
  return returned;
}

const optionalLine = Schema.optionalKey(Schema.NullOr(Schema.Finite));
const RangeEnd = Schema.Struct({ old_line: optionalLine, new_line: optionalLine });
const ThreadDiscussion = Schema.Struct({
  id: Schema.String,
  notes: Schema.Array(
    Schema.Struct({
      id: Schema.Finite,
      body: Schema.String,
      author: Schema.NullOr(Schema.Struct({ username: Schema.String })),
      created_at: Schema.String,
      system: optionalFlag,
      resolvable: optionalFlag,
      resolved: optionalFlag,
      position: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            head_sha: optionalText,
            old_path: optionalText,
            new_path: optionalText,
            old_line: optionalLine,
            new_line: optionalLine,
            line_range: Schema.optionalKey(
              Schema.NullOr(Schema.Struct({ start: RangeEnd, end: RangeEnd })),
            ),
          }),
        ),
      ),
    }),
  ),
});
const Access = Schema.NullOr(Schema.Struct({ access_level: Schema.Finite }));
const ProjectAccess = Schema.Struct({
  visibility: optionalText,
  permissions: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ project_access: Access, group_access: Access })),
  ),
});
const Created = Schema.Struct({ id: Schema.String });
const REPORTER = 20;
const DEVELOPER = 30;

const threadOf = (discussion: typeof ThreadDiscussion.Type, level: number, comment: boolean) => {
  const notes = Arr.filter(discussion.notes, (one) => one.system !== true);
  const first = notes[0];
  const position = first?.position ?? null;
  const side = position === null ? null : position.new_line == null ? "old" : "new";
  const lineOf = (end: typeof RangeEnd.Type | undefined) =>
    (side === "old" ? end?.old_line : end?.new_line) ?? null;
  const end = position === null ? null : lineOf(position);
  const resolvable = Arr.some(notes, (one) => one.resolvable === true);
  const thread: ChangeThread = {
    id: discussion.id,
    revision: position?.head_sha ?? null,
    path: position?.new_path ?? null,
    oldPath: position?.old_path ?? null,
    side,
    line: lineOf(position?.line_range?.start) ?? end,
    end,
    resolvable,
    resolved:
      resolvable && Arr.every(notes, (one) => one.resolvable !== true || one.resolved === true),
    canReply: comment,
    canResolve: resolvable && level >= DEVELOPER,
    notes: Arr.map(notes, (one) =>
      threadNote(String(one.id), one.author?.username ?? "ghost", one.created_at, one.body),
    ),
  };
  return thread;
};

function changeThreads(ref: MrRef, cwd: string) {
  const returned: Effect.Effect<ChangeThreadsRead, never, ForgeHttp> = Effect.gen(function* () {
    const where = whereOf(ref);
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return unavailable(reached.reason);
    }
    yield* recheckLogin(reached.login, cwd);
    const project = yield* requestAs(ProjectAccess, reached.login, cwd, reached.project);
    if (!project.ok) {
      return unavailable(
        `could not read who may comment on ${where}: ${project.reason}`,
        project.transient,
      );
    }
    const discussions = yield* pagesAs(
      ThreadDiscussion,
      reached.login,
      cwd,
      `${reached.project}/merge_requests/${ref.iid}/discussions`,
    );
    if (!discussions.ok) {
      return unavailable(
        `could not read ${where}'s threads: ${discussions.reason}`,
        discussions.transient,
      );
    }
    const access = project.value.permissions;
    const level = Math.max(
      access?.project_access?.access_level ?? 0,
      access?.group_access?.access_level ?? 0,
    );
    // WARNING: GitLab says no more than the access level; anyone signed in may comment on a public project.
    const comment = level >= REPORTER || project.value.visibility === "public";
    return {
      _tag: "ChangeThreads",
      canStart: comment,
      threads: Arr.map(
        Arr.filter(discussions.value, (one) => Arr.some(one.notes, (note) => note.system !== true)),
        (one) => threadOf(one, level, comment),
      ),
    } as const;
  });
  return returned;
}

// WARNING: GitLab's own line code: both counters of a line, on the file's new path.
const linePoint = (path: string, line: DiffLine) => ({
  line_code: `${new Bun.CryptoHasher("sha1").update(path).digest("hex")}_${line.old}_${line.new}`,
  type: line.side === "both" ? null : line.side,
  old_line: line.side === "new" ? null : line.old,
  new_line: line.side === "old" ? null : line.new,
});

const sendThread = (ref: MrRef, write: ThreadWrite, cwd: string) =>
  Effect.gen(function* () {
    const reached = projectRest(ref, cwd);
    if (!reached.ok) {
      return reached;
    }
    // WARNING: the login may have changed since the threads were read; a write must never go out as an earlier one.
    yield* recheckLogin(reached.login, cwd);
    const discussions = `${reached.project}/merge_requests/${ref.iid}/discussions`;
    if (write._tag === "StartThread") {
      const end = linePoint(write.path, write.to);
      const posted = yield* request(reached.login, cwd, "POST", discussions, {
        body: markedBody(write.body, write.key),
        position: {
          position_type: "text",
          base_sha: write.base,
          start_sha: write.start,
          head_sha: write.head,
          old_path: write.oldPath,
          new_path: write.path,
          old_line: end.old_line,
          new_line: end.new_line,
          line_range: { start: linePoint(write.path, write.from), end },
        },
      });
      return posted.ok
        ? ({
            ok: true,
            value: Option.getOrNull(
              Option.map(Schema.decodeUnknownOption(Created)(posted.value), (one) => one.id),
            ),
          } as const)
        : posted;
    }
    const thread = `${discussions}/${encodeURIComponent(write.thread)}`;
    const sent =
      write._tag === "ReplyThread"
        ? yield* request(reached.login, cwd, "POST", `${thread}/notes`, {
            body: markedBody(write.body, write.key),
          })
        : yield* request(reached.login, cwd, "PUT", thread, { resolved: write.resolved });
    return sent.ok ? ({ ok: true, value: write.thread } as const) : sent;
  });

export const gitlab: Forge = {
  name: "gitlab",
  reviewChanges: (ref, previous, head, cwd, run) =>
    Effect.gen(function* () {
      const project = ref.project ?? (yield* projectHere(cwd, run));
      if (project === null) {
        return { ok: false, reason: `${whereOf(ref)} names no GitLab project` };
      }
      return yield* reviewChanges(
        glabLoginTo(hostOf(project) ?? "gitlab.com"),
        project,
        ref,
        previous,
        head,
        cwd,
      );
    }),
  issues: (project, cwd, _run, which) =>
    listIssues(glabLoginTo(hostOf(project) ?? "gitlab.com"), project, cwd, which),
  requests: (project, cwd) =>
    listRequests(glabLoginTo(hostOf(project) ?? "gitlab.com"), project, cwd),
  fileIssue: (project, title, body, cwd) =>
    createIssue(glabLoginTo(hostOf(project) ?? "gitlab.com"), project, title, body, cwd),
  commentIssue: (project, number, body, cwd) =>
    commentIssue(glabLoginTo(hostOf(project) ?? "gitlab.com"), project, number, body, cwd),
  tagPipeline,
  clone,
  credentials: (project, into, run) => {
    const host = hostOf(project) ?? Str.split(project, "/")[0];
    return keepCredentialHelper(
      into,
      host,
      `!f() { test "$1" = get || exit 0; echo username=oauth2; echo "password=$(glab config get token --host ${Result.getOrThrow(CommandLine.quote(host))})"; }; f`,
      run,
    );
  },
  display: "GitLab",
  cli: "glab",
  runStatus: pipelineStatus,
  pipeline,
  noun: "merge request",
  webUrl: (project) => `https://${project}`,
  forBranch,
  fromBranch,
  protects,
  job,
  baseJob,
  targetJob,
  retryJob,
  failedAttempt,
  startPipeline,
  jobLog,
  template,
  create: (options, cwd, run) =>
    Effect.gen(function* () {
      const made = yield* run(
        "glab",
        [
          "mr",
          "create",
          "--repo",
          options.project,
          "--source-branch",
          options.branch,
          "--assignee",
          options.assignee,
          ...(options.onto ? ["--target-branch", options.onto] : []),
          "--title",
          options.title,
          "--description",
          options.body,
          "--yes",
        ],
        cwd,
      );
      const url = /https?:\/\/[^\s]+\/-\/merge_requests\/\d+/.exec(made.stdout)?.[0];
      return made.code === 0 && url !== undefined
        ? { ok: true as const, url }
        : {
            ok: false as const,
            reason: whatItSaid(made) || "glab did not return a merge request URL",
          };
    }),
  ready: gitlabForProject,
  login: glabLogin,
  details: mrDetails,
  changeDiff,
  changeThreads,
  writeThread: (ref, write, cwd) =>
    writeThread(
      {
        where: whereOf(ref),
        display: "GitLab",
        read: changeThreads(ref, cwd),
        send: (one) => sendThread(ref, one, cwd),
      },
      write,
    ),
  liveTier,
  productionWait,
  releasedIn,
  deployed,
  stagingEnvironments,
  readReview,
  reply,
  merge,
  approve: (ref, head, cwd, run) =>
    Effect.gen(function* () {
      const project = ref.project ?? (yield* projectHere(cwd, run));
      if (project === null) {
        return { ok: false, message: `${whereOf(ref)} names no GitLab project` };
      }
      return yield* approveReview(
        glabLoginTo(hostOf(project) ?? "gitlab.com"),
        project,
        ref,
        head,
        cwd,
      );
    }),
  descends: (ref, previous, head, cwd, run) =>
    Effect.gen(function* () {
      const project = ref.project ?? (yield* projectHere(cwd, run));
      if (project === null) {
        return { ok: false, reason: `${whereOf(ref)} names no GitLab project` };
      }
      return yield* descendsFrom(
        glabLoginTo(hostOf(project) ?? "gitlab.com"),
        project,
        previous,
        head,
        cwd,
      );
    }),
  approvedAt: (ref, login, head, cwd, run) =>
    Effect.gen(function* () {
      const project = ref.project ?? (yield* projectHere(cwd, run));
      if (project === null) {
        return { ok: false, reason: `${whereOf(ref)} names no GitLab project` };
      }
      return yield* approvedAt(
        glabLoginTo(hostOf(project) ?? "gitlab.com"),
        project,
        ref,
        login,
        head,
        cwd,
      );
    }),
  findNote: (ref, signature, cwd, run) =>
    Effect.gen(function* () {
      const project = ref.project ?? (yield* projectHere(cwd, run));
      if (project === null) {
        return { ok: false, reason: `${whereOf(ref)} names no GitLab project` };
      }
      return yield* findReviewNote(
        glabLoginTo(hostOf(project) ?? "gitlab.com"),
        project,
        ref,
        signature,
        cwd,
      );
    }),
  post: (ref, body, cwd, run) =>
    Effect.gen(function* () {
      const project = ref.project ?? (yield* projectHere(cwd, run));
      if (project === null) {
        return { ok: false, message: `${whereOf(ref)} names no GitLab project` };
      }
      return yield* postReview(
        glabLoginTo(hostOf(project) ?? "gitlab.com"),
        project,
        ref,
        body,
        cwd,
      );
    }),
  description: (ref, cwd) =>
    Effect.gen(function* () {
      const reached = projectRest(ref, cwd);
      if (!reached.ok) {
        const returned: Answered<string> = reached;
        return returned;
      }
      const read = yield* reached.rest(
        Schema.Struct({ description: Schema.NullOr(Schema.String) }),
        `merge_requests/${ref.iid}`,
      );
      const returned: Answered<string> = read.ok
        ? { ok: true, value: read.value.description ?? "" }
        : read;
      return returned;
    }),
  replaceDescription: (ref, description, cwd) =>
    Effect.gen(function* () {
      const reached = projectRest(ref, cwd);
      if (!reached.ok) {
        return { ok: false, message: reached.reason };
      }
      const replaced = yield* request(
        reached.login,
        cwd,
        "PUT",
        `${reached.project}/merge_requests/${ref.iid}`,
        { description },
      );
      return replaced.ok
        ? { ok: true, message: `replaced the description of ${whereOf(ref)}` }
        : {
            ok: false,
            message: `could not replace the description of ${whereOf(ref)}: ${replaced.reason}`,
          };
    }),
  retarget: (ref, onto, cwd) =>
    Effect.gen(function* () {
      const reached = projectRest(ref, cwd);
      if (!reached.ok) {
        return { ok: false, message: reached.reason };
      }
      const retargeted = yield* request(
        reached.login,
        cwd,
        "PUT",
        `${reached.project}/merge_requests/${ref.iid}`,
        { target_branch: onto },
      );
      return retargeted.ok
        ? { ok: true, message: `retargeted ${whereOf(ref)} to ${onto}` }
        : {
            ok: false,
            message: `could not retarget ${whereOf(ref)} to ${onto}: ${retargeted.reason}`,
          };
    }),
  defaultBranch: (ref, cwd) =>
    Effect.gen(function* () {
      const reached = projectRest(ref, cwd);
      if (!reached.ok) {
        const returned: Answered<string> = reached;
        return returned;
      }
      const read = yield* requestAs(DefaultBranch, reached.login, cwd, reached.project);
      const returned: Answered<string> = read.ok
        ? { ok: true, value: read.value.default_branch }
        : read;
      return returned;
    }),
  reviewRequests: (host, login, cwd) => reviewRequests(host, login, cwd),
  mine: (named, cwd, run) =>
    Effect.gen(function* () {
      const project = named ?? (yield* projectHere(cwd, run));
      return project === null
        ? []
        : yield* myMergeRequests(glabLoginTo(hostOf(project) ?? "gitlab.com"), project, cwd);
    }),
  open: (ref, cwd, run) =>
    run("glab", ["mr", "view", ref.iid, ...repoArgs(ref.project), "--web"], cwd),
  review: (ref) => {
    const glab = (verb: string, ...rest: ReadonlyArray<string>) =>
      Result.getOrThrow(
        CommandLine.join(["glab", "mr", verb, ref.iid, ...repoArgs(ref.project), ...rest]),
      );
    return {
      diff: glab("diff"),
      view: glab("view", "--comments"),
      checkout: glab("checkout"),
    };
  },
};
