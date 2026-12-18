import { stripVTControlCharacters } from "node:util";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Arr from "effect/Array";
import { Clock, Duration, Effect, FileSystem, Option, Path, Result, Schema } from "effect";
import { CommandLine } from "effect/process";
import { mrPath, mrWords } from "../board-model";
import type {
  ChangeDiff,
  ChangeDiffRead,
  ChangeThread,
  ApprovalRule,
  ApprovalWait,
  Approver,
  ChangeThreadsRead,
  DiffLine,
  ThreadWrite,
  ForgeChecks,
  Mergeability,
  MrDetails,
  MrPanel,
  MrRef,
} from "../board-model";
import { keepCredentialHelper, whatItSaid } from "../mr";
import type { Runner } from "../mr";
import { failedTestsIn } from "../own-tests";
import { epochMs } from "../time";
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
  JobRead,
  JobState,
  PipelineRead,
  TagPipelineRead,
  ReviewRequest,
} from "./forge";
import type { ForgeHttp } from "./http";
import {
  loginReadiness,
  graphqlAs,
  pagesAs,
  recheckLogin,
  request,
  requestAs,
  requestText,
} from "./http";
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
  QUEUE_MERGERS,
  REVISION,
  shortSha,
  unavailable,
} from "./review";
import type { CommentKind, ForgeComment, MergeAnswer, ReviewRead } from "./review";
import { markedBody, threadNote, writeThread } from "./discussion";

import type { PluginEnv } from "../env";
import type { ConnectionReading as Probe } from "../connection-model";

const HOST = "github.com";

export { LOGIN as ghLogin };

export const probeGithub = Effect.fn("Connections.probeGithub")(function* <R>(
  env: PluginEnv,
  run: Runner<R>,
) {
  const fix = `${LOGIN.relogin} --web`;
  const status = yield* run(
    "gh",
    ["auth", "status", "--active", "--hostname", "github.com"],
    env.cwd,
  );
  const text = whatItSaid(status);
  if (status.code === 127 || /not logged into any|not logged in to any/i.test(text)) {
    const returned: Probe = { state: "absent", detail: "no GitHub login on this Machine", fix };
    return returned;
  }
  const account = /Logged in to github\.com (?:account |as )([^\s(]+)/i.exec(text)?.[1];
  if (status.code !== 0 || account === undefined) {
    const returned: Probe = {
      state: "broken",
      detail: "gh could not verify its active GitHub login",
      fix,
    };
    return returned;
  }
  const returned: Probe = { state: "ok", account, detail: `github.com as ${account}` };
  return returned;
});

const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String));
const optionalFlag = Schema.optionalKey(Schema.NullOr(Schema.Boolean));
const Login = Schema.Struct({ login: optionalText });

const MERGES = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);

function mergeabilityOf(pull: Pick<Pull, "mergeable" | "mergeStateStatus">) {
  if (pull.mergeable === "CONFLICTING") {
    const returned: Mergeability | undefined = { state: "blocked", said: "conflicting" };
    return returned;
  }
  const status = pull.mergeStateStatus;
  if (status === undefined || status === null || status === "") {
    if (pull.mergeable === "MERGEABLE") {
      const returned: Mergeability | undefined = { state: "mergeable", said: "mergeable" };
      return returned;
    }
    const returned: Mergeability | undefined =
      pull.mergeable === "UNKNOWN" ? { state: "unknown", said: "unknown" } : undefined;
    return returned;
  }
  if (status === "UNKNOWN") {
    const returned: Mergeability | undefined = { state: "unknown", said: "unknown" };
    return returned;
  }
  if (MERGES.has(status)) {
    const returned: Mergeability | undefined = { state: "mergeable", said: "mergeable" };
    return returned;
  }
  const returned: Mergeability | undefined = {
    state: "blocked",
    said: pipe(Str.toLowerCase(status), Str.replaceAll("_", " ")),
  };
  return returned;
}
type Pull = PanelPull;

const RED = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "CANCELLED",
  "STALE",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);
const GREEN = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

export function rollupChecks(rollup: typeof Rollup.Type | null | undefined) {
  const checks = rollup ?? [];
  if (checks.length === 0) {
    const returned: ForgeChecks = { state: "none" };
    return returned;
  }
  const all = Arr.map(checks, (one) => ({
    name: one.name ?? one.context ?? "a check",
    url: one.detailsUrl ?? one.targetUrl,
    said:
      one.conclusion ??
      (one.status != null && one.status !== "COMPLETED" ? "PENDING" : (one.state ?? "PENDING")),
  }));
  const active = new Set(
    Arr.map(
      Arr.filter(all, (one) => one.said !== "STALE"),
      (one) => one.name,
    ),
  );
  const verdicts = Arr.filter(all, (one) => one.said !== "STALE" || !active.has(one.name));
  const red = Option.getOrUndefined(Arr.findFirst(verdicts, (one) => RED.has(one.said)));
  const waiting = Option.getOrUndefined(Arr.findFirst(verdicts, (one) => !GREEN.has(one.said)));
  const result: ForgeChecks =
    red !== undefined
      ? { state: "failed", name: red.name }
      : waiting !== undefined
        ? { state: "running" }
        : { state: "passed" };
  const url = (red ?? waiting ?? verdicts[0])?.url;
  const returned: ForgeChecks = url ? { ...result, url } : result;
  return returned;
}

const Rollup = Schema.Array(
  Schema.Struct({
    name: optionalText,
    context: optionalText,
    detailsUrl: optionalText,
    targetUrl: optionalText,
    status: optionalText,
    conclusion: optionalText,
    state: optionalText,
  }),
);

const PanelRollupCommits = Schema.Struct({
  nodes: Schema.Array(
    Schema.Struct({
      commit: Schema.Struct({
        statusCheckRollup: Schema.NullOr(
          Schema.Struct({
            contexts: Schema.Struct({
              nodes: Rollup,
              pageInfo: Schema.Struct({
                hasNextPage: Schema.Boolean,
                endCursor: optionalText,
              }),
            }),
          }),
        ),
      }),
    }),
  ),
});

const PanelRollupData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({
          commits: PanelRollupCommits,
        }),
      ),
    }),
  ),
});

const PanelData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({
          title: optionalText,
          state: Schema.String,
          isDraft: optionalFlag,
          author: Schema.optionalKey(Schema.NullOr(Login)),
          assignees: Schema.optionalKey(
            Schema.NullOr(Schema.Struct({ nodes: Schema.Array(Login) })),
          ),
          headRefName: optionalText,
          isCrossRepository: optionalFlag,
          baseRefName: optionalText,
          headRefOid: optionalText,
          mergeCommit: Schema.optionalKey(Schema.NullOr(Schema.Struct({ oid: Schema.String }))),
          mergedAt: optionalText,
          mergedBy: Schema.optionalKey(Schema.NullOr(Login)),
          reviewDecision: optionalText,
          comments: Schema.optionalKey(
            Schema.NullOr(
              Schema.Struct({
                totalCount: Schema.Finite,
                nodes: Schema.optionalKey(
                  Schema.Array(
                    Schema.Struct({
                      databaseId: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
                      body: Schema.optionalKey(Schema.String),
                    }),
                  ),
                ),
              }),
            ),
          ),
          reviews: Schema.optionalKey(
            Schema.NullOr(
              Schema.Struct({
                totalCount: Schema.optionalKey(Schema.Finite),
                nodes: Schema.optionalKey(
                  Schema.Array(
                    Schema.Struct({
                      databaseId: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
                      body: Schema.optionalKey(Schema.String),
                    }),
                  ),
                ),
              }),
            ),
          ),
          reviewThreads: Schema.optionalKey(
            Schema.NullOr(
              Schema.Struct({
                nodes: Schema.optionalKey(
                  Schema.Array(
                    Schema.Struct({
                      isResolved: optionalFlag,
                      comments: Schema.optionalKey(
                        Schema.NullOr(
                          Schema.Struct({
                            totalCount: Schema.optionalKey(Schema.Finite),
                            nodes: Schema.optionalKey(
                              Schema.Array(
                                Schema.Struct({
                                  databaseId: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
                                  body: Schema.optionalKey(Schema.String),
                                }),
                              ),
                            ),
                          }),
                        ),
                      ),
                    }),
                  ),
                ),
              }),
            ),
          ),
          updatedAt: optionalText,
          url: optionalText,
          autoMergeRequest: Schema.optionalKey(Schema.NullOr(Schema.Struct({}))),
          mergeable: optionalText,
          mergeStateStatus: optionalText,
          commits: PanelRollupCommits,
        }),
      ),
    }),
  ),
});

const PANEL = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      title state isDraft author { login } assignees(first: 100) { nodes { login } }
      headRefName isCrossRepository baseRefName headRefOid mergeCommit { oid } mergedAt mergedBy { login }
      reviewDecision comments(last: 100) { totalCount nodes { databaseId body } }
      reviews(last: 100) { totalCount nodes { databaseId body } }
      reviewThreads(last: 100) { nodes { isResolved comments(last: 3) { totalCount nodes { databaseId body } } } }
      updatedAt url autoMergeRequest { enabledAt }
      mergeable mergeStateStatus
      commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) {
        nodes { __typename ... on CheckRun { name detailsUrl status conclusion } ... on StatusContext { context targetUrl state } }
        pageInfo { hasNextPage endCursor }
      } } } } }
    }
  }
}`;

const PANEL_ROLLUP = `query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100, after: $after) {
        nodes { __typename ... on CheckRun { name detailsUrl status conclusion } ... on StatusContext { context targetUrl state } }
        pageInfo { hasNextPage endCursor }
      } } } } }
    }
  }
}`;

const APPROVALS = new Map([
  ["APPROVED", "approved"],
  ["CHANGES_REQUESTED", "changes requested"],
  ["REVIEW_REQUIRED", "review required"],
]);

type PanelPull = NonNullable<NonNullable<typeof PanelData.Type.repository>["pullRequest"]>;
type PanelContexts = NonNullable<
  PanelPull["commits"]["nodes"][number]["commit"]["statusCheckRollup"]
>["contexts"];

const panelOf: (
  ref: MrRef,
  cwd: string,
) => Effect.Effect<Answered<{ pull: PanelPull; rollup: typeof Rollup.Type }>, never, ForgeHttp> = (
  ref,
  cwd,
) =>
  Effect.gen(function* () {
    const [owner, name = ""] = Str.split(mrPath(ref), "/");
    const number = Number(ref.iid);
    const first: Answered<typeof PanelData.Type> = yield* graphqlAs(PanelData, LOGIN, cwd, PANEL, {
      owner,
      name,
      number,
    });
    if (!first.ok) {
      return first;
    }
    const pull: PanelPull | null | undefined = first.value.repository?.pullRequest;
    if (pull === undefined || pull === null) {
      return { ok: false, reason: "GitHub has no such pull request" };
    }
    const rollup: Array<(typeof Rollup.Type)[number]> = [];
    let contexts: PanelContexts | undefined =
      pull.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
    rollup.push(...(contexts?.nodes ?? []));
    while (contexts?.pageInfo.hasNextPage === true && contexts.pageInfo.endCursor) {
      const page: Answered<typeof PanelRollupData.Type> = yield* graphqlAs(
        PanelRollupData,
        LOGIN,
        cwd,
        PANEL_ROLLUP,
        { owner, name, number, after: contexts.pageInfo.endCursor },
      );
      if (!page.ok) {
        return page;
      }
      const nextPull = page.value.repository?.pullRequest;
      if (nextPull === undefined || nextPull === null) {
        return { ok: false, reason: "GitHub has no such pull request" };
      }
      contexts = nextPull.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
      rollup.push(...(contexts?.nodes ?? []));
    }
    return { ok: true, value: { pull, rollup } };
  });

function details(ref: MrRef, cwd: string) {
  const returned: Effect.Effect<MrPanel, never, ForgeHttp> = Effect.map(
    panelOf(ref, cwd),
    (read) => {
      if (!read.ok) {
        return {
          _tag: "Unavailable",
          reason: `could not read ${mrWords(ref).label}: ${read.reason}`,
          transient: read.transient,
        };
      }
      const { pull, rollup } = read.value;
      const checks = rollupChecks(rollup);
      const head = pull.headRefOid ?? "";
      const updated = pull.updatedAt ? epochMs(pull.updatedAt) : Number.NaN;
      const mergeable = mergeabilityOf(pull);
      const details = {
        _tag: "Details",
        iid: ref.iid,
        project: ref.project,
        title: pull.title ?? "",
        state:
          pull.isDraft === true && pull.state === "OPEN" ? "draft" : Str.toLowerCase(pull.state),
        author: pull.author?.login ?? "",
        assignees: Arr.filter(
          Arr.map(pull.assignees?.nodes ?? [], (one) => one.login ?? ""),
          (login) => login !== "",
        ),
        sourceBranch: pull.headRefName ?? "",
        fork: pull.isCrossRepository === true,
        targetBranch: pull.baseRefName ?? "",
        pipeline: checks.state === "none" ? "" : checks.state,
        checks,
        approvals: APPROVALS.get(pull.reviewDecision ?? "") ?? "",
        unresolved: Arr.some(pull.reviewThreads?.nodes ?? [], (one) => one.isResolved === false),
        notes:
          (pull.comments?.totalCount ?? 0) +
          Arr.reduce(
            pull.reviewThreads?.nodes ?? [],
            0,
            (sum, one) => sum + (one.comments?.totalCount ?? one.comments?.nodes?.length ?? 0),
          ) +
          Arr.filter(pull.reviews?.nodes ?? [], (one) => (one.body ?? "") !== "").length,
        ...((pull.comments?.nodes !== undefined ||
          pull.reviewThreads?.nodes !== undefined ||
          pull.reviews?.nodes !== undefined) && {
          comments: [
            ...Arr.flatMap(pull.comments?.nodes ?? [], (one) =>
              one.databaseId === undefined || one.databaseId === null
                ? []
                : [{ id: String(one.databaseId), body: one.body ?? "" }],
            ),
            ...Arr.flatMap(pull.reviewThreads?.nodes ?? [], (thread) =>
              Arr.flatMap(thread.comments?.nodes ?? [], (one) =>
                one.databaseId === undefined || one.databaseId === null
                  ? []
                  : [{ id: String(one.databaseId), body: one.body ?? "" }],
              ),
            ),
            ...Arr.flatMap(pull.reviews?.nodes ?? [], (one) =>
              one.databaseId === undefined || one.databaseId === null || (one.body ?? "") === ""
                ? []
                : [{ id: String(one.databaseId), body: one.body ?? "" }],
            ),
          ],
        }),
        headSha: pipe(head, Str.slice(0, 7)),
        head,
        mergedSha: pull.mergeCommit?.oid ?? "",
        updatedAt: Number.isFinite(updated) ? updated : 0,
        url: pull.url ?? mrWords(ref).url ?? "",
        autoMerge: pull.autoMergeRequest != null,
      } satisfies MrDetails;
      const merged = pull.mergedAt ? { ...details, mergedAt: pull.mergedAt } : details;
      return mergeable === undefined ? merged : { ...merged, mergeable };
    },
  );
  return returned;
}

const RepoJson = Schema.fromJsonString(Schema.Struct({ nameWithOwner: Schema.String }));

function ready<R>(project: string | null, cwd: string, run: Runner<R>) {
  return Effect.gen(function* () {
    const no = (reason: string) => ({ ok: false, reason });
    if ((yield* run("gh", ["--version"], cwd)).code !== 0) {
      return no("gh is not installed");
    }
    const login = yield* loginReadiness(LOGIN, cwd, run);
    if (!login.ok) {
      return login;
    }
    const repository = project === null ? "" : mrPath({ project, iid: "" });
    if (repository === "" || repository === project) {
      return { ok: true, reason: "" };
    }
    const repo = yield* run("gh", ["repo", "view", repository, "--json", "nameWithOwner"], cwd);
    const decoded = Schema.decodeOption(RepoJson)(repo.stdout);
    if (
      repo.code !== 0 ||
      Option.isNone(decoded) ||
      Str.toLowerCase(decoded.value.nameWithOwner) !== Str.toLowerCase(repository)
    ) {
      return no(`gh cannot read ${repository}`);
    }
    return { ok: true, reason: "" };
  });
}

const login = (cwd: string) => viewerLogin(LOGIN, cwd);

const BranchPull = Schema.Struct({
  number: Schema.Finite,
  html_url: optionalText,
  state: Schema.String,
  created_at: Schema.String,
  merged_at: optionalText,
  closed_at: optionalText,
  auto_merge: Schema.optionalKey(Schema.NullOr(Schema.Struct({}))),
});

const pullsFrom = (project: string, branch: string, state: "open" | "all", cwd: string) => {
  const repo = mrPath({ project, iid: "" });
  const head = encodeURIComponent(`${Str.split(repo, "/")[0]}:${branch}`);
  return Effect.map(
    pagesAs(BranchPull, LOGIN, cwd, `repos/${repo}/pulls?head=${head}&state=${state}`),
    (listed) =>
      listed.ok
        ? listed
        : ({
            ok: false,
            reason: `could not list ${repo}'s pull requests from ${branch}: ${listed.reason}`,
          } as const),
  );
};

const DefaultBranch = Schema.Struct({ default_branch: Schema.String });
const ClassicRules = Schema.Struct({
  repository: Schema.Struct({
    branchProtectionRules: Schema.Struct({
      nodes: Schema.Array(Schema.Struct({ pattern: Schema.String })),
    }),
  }),
});
const PAGE = 100;
const CLASSIC_RULES = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { branchProtectionRules(first: ${PAGE}) { nodes { pattern } } } }`;

function protects(project: string, branch: string, cwd: string) {
  return Effect.gen(function* () {
    const repo = mrPath({ project, iid: "" });
    const about = yield* rest(DefaultBranch, cwd, `repos/${repo}`);
    if (!about.ok) {
      return null;
    }
    if (about.value.default_branch === branch) {
      return true;
    }
    const active = yield* rest(
      Schema.Array(Schema.Unknown),
      cwd,
      `repos/${repo}/rules/branches/${encodeURIComponent(branch)}`,
    );
    if (!active.ok) {
      return null;
    }
    if (active.value.length > 0) {
      return true;
    }
    const [owner, name = ""] = Str.split(repo, "/");
    const classic = yield* graphqlAs(ClassicRules, LOGIN, cwd, CLASSIC_RULES, { owner, name });
    if (!classic.ok) {
      return null;
    }
    const nodes = classic.value.repository.branchProtectionRules.nodes;
    // WARNING: a full page leaves protection unknown, never none.
    if (nodes.length >= PAGE) {
      return null;
    }
    return Arr.some(nodes, (rule) => new Bun.Glob(rule.pattern).match(branch));
  });
}

// WARNING: a failed read is not "none"; it must stay unknown.
function forBranch(project: string, branch: string, cwd: string) {
  const returned: Effect.Effect<ForBranch, never, ForgeHttp> = Effect.map(
    pullsFrom(project, branch, "open", cwd),
    (listed) => {
      if (!listed.ok) {
        return listed;
      }
      const pull =
        Option.getOrUndefined(Arr.findFirst(listed.value, (one) => one.auto_merge != null)) ??
        listed.value[0];
      if (pull === undefined) {
        return { ok: true, open: null };
      }
      const iid = String(pull.number);
      return {
        ok: true,
        open: {
          iid,
          url: pull.html_url ?? `https://${project}/pull/${iid}`,
          autoMerge: pull.auto_merge != null,
        },
      };
    },
  );
  return returned;
}

function fromBranch(project: string, branch: string, cwd: string) {
  const returned: Effect.Effect<FromBranchList, never, ForgeHttp> = Effect.map(
    pullsFrom(project, branch, "all", cwd),
    (listed) => {
      if (!listed.ok) {
        return listed;
      }
      return {
        ok: true,
        mrs: Arr.map(listed.value, (pull) => {
          const iid = String(pull.number);
          return {
            iid,
            url: pull.html_url ?? `https://${project}/pull/${iid}`,
            state: pull.merged_at ? "merged" : pull.state === "open" ? "open" : "closed",
            created: pull.created_at,
            ended: pull.merged_at ?? pull.closed_at ?? null,
          };
        }),
      };
    },
  );
  return returned;
}

const CheckRuns = Schema.Struct({
  check_runs: Schema.Array(
    Schema.Struct({
      id: Schema.Finite,
      head_sha: Schema.String,
      status: Schema.String,
      conclusion: optionalText,
      html_url: optionalText,
    }),
  ),
});
const PullRefs = Schema.Struct({
  head: Schema.Struct({ sha: Schema.String }),
  base: Schema.Struct({ ref: Schema.String }),
});
const MergeBase = Schema.Struct({
  merge_base_commit: Schema.NullOr(Schema.Struct({ sha: Schema.String })),
});

const CONCLUSIONS = new Map<string, JobState>([
  ["success", "passed"],
  ["failure", "failed"],
  ["timed_out", "failed"],
  ["action_required", "failed"],
  ["cancelled", "cancelled"],
  ["stale", "cancelled"],
  ["skipped", "skipped"],
  ["neutral", "skipped"],
]);

const LOGIN: ForgeLogin = {
  forge: "github",
  host: HOST,
  key: HOST,
  display: "GitHub",
  cli: "gh",
  notReady: `gh is not logged in to ${HOST}`,
  relogin: `gh auth login --hostname ${HOST}`,
  expiry: () => Effect.succeed(null),
  token: (run, cwd) =>
    Effect.map(run("gh", ["auth", "token", "--hostname", HOST], cwd), (ran) =>
      ran.code === 0 && Str.trim(ran.stdout) !== "" ? Str.trim(ran.stdout) : null,
    ),
  refresh: () => Effect.succeed(false),
};

const rest = <S extends Schema.Decoder<unknown>>(schema: S, cwd: string, path: string) =>
  requestAs(schema, LOGIN, cwd, path);

function job(ref: MrRef, name: string, cwd: string) {
  const returned: Effect.Effect<JobRead, never, ForgeHttp> = Effect.gen(function* () {
    const where = mrWords(ref).label;
    const repo = mrPath({ project: ref.project, iid: "" });
    const pull = yield* rest(PullRefs, cwd, `repos/${repo}/pulls/${ref.iid}`);
    if (!pull.ok) {
      return { ok: false, reason: `could not read ${where}: ${pull.reason}` };
    }
    const head = pull.value.head.sha;
    const unread = (why: string) =>
      ({ ok: false, reason: `could not list the check runs on ${head}: ${why}` }) as const;
    // WARNING: filter=all lists the attempts a rerun left behind, newest first.
    const named: Array<(typeof CheckRuns.Type)["check_runs"][number]> = [];
    for (let page = 1; ; page++) {
      const some = yield* checkRuns(
        repo,
        head,
        `check_name=${encodeURIComponent(name)}&filter=all&per_page=100&page=${page}`,
        cwd,
      );
      if (!some.ok) {
        return unread(some.reason);
      }
      named.push(...some.value);
      if (some.value.length < 100) {
        break;
      }
    }
    const [found, ...before] = named;
    const failed = Arr.filter(before, (one) => stateOf(one) === "failed");
    let absent: JobState = "missing";
    if (found === undefined) {
      // WARNING: GitHub creates a job behind `needs` only once its needs finish.
      let listed = 0;
      for (let page = 1; absent === "missing"; page++) {
        const some = yield* checkRuns(repo, head, `per_page=100&page=${page}`, cwd);
        if (!some.ok) {
          return unread(some.reason);
        }
        listed += some.value.length;
        if (Arr.some(some.value, (one) => one.status !== "completed")) {
          absent = "pending";
        } else if (some.value.length < 100) {
          break;
        }
      }
      if (listed === 0) {
        absent = "pending";
      }
    }
    return {
      ok: true,
      head,
      state: found === undefined ? absent : stateOf(found),
      url: found?.html_url ?? null,
      id: actionsJob(found?.html_url),
      merge: null,
      retryOf: Arr.filter(
        Arr.map(failed, (one) => actionsJob(one.html_url)),
        (id) => id !== null,
      ),
      target: pull.value.base.ref,
    };
  });
  return returned;
}

const actionsJob = (url: string | null | undefined) => {
  const [, run, job] = /\/actions\/runs\/(\d+)\/job\/(\d+)/.exec(url ?? "") ?? [];
  return run === undefined ? null : `${run}/${job}`;
};

const checkRun = (repo: string, ref: string, name: string, cwd: string) =>
  Effect.map(checkRuns(repo, ref, `check_name=${encodeURIComponent(name)}`, cwd), (runs) => {
    const returned: Answered<(typeof CheckRuns.Type)["check_runs"][number] | undefined> = runs.ok
      ? { ok: true, value: runs.value[0] }
      : runs;
    return returned;
  });

const checkRuns = (repo: string, ref: string, query: string, cwd: string) =>
  Effect.map(rest(CheckRuns, cwd, `repos/${repo}/commits/${ref}/check-runs?${query}`), (listed) =>
    listed.ok ? ({ ok: true, value: listed.value.check_runs } as const) : listed,
  );

const stateOf = (found: { readonly status: string; readonly conclusion?: string | null }) =>
  found.status !== "completed"
    ? found.status === "in_progress"
      ? "running"
      : "pending"
    : (CONCLUSIONS.get(found.conclusion ?? "") ?? "failed");

function baseJob(ref: MrRef, name: string, cwd: string) {
  const returned: Effect.Effect<BaseJobRead, never, ForgeHttp> = Effect.gen(function* () {
    const where = mrWords(ref).label;
    const repo = mrPath({ project: ref.project, iid: "" });
    const pull = yield* rest(PullRefs, cwd, `repos/${repo}/pulls/${ref.iid}`);
    if (!pull.ok) {
      return { ok: false, reason: `could not read ${where}: ${pull.reason}` };
    }
    const {
      base: { ref: target },
      head: { sha: head },
    } = pull.value;
    const compared = yield* rest(MergeBase, cwd, `repos/${repo}/compare/${target}...${head}`);
    const base = compared.ok ? compared.value.merge_base_commit?.sha : undefined;
    if (base === undefined) {
      return {
        ok: false,
        reason: `GitHub would not say where ${where} leaves ${target}${compared.ok ? "" : `: ${compared.reason}`}`,
      };
    }
    const unread = (why: string) =>
      ({ ok: false, reason: `could not list the check runs at ${base}: ${why}` }) as const;
    const there = yield* checkRun(repo, base, name, cwd);
    if (!there.ok) {
      return unread(there.reason);
    }
    if (there.value === undefined) {
      // WARNING: the target tip stands in only where CI never ran at the merge-base.
      const any = yield* checkRuns(repo, base, "per_page=1", cwd);
      if (!any.ok) {
        return unread(any.reason);
      }
      if (any.value.length > 0) {
        return { ok: true, at: base, state: "missing", url: null, id: null };
      }
    }
    const tip = there.value === undefined ? yield* checkRun(repo, target, name, cwd) : there;
    if (!tip.ok) {
      return unread(tip.reason);
    }
    const found = tip.value;
    if (found === undefined) {
      return {
        ok: false,
        reason: `no check run ${name} at ${pipe(base, Str.slice(0, 12))} or on ${target}`,
      };
    }
    return {
      ok: true,
      at: found.head_sha,
      state: stateOf(found),
      url: found.html_url ?? null,
      id: actionsJob(found.html_url),
    };
  });
  return returned;
}

function targetJob(ref: MrRef, name: string, cwd: string) {
  const returned: Effect.Effect<TargetJobRead, never, ForgeHttp> = Effect.gen(function* () {
    const repo = mrPath({ project: ref.project, iid: "" });
    const pull = yield* rest(PullRefs, cwd, `repos/${repo}/pulls/${ref.iid}`);
    if (!pull.ok) {
      return { ok: false, reason: `could not read ${mrWords(ref).label}: ${pull.reason}` };
    }
    const branch = pull.value.base.ref;
    const there = yield* checkRun(repo, branch, name, cwd);
    if (!there.ok) {
      return { ok: false, reason: `could not list the check runs on ${branch}: ${there.reason}` };
    }
    const found = there.value;
    return {
      ok: true,
      branch,
      at: found?.head_sha ?? null,
      state: found === undefined ? "missing" : stateOf(found),
      url: found?.html_url ?? null,
      id: actionsJob(found?.html_url),
    };
  });
  return returned;
}

const Searched = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      html_url: Schema.String,
      title: Schema.String,
      user: Schema.Struct({ login: Schema.String }),
    }),
  ),
});

const reviewRequests: (
  login: string,
  cwd: string,
) => Effect.Effect<Answered<ReadonlyArray<ReviewRequest>>, never, ForgeHttp> = (login, cwd) =>
  Effect.gen(function* () {
    const requests: Array<ReviewRequest> = [];
    for (let page = 1; ; page++) {
      const listed = yield* requestAs(
        Searched,
        LOGIN,
        cwd,
        `search/issues?q=${encodeURIComponent(`is:pr is:open review-requested:${login}`)}&per_page=100&page=${page}`,
      );
      if (!listed.ok) {
        return listed;
      }
      requests.push(
        ...Arr.map(listed.value.items, (one) => ({
          url: one.html_url,
          title: one.title,
          author: one.user.login,
        })),
      );
      if (listed.value.items.length < 100) {
        return { ok: true, value: requests };
      }
    }
  });

const User = Schema.Struct({ login: Schema.String, type: optionalText });
const IssueComment = Schema.Struct({
  id: Schema.Finite,
  html_url: Schema.String,
  user: Schema.NullOr(User),
  created_at: Schema.String,
  body: optionalText,
});
const ReviewComment = Schema.Struct({
  id: Schema.Finite,
  html_url: Schema.String,
  user: Schema.NullOr(User),
  created_at: Schema.String,
  body: optionalText,
  path: optionalText,
  line: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  original_line: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  in_reply_to_id: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
});
const Review = Schema.Struct({
  id: Schema.Finite,
  html_url: Schema.String,
  user: Schema.NullOr(User),
  state: Schema.String,
  body: optionalText,
  submitted_at: optionalText,
});
const Threads = Schema.Struct({
  repository: Schema.Struct({
    pullRequest: Schema.Struct({
      reviewThreads: Schema.Struct({
        nodes: Schema.Array(
          Schema.Struct({
            isResolved: Schema.Boolean,
            comments: Schema.Struct({
              nodes: Schema.Array(Schema.Struct({ databaseId: Schema.NullOr(Schema.Finite) })),
            }),
          }),
        ),
        pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: optionalText }),
      }),
    }),
  }),
});
const REVIEW_THREADS = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: ${PAGE}, after: $endCursor) { nodes { isResolved comments(first: 1) { nodes { databaseId } } } pageInfo { hasNextPage endCursor } } } } }`;
const Protection = Schema.Struct({
  repository: Schema.Struct({
    ref: Schema.NullOr(
      Schema.Struct({
        refUpdateRule: Schema.NullOr(
          Schema.Struct({
            requiredApprovingReviewCount: Schema.NullOr(Schema.Finite),
            requiresCodeOwnerReviews: Schema.Boolean,
          }),
        ),
      }),
    ),
  }),
});
const PROTECTION = `query($owner: String!, $name: String!, $ref: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { refUpdateRule { requiredApprovingReviewCount requiresCodeOwnerReviews } } } }`;
const BranchRule = Schema.Struct({
  type: Schema.String,
  parameters: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        required_approving_review_count: Schema.optionalKey(Schema.Finite),
        require_code_owner_review: optionalFlag,
      }),
    ),
  ),
});

const Requests = Schema.Struct({
  repository: Schema.Struct({
    viewerPermission: optionalText,
    pullRequest: Schema.NullOr(
      Schema.Struct({
        reviewRequests: Schema.Struct({
          nodes: Schema.Array(
            Schema.Struct({
              asCodeOwner: Schema.Boolean,
              requestedReviewer: Schema.NullOr(
                Schema.Struct({ login: optionalText, combinedSlug: optionalText }),
              ),
            }),
          ),
        }),
      }),
    ),
  }),
});
const REQUESTS = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { viewerPermission pullRequest(number: $number) { reviewRequests(first: 100) { nodes { asCodeOwner requestedReviewer { ... on User { login } ... on Team { combinedSlug } } } } } } }`;
const MAY_REVIEW = new Set(["WRITE", "MAINTAIN", "ADMIN"]);

const requiredReviews = (repo: string, base: string, cwd: string) =>
  Effect.gen(function* () {
    const [owner, name = ""] = Str.split(repo, "/");
    const protection = yield* graphqlAs(Protection, LOGIN, cwd, PROTECTION, {
      owner,
      name,
      ref: `refs/heads/${base}`,
    });
    const rulesets = yield* pagesAs(
      BranchRule,
      LOGIN,
      cwd,
      `repos/${repo}/rules/branches/${encodeURIComponent(base)}`,
    );
    if (!protection.ok || !rulesets.ok) {
      return {
        ok: false,
        reason: `GitHub would not say how many approvals ${base} requires: ${!protection.ok ? protection.reason : !rulesets.ok ? rulesets.reason : ""}`,
      } as const;
    }
    const rule = protection.value.repository.ref?.refUpdateRule ?? null;
    const pullRules = Arr.filter(rulesets.value, (one) => one.type === "pull_request");
    return {
      ok: true,
      codeOwners:
        rule?.requiresCodeOwnerReviews === true ||
        Arr.some(pullRules, (one) => one.parameters?.require_code_owner_review === true),
      count: Math.max(
        rule?.requiredApprovingReviewCount ?? 0,
        ...Arr.map(pullRules, (one) => one.parameters?.required_approving_review_count ?? 0),
      ),
    } as const;
  });

function readReview(ref: MrRef, cwd: string) {
  const answer: Effect.Effect<ReviewRead, never, ForgeHttp> = Effect.gen(function* () {
    const where = mrWords(ref).label;
    const me = yield* login(cwd);
    if (me === null) {
      return { ok: false, reason: "gh will not say who it is logged in as" };
    }
    const repo = mrPath(ref);
    const pull = yield* panelOf(ref, cwd);
    if (!pull.ok) {
      return { ok: false, reason: `could not read ${where}: ${pull.reason}` };
    }
    const issueComments = yield* pagesAs(
      IssueComment,
      LOGIN,
      cwd,
      `repos/${repo}/issues/${ref.iid}/comments`,
    );
    if (!issueComments.ok) {
      return issueComments;
    }
    const reviewComments = yield* pagesAs(
      ReviewComment,
      LOGIN,
      cwd,
      `repos/${repo}/pulls/${ref.iid}/comments`,
    );
    if (!reviewComments.ok) {
      return reviewComments;
    }
    const reviews = yield* pagesAs(Review, LOGIN, cwd, `repos/${repo}/pulls/${ref.iid}/reviews`);
    if (!reviews.ok) {
      return reviews;
    }
    const [owner, name = ""] = Str.split(repo, "/");
    const resolved = new Set<string>();
    let endCursor: string | null = null;
    for (;;) {
      const page: Answered<typeof Threads.Type> = yield* graphqlAs(
        Threads,
        LOGIN,
        cwd,
        REVIEW_THREADS,
        {
          owner,
          name,
          number: Number(ref.iid),
          endCursor,
        },
      );
      if (!page.ok) {
        return page;
      }
      const threads: typeof Threads.Type.repository.pullRequest.reviewThreads =
        page.value.repository.pullRequest.reviewThreads;
      for (const thread of threads.nodes) {
        const first = thread.comments.nodes[0]?.databaseId;
        if (thread.isResolved && first != null) {
          resolved.add(String(first));
        }
      }
      if (!threads.pageInfo.hasNextPage) {
        break;
      }
      endCursor = threads.pageInfo.endCursor ?? null;
      if (endCursor === null) {
        return {
          ok: false,
          reason: `GitHub did not name the next page of ${where}'s review threads`,
        };
      }
    }
    const kindOf = (user: typeof User.Type | null) => {
      const returned: CommentKind = user?.type === "Bot" ? "bot" : "person";
      return returned;
    };
    const comments: Array<ForgeComment> = [
      ...Arr.map(issueComments.value, (one) => ({
        id: String(one.id),
        url: one.html_url,
        thread: null,
        author: one.user?.login ?? "",
        kind: kindOf(one.user),
        at: one.created_at,
        body: one.body ?? "",
        file: null,
        line: null,
      })),
      ...Arr.map(reviewComments.value, (one) => ({
        id: String(one.id),
        url: one.html_url,
        thread: String(one.in_reply_to_id ?? one.id),
        author: one.user?.login ?? "",
        kind: kindOf(one.user),
        at: one.created_at,
        body: one.body ?? "",
        file: one.path ?? null,
        line: one.line ?? one.original_line ?? null,
      })),
      ...Arr.flatMap(reviews.value, (one) =>
        (one.body ?? "") === ""
          ? []
          : [
              {
                id: String(one.id),
                url: one.html_url,
                thread: null,
                author: one.user?.login ?? "",
                kind: kindOf(one.user),
                at: one.submitted_at ?? "",
                body: one.body ?? "",
                file: null,
                line: null,
              },
            ],
      ),
    ];
    const standing = new Map<string, { readonly state: string; readonly bot: boolean }>();
    for (const one of reviews.value) {
      if (one.user !== null && one.state !== "COMMENTED" && one.state !== "PENDING") {
        standing.set(one.user.login, { state: one.state, bot: one.user.type === "Bot" });
      }
    }
    const approvers = Arr.map(
      Arr.filter([...standing], ([, review]) => review.state === "APPROVED"),
      ([who]) => who,
    );
    const others = Arr.filter(approvers, (who) => who !== me);
    const changesRequested = Arr.some(
      [...standing],
      ([who, review]) => review.state === "CHANGES_REQUESTED" && !review.bot && who !== me,
    );
    const said = pull.value.pull;
    const base = said.baseRefName ?? "";
    const decision = said.reviewDecision ?? "";
    let ruled: Effect.Success<ReturnType<typeof requiredReviews>> | undefined;
    const required = Effect.suspend(() =>
      ruled === undefined
        ? Effect.map(requiredReviews(repo, base, cwd), (read) => (ruled = read))
        : Effect.succeed(ruled),
    );
    const unapproved = yield* Effect.gen(function* () {
      if (decision === "CHANGES_REQUESTED") {
        return "changes were requested";
      }
      if (decision === "REVIEW_REQUIRED") {
        return "a review is still required";
      }
      if (decision !== "APPROVED") {
        return changesRequested ? "changes were requested" : "";
      }
      if (!approvers.includes(me)) {
        return "";
      }
      const rule = yield* required;
      if (!rule.ok) {
        return `${rule.reason}, and ${me}'s own approval stands`;
      }
      return rule.codeOwners || others.length >= rule.count
        ? ""
        : `${said.baseRefName} requires ${rule.count} approval(s) and has ${others.length} besides ${me}'s own`;
    });
    const approval = yield* Effect.gen(function* () {
      if (unapproved === "" || decision === "CHANGES_REQUESTED" || changesRequested) {
        return undefined;
      }
      const rule = yield* required;
      const asked: Answered<typeof Requests.Type> = yield* graphqlAs(
        Requests,
        LOGIN,
        cwd,
        REQUESTS,
        { owner, name, number: Number(ref.iid) },
      );
      const requests:
        | NonNullable<typeof Requests.Type.repository.pullRequest>["reviewRequests"]["nodes"]
        | null = asked.ok
        ? (asked.value.repository.pullRequest?.reviewRequests.nodes ?? null)
        : null;
      const permission = asked.ok
        ? (asked.value.repository.viewerPermission ?? undefined)
        : undefined;
      const ownerRequests = Arr.filter(requests ?? [], (one) => one.asCodeOwner);
      const owners: ReadonlyArray<Approver> = Arr.flatMap(ownerRequests, (one) => {
        const reviewer = one.requestedReviewer;
        const found: ReadonlyArray<Approver> = reviewer?.combinedSlug
          ? [{ kind: "team", name: reviewer.combinedSlug }]
          : reviewer?.login
            ? [{ kind: "user", name: reviewer.login }]
            : [];
        return found;
      });
      const unread = requests === null || owners.length < ownerRequests.length;
      const ownersWanted = ownerRequests.length > 0 && (!rule.ok || rule.codeOwners);
      const ownerRule: ReadonlyArray<ApprovalRule> = ownersWanted
        ? [
            {
              name: "the code owners",
              kind: "code_owner",
              required: 1,
              given: 0,
              who: unread ? null : owners,
            },
          ]
        : [];
      const countRule: ReadonlyArray<ApprovalRule> =
        rule.ok && others.length + ownerRule.length < rule.count
          ? [
              {
                name: `${base}'s branch protection`,
                kind: "branch",
                required: rule.count,
                given: others.length,
                who: null,
              },
            ]
          : [];
      const mine =
        said.author?.login === me || approvers.includes(me)
          ? false
          : ownerRule.length > 0
            ? Arr.some(owners, (one) => one.kind === "user" && one.name === me)
              ? true
              : unread || Arr.some(owners, (one) => one.kind === "team")
                ? null
                : false
            : countRule.length > 0 &&
                permission !== undefined &&
                (requests !== null || (rule.ok && !rule.codeOwners))
              ? MAY_REVIEW.has(permission)
              : null;
      const returned: ApprovalWait = { branch: base, mine, rules: [...ownerRule, ...countRule] };
      return returned;
    });
    const head = said.headRefOid ?? "";
    const state = said.state === "MERGED" ? "merged" : said.state === "OPEN" ? "open" : "closed";
    return {
      ok: true,
      login: me,
      state,
      head,
      target: base,
      merged:
        state === "merged"
          ? {
              sha: said.mergeCommit?.oid ?? "",
              by: said.mergedBy?.login ?? "",
              at: said.mergedAt ?? "",
            }
          : null,
      approved: unapproved === "",
      unapproved,
      approvers: others,
      changesRequested,
      mergeable: mergeabilityOf(said) ?? null,
      pipeline: rollupChecks(pull.value.rollup),
      comments: judgeComments(comments, me, resolved),
      ...(approval !== undefined && { approval }),
    };
  });
  return answer;
}

function reply(ref: MrRef, to: Pick<ForgeComment, "thread">, body: string, cwd: string) {
  const repo = mrPath(ref);
  const route =
    to.thread === null
      ? `repos/${repo}/issues/${ref.iid}/comments`
      : `repos/${repo}/pulls/${ref.iid}/comments/${to.thread}/replies`;
  return Effect.map(request(LOGIN, cwd, "POST", route, { body }), (posted) =>
    posted.ok
      ? { ok: true, reason: "" }
      : {
          ok: false,
          reason: `could not reply on ${mrWords(ref).label}: ${posted.reason}; inspect the thread before retrying, since the reply may have landed`,
        },
  );
}

const MergeMethod = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      viewerDefaultMergeMethod: Schema.Literals(["MERGE", "SQUASH", "REBASE"]),
      pullRequest: Schema.NullOr(Schema.Struct({ id: Schema.String, baseRefName: Schema.String })),
    }),
  ),
});
const MERGE_METHOD = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { viewerDefaultMergeMethod pullRequest(number: $number) { id baseRefName } } }`;
const MergeQueue = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      mergeQueue: Schema.NullOr(Schema.Struct({ id: Schema.String })),
    }),
  ),
});
const MERGE_QUEUE = `query($owner: String!, $name: String!, $branch: String!) { repository(owner: $owner, name: $name) { mergeQueue(branch: $branch) { id } } }`;
const MergedPull = Schema.Struct({
  state: Schema.String,
  baseRefName: optionalText,
  headRefOid: optionalText,
  mergeCommit: Schema.optionalKey(Schema.NullOr(Schema.Struct({ oid: Schema.String }))),
  mergedAt: optionalText,
  mergedBy: Schema.optionalKey(Schema.NullOr(Login)),
  mergeQueueEntry: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        headCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
      }),
    ),
  ),
  timelineItems: Schema.optionalKey(
    Schema.Struct({
      nodes: Schema.Array(Schema.Struct({ reason: optionalText })),
    }),
  ),
});
const MergedData = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(MergedPull) })),
});
const MERGED_PULL = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { state baseRefName headRefOid mergeCommit { oid } mergedAt mergedBy { login } mergeQueueEntry { headCommit { oid } } timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) { nodes { ... on RemovedFromMergeQueueEvent { reason } } } } } }`;
const ENQUEUE = `mutation($id: ID!, $head: GitObjectID!) { enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) { clientMutationId } }`;
const DEQUEUE = `mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) { clientMutationId } }`;
const Mutated = Schema.Struct({});
const QUEUE_POLL = Duration.seconds(30);
const QUEUE_BOUND = Duration.hours(2);
const QUEUE_READ_FAILURES = 10;
const QUEUE_DEQUEUE_FAILURES = 10;
type Merged = typeof MergedPull.Type;

// WARNING: a merge at the same head may or may not clear this failure.
const unmerged: (
  failed: Extract<Answered<unknown>, { ok: false }>,
  reason: string,
) => MergeAnswer = (failed, reason) => ({
  _tag:
    failed.transient === true ||
    (failed.status === 405 && Str.includes("Base branch was modified")(failed.reason))
      ? "Transient"
      : "Refused",
  reason,
});

const mergedPull = (pull: Merged, expectedTarget: string | undefined, ours = false) =>
  mergeReadback(
    expectedTarget,
    {
      target: pull.baseRefName ?? "",
      sha: pull.mergeCommit?.oid ?? "",
      head: pull.headRefOid ?? "",
      by: pull.mergedBy?.login ?? "",
      at: pull.mergedAt ?? "",
    },
    ours,
  );

const readMergedPull = (ref: MrRef, cwd: string) => {
  const [owner, name = ""] = Str.split(mrPath(ref), "/");
  return Effect.map(
    graphqlAs(MergedData, LOGIN, cwd, MERGED_PULL, {
      owner,
      name,
      number: Number(ref.iid),
    }),
    (said) => {
      const returned: Answered<Merged | null> = said.ok
        ? { ok: true, value: said.value.repository?.pullRequest ?? null }
        : said;
      return returned;
    },
  );
};

const targetChange: (
  expected: string | undefined,
  actual: string | null | undefined,
  where: string,
) => MergeAnswer | undefined = (expected, actual, where) => {
  if (expected === undefined || actual === expected) {
    return undefined;
  }
  return actual
    ? { _tag: "TargetMoved", target: actual }
    : { _tag: "Transient", reason: `GitHub did not report the target of ${where}` };
};

// WARNING: a merge still queued after two hours is dequeued, so nothing merges unwatched.
const mergeQueued: (
  ref: MrRef,
  id: string,
  head: string,
  cwd: string,
  expectedTarget?: string,
) => Effect.Effect<MergeAnswer, never, ForgeHttp> = Effect.fnUntraced(function* (
  ref: MrRef,
  id: string,
  head: string,
  cwd: string,
  expectedTarget?: string,
) {
  const where = mrWords(ref).label;
  const read = readMergedPull(ref, cwd);
  const moved: (pull: Merged) => MergeAnswer | undefined = (pull) =>
    (pull.headRefOid ?? "") === head
      ? undefined
      : { _tag: "HeadMoved", head: pull.headRefOid ?? "" };
  const beforeRead = yield* read;
  const before = beforeRead.ok ? beforeRead.value : null;
  if (before?.state === "MERGED") {
    return mergedPull(before, expectedTarget);
  }
  const movedBefore =
    targetChange(expectedTarget, before?.baseRefName, where) ??
    (before === null ? undefined : moved(before));
  if (movedBefore !== undefined) {
    return movedBefore;
  }
  if (before?.mergeQueueEntry?.headCommit?.oid !== head) {
    const enqueued = yield* graphqlAs(Mutated, LOGIN, cwd, ENQUEUE, {
      id,
      head,
    });
    if (!enqueued.ok) {
      const afterRead = yield* read;
      const after = afterRead.ok ? afterRead.value : null;
      if (after?.state === "MERGED") {
        return mergedPull(after, expectedTarget);
      }
      return (
        (after === null ? undefined : moved(after)) ??
        unmerged(enqueued, `GitHub refused to add ${where} to its merge queue: ${enqueued.reason}`)
      );
    }
  }
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(QUEUE_BOUND);
  let tookOut = false;
  let readFailures = 0;
  let dequeueFailures = 0;
  while (true) {
    yield* Effect.sleep(QUEUE_POLL);
    const polled = yield* read;
    if (!polled.ok) {
      readFailures += 1;
      if (readFailures >= QUEUE_READ_FAILURES) {
        return {
          _tag: "Transient",
          reason: `could not read ${where} from GitHub's merge queue: ${polled.reason}`,
        };
      }
      continue;
    }
    const pull = polled.value;
    if (pull === null) {
      readFailures += 1;
      if (readFailures >= QUEUE_READ_FAILURES) {
        return {
          _tag: "Transient",
          reason: `GitHub returned no pull request for ${where} while waiting on the merge queue`,
        };
      }
      continue;
    }
    readFailures = 0;
    if (pull.state === "MERGED") {
      return mergedPull(
        pull,
        expectedTarget,
        pull.headRefOid === head && QUEUE_MERGERS.has(pull.mergedBy?.login ?? ""),
      );
    }
    const movedNow = moved(pull);
    if (movedNow !== undefined) {
      return movedNow;
    }
    if (pull.mergeQueueEntry == null) {
      return {
        _tag: "Refused",
        ...(Str.toLowerCase(mrPath(ref)) === "cego/collie" && { integration: true }),
        reason: tookOut
          ? `${where} was still in the merge queue after 2 hours, so Collie took it out`
          : `GitHub's merge queue removed ${where} without merging it: ${pull.timelineItems?.nodes.at(-1)?.reason ?? "no reason given"}`,
      };
    }
    if ((yield* Clock.currentTimeMillis) >= deadline) {
      const dequeued = yield* graphqlAs(Mutated, LOGIN, cwd, DEQUEUE, { id });
      if (dequeued.ok) {
        tookOut = true;
        dequeueFailures = 0;
      } else {
        dequeueFailures += 1;
        if (dequeueFailures >= QUEUE_DEQUEUE_FAILURES) {
          return {
            _tag: "Transient",
            reason: `could not dequeue ${where} after 2 hours: ${dequeued.reason}`,
          };
        }
      }
    }
  }
});

function merge<R>(ref: MrRef, head: string, cwd: string, _run: Runner<R>, expectedTarget?: string) {
  const returned: Effect.Effect<MergeAnswer, never, ForgeHttp> = Effect.gen(function* () {
    const where = mrWords(ref).label;
    const repo = mrPath(ref);
    const [owner, name = ""] = Str.split(repo, "/");
    const method = yield* graphqlAs(MergeMethod, LOGIN, cwd, MERGE_METHOD, {
      owner,
      name,
      number: Number(ref.iid),
    });
    if (!method.ok) {
      return unmerged(method, `gh would not say how ${repo} merges: ${method.reason}`);
    }
    if (method.value.repository === null) {
      return { _tag: "Refused", reason: `gh would not say how ${repo} merges` };
    }
    const target = method.value.repository.pullRequest;
    const changed = targetChange(expectedTarget, target?.baseRefName, where);
    if (changed) {
      return changed;
    }
    if (target !== null) {
      const queue = yield* graphqlAs(MergeQueue, LOGIN, cwd, MERGE_QUEUE, {
        owner,
        name,
        branch: target.baseRefName,
      });
      if (!queue.ok) {
        return unmerged(
          queue,
          `gh would not say whether ${target.baseRefName} of ${repo} has a merge queue: ${queue.reason}`,
        );
      }
      if (queue.value.repository?.mergeQueue != null) {
        return yield* mergeQueued(ref, target.id, head, cwd, expectedTarget);
      }
    }
    if (Str.toLowerCase(repo) === "cego/collie") {
      const loaders = new Set(["src/store.ts", "src/run-records.ts"]);
      const diff = yield* changeDiff(ref, null, cwd);
      if (
        diff._tag !== "ChangeDiff" ||
        diff.head !== head ||
        diff.omitted !== null ||
        Arr.some(diff.files, (file) => loaders.has(file.path) || loaders.has(file.oldPath ?? ""))
      ) {
        return {
          _tag: "Refused",
          reason: `${where} needs the merge queue to prove migration order against the current target`,
        };
      }
    }
    const read = readMergedPull(ref, cwd);
    if (expectedTarget !== undefined) {
      const checked = yield* read;
      const moved = targetChange(
        expectedTarget,
        checked.ok ? checked.value?.baseRefName : undefined,
        where,
      );
      if (moved) {
        return moved;
      }
    }
    const merging = yield* request(LOGIN, cwd, "PUT", `repos/${repo}/pulls/${ref.iid}/merge`, {
      sha: head,
      merge_method: Str.toLowerCase(method.value.repository.viewerDefaultMergeMethod),
    });
    const readPull = yield* read;
    const pull = readPull.ok ? readPull.value : null;
    if (pull?.state === "MERGED") {
      return mergedPull(pull, expectedTarget, merging.ok && pull.headRefOid === head);
    }
    if (merging.ok) {
      return {
        _tag: "Transient",
        reason: `GitHub has not confirmed the merge of ${where}`,
        inFlight: true,
      };
    }
    const refusal = unmerged(merging, `GitHub refused to merge ${where}: ${merging.reason}`);
    if (pull === null) {
      return refusal;
    }
    if ((pull.headRefOid ?? "") !== head) {
      return { _tag: "HeadMoved", head: pull.headRefOid ?? "" };
    }
    return refusal;
  });
  return returned;
}

function retryJob(ref: MrRef, id: string, cwd: string) {
  const repo = mrPath({ project: ref.project, iid: "" });
  const run = runOf(id);
  return Effect.map(
    request(LOGIN, cwd, "POST", `repos/${repo}/actions/runs/${run}/rerun-failed-jobs`),
    (ran) =>
      ran.ok
        ? { ok: true, reason: "" }
        : {
            ok: false,
            reason: `could not rerun the failed jobs of run ${run} of ${mrWords(ref).label}: ${ran.reason}`,
          },
  );
}

const runOf = (id: string) => Str.split(id, "/")[0];

const AttemptJob = Schema.Struct({
  run_id: Schema.Finite,
  run_attempt: Schema.Finite,
  html_url: optionalText,
});
const AttemptJobs = Schema.Struct({
  jobs: Schema.Array(
    Schema.Struct({
      id: Schema.Finite,
      name: Schema.String,
      status: Schema.String,
      conclusion: optionalText,
    }),
  ),
});

const plainLog = (log: string) =>
  pipe(
    stripVTControlCharacters(log),
    Str.replaceAll(/^(?:[^\t\n]*\t[^\t\n]*\t)?\d{4}-\d\d-\d\dT[\d:.]+Z ?/gm, ""),
    Str.replaceAll(/##\[\w+\]/g, ""),
    Str.replaceAll("\r", ""),
  );

function failedAttempt(ref: MrRef, id: string, cwd: string) {
  return Effect.gen(function* () {
    const repo = mrPath({ project: ref.project, iid: "" });
    const attempt = yield* rest(
      AttemptJob,
      cwd,
      `repos/${repo}/actions/jobs/${Str.split(id, "/")[1]}`,
    );
    if (!attempt.ok) {
      return { url: null, tests: [], jobs: null };
    }
    const url = attempt.value.html_url ?? null;
    const route = `repos/${repo}/actions/runs/${attempt.value.run_id}/attempts/${attempt.value.run_attempt}/jobs`;
    const jobs: Array<(typeof AttemptJobs.Type)["jobs"][number]> = [];
    for (let page = 1; ; page++) {
      const listed = yield* rest(AttemptJobs, cwd, `${route}?per_page=100&page=${page}`);
      if (!listed.ok) {
        return { url, tests: [], jobs: null };
      }
      jobs.push(...listed.value.jobs);
      if (listed.value.jobs.length < 100) {
        break;
      }
    }
    const failed = Arr.filter(jobs, (one) => stateOf(one) === "failed");
    const logs = yield* Effect.forEach(failed, (one) =>
      requestText(LOGIN, cwd, `repos/${repo}/actions/jobs/${one.id}/logs`),
    );
    const named = Arr.map(logs, (log) => (log.ok ? failedTestsIn(plainLog(log.value)) : null));
    const tests = Arr.flatMap(named, (one) => one ?? []);
    return {
      url,
      tests: Arr.dedupeWith(tests, (a, b) => a.name === b.name && a.file === b.file),
      jobs: Arr.zipWith(failed, named, (one, tests) => ({ name: one.name, tests })),
    };
  });
}

const jobLog = (ref: MrRef, id: string) =>
  Result.getOrThrow(
    CommandLine.join([
      "gh",
      "run",
      "view",
      runOf(id),
      "--log-failed",
      "--repo",
      mrPath({ project: ref.project, iid: "" }),
    ]),
  );

const TEMPLATES = [
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
];

function template(cwd: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const candidate of TEMPLATES) {
      if (yield* fs.exists(path.join(cwd, candidate))) {
        return candidate;
      }
    }
    return null;
  });
}

const Deployment = Schema.Struct({
  id: Schema.Finite,
  sha: Schema.String,
  environment: Schema.String,
  production_environment: optionalFlag,
});
const Deployments = Schema.Array(Deployment);
const DEPLOYMENT_MAX_PAGES = 10;
const Statuses = Schema.Array(
  Schema.Struct({ state: Schema.String, log_url: optionalText, environment_url: optionalText }),
);
const Compare = Schema.Struct({ status: Schema.String });
const RunState = Schema.Struct({ status: Schema.String, conclusion: optionalText });

const isProduction = (name: string) =>
  /^(?:.+[-_/ ])?(?:prod|production)(?:[-_/ ].+)?$/i.test(name);
const isStaging = (name: string) => /^(?:.+[-_/ ])?(?:stage|staging)(?:[-_/ ].+)?$/i.test(name);

function tierOf(environment: string, production: boolean) {
  if (production || isProduction(environment)) {
    return "production";
  }
  if (isStaging(environment)) {
    return "staging";
  }
  return null;
}

const carriesCommit = (repo: string, mergedSha: string, sha: string, cwd: string) =>
  Effect.gen(function* () {
    if (sha === mergedSha) {
      return true;
    }
    const compared = yield* rest(Compare, cwd, `${repo}/compare/${mergedSha}...${sha}`);
    return (
      compared.ok && (compared.value.status === "identical" || compared.value.status === "ahead")
    );
  });

const EnvironmentPage = Schema.Struct({
  environments: Schema.Array(Schema.Struct({ name: Schema.String })),
});

function listEnvironments(repo: string, cwd: string) {
  return Effect.gen(function* () {
    const names = new Set<string>();
    let complete = true;
    for (let page = 1; ; page++) {
      const named = yield* rest(
        EnvironmentPage,
        cwd,
        `${repo}/environments?per_page=100&page=${page}`,
      );
      if (!named.ok) {
        complete = false;
        break;
      }
      for (const { name } of named.value.environments) {
        names.add(name);
      }
      if (named.value.environments.length < 100) {
        break;
      }
    }
    return { names, complete };
  });
}

function latestSuccessfulFor(
  repo: string,
  environment: string,
  cwd: string,
  strictStatuses = false,
) {
  return Effect.gen(function* () {
    let sawProduction = false;
    for (let page = 1; page <= DEPLOYMENT_MAX_PAGES; page++) {
      const listed = yield* rest(
        Deployments,
        cwd,
        `${repo}/deployments?environment=${encodeURIComponent(environment)}&per_page=${PAGE}&page=${page}`,
      );
      if (!listed.ok) {
        return listed;
      }
      for (const deployment of listed.value) {
        if (deployment.production_environment === true) {
          sawProduction = true;
        }
        const statuses = yield* rest(
          Statuses,
          cwd,
          `${repo}/deployments/${deployment.id}/statuses?per_page=1`,
        );
        if (!statuses.ok) {
          if (strictStatuses) {
            return statuses;
          }
          continue;
        }
        if (statuses.value[0]?.state === "success") {
          return { ok: true as const, deployment, sawProduction };
        }
      }
      if (listed.value.length < PAGE) {
        break;
      }
    }
    return {
      ok: true as const,
      deployment: null,
      sawProduction,
    };
  });
}

function settleUnclassified(
  repo: string,
  names: ReadonlySet<string>,
  checked: Set<string>,
  isLive: (env: string) => boolean,
  isTargetTier: (environment: string, production: boolean) => boolean,
  cwd: string,
) {
  return Effect.gen(function* () {
    let sawProduction = false;
    for (const name of names) {
      if (checked.has(name) || isLive(name) || isTargetTier(name, false)) {
        continue;
      }
      const listed = yield* rest(
        Deployments,
        cwd,
        `${repo}/deployments?environment=${encodeURIComponent(name)}&per_page=${PAGE}&page=1`,
      );
      if (!listed.ok) {
        continue;
      }
      if (Arr.some(listed.value, (deployment) => deployment.production_environment === true)) {
        sawProduction = true;
      }
      if (
        !Arr.some(listed.value, (deployment) =>
          isTargetTier(deployment.environment, deployment.production_environment === true),
        )
      ) {
        checked.add(name);
      }
    }
    return sawProduction;
  });
}

function liveTier(ref: MrRef, mergedSha: string, cwd: string) {
  return Effect.gen(function* () {
    if (mergedSha === "" || ref.project === null) {
      return null;
    }
    const repo = `repos/${mrPath(ref)}`;
    const { names } = yield* listEnvironments(repo, cwd);
    const live = new Map<string, { readonly sha: string; readonly tier: DeployTier }>();
    const checked = new Set<string>();
    for (const tier of ["production", "staging"] as const) {
      for (const name of names) {
        if (tierOf(name, false) !== tier) {
          continue;
        }
        const found = yield* latestSuccessfulFor(repo, name, cwd);
        if (!found.ok) {
          continue;
        }
        checked.add(name);
        if (found.deployment === null) {
          continue;
        }
        live.set(name, { sha: found.deployment.sha, tier });
        if (
          tier === "production" &&
          (yield* carriesCommit(repo, mergedSha, found.deployment.sha, cwd))
        ) {
          return "production";
        }
      }
    }
    let probed = false;
    for (let page = 1; page <= DEPLOYMENT_MAX_PAGES; page++) {
      const listed = yield* rest(
        Deployments,
        cwd,
        `${repo}/deployments?per_page=${PAGE}&page=${page}`,
      );
      if (!listed.ok) {
        return null;
      }
      for (const deployment of listed.value) {
        const tier = tierOf(deployment.environment, deployment.production_environment === true);
        if (tier === null) {
          checked.add(deployment.environment);
          continue;
        }
        if (checked.has(deployment.environment) || live.has(deployment.environment)) {
          continue;
        }
        const statuses = yield* rest(
          Statuses,
          cwd,
          `${repo}/deployments/${deployment.id}/statuses?per_page=1`,
        );
        if (statuses.ok && statuses.value[0]?.state === "success") {
          live.set(deployment.environment, { sha: deployment.sha, tier });
          if (
            tier === "production" &&
            (yield* carriesCommit(repo, mergedSha, deployment.sha, cwd))
          ) {
            return "production";
          }
        }
      }
      if (listed.value.length < PAGE) {
        break;
      }
      if (names.size > 0) {
        if (!probed) {
          probed = true;
          yield* settleUnclassified(
            repo,
            names,
            checked,
            (env) => live.has(env),
            (environment, production) => tierOf(environment, production) !== null,
            cwd,
          );
        }
        if (Arr.every([...names], (env) => checked.has(env) || live.has(env))) {
          break;
        }
      }
    }
    for (const one of live.values()) {
      if (one.tier === "staging" && (yield* carriesCommit(repo, mergedSha, one.sha, cwd))) {
        return "staging";
      }
    }
    return null;
  });
}

function deployed(ref: MrRef, tier: DeployTier, cwd: string) {
  const returned: Effect.Effect<DeployedRead, never, ForgeHttp> = Effect.gen(function* () {
    if (ref.project === null) {
      return { ok: false, reason: "no repository to read deployments of" };
    }
    const repo = `repos/${mrPath(ref)}`;
    let exhausted = false;
    for (let page = 1; page <= DEPLOYMENT_MAX_PAGES; page++) {
      const listed = yield* rest(
        Deployments,
        cwd,
        `${repo}/deployments?per_page=${PAGE}&page=${page}`,
      );
      if (!listed.ok) {
        return listed;
      }
      for (const deployment of listed.value) {
        if (tierOf(deployment.environment, deployment.production_environment === true) !== tier) {
          continue;
        }
        const latest = yield* rest(
          Statuses,
          cwd,
          `${repo}/deployments/${deployment.id}/statuses?per_page=1`,
        );
        if (!latest.ok) {
          return latest;
        }
        if (latest.value[0]?.state === "success") {
          return { ok: true, sha: deployment.sha };
        }
      }
      if (listed.value.length < PAGE) {
        exhausted = true;
        break;
      }
    }
    if (exhausted) {
      return { ok: true, sha: null };
    }
    const { names } = yield* listEnvironments(repo, cwd);
    const matching = Arr.filter([...names], (name) => tierOf(name, false) === tier);
    let newest: typeof Deployment.Type | null = null;
    for (const name of matching) {
      const found = yield* latestSuccessfulFor(repo, name, cwd, true);
      if (!found.ok) {
        return found;
      }
      if (found.deployment !== null && (newest === null || found.deployment.id > newest.id)) {
        newest = found.deployment;
      }
    }
    return { ok: true, sha: newest?.sha ?? null };
  });
  return returned;
}

function productionWait(ref: MrRef, mergedSha: string, cwd: string) {
  const returned: Effect.Effect<ProductionWaitRead, never, ForgeHttp> = Effect.gen(function* () {
    if (mergedSha === "" || ref.project === null) {
      return "unread";
    }
    const repo = `repos/${mrPath(ref)}`;
    const { names, complete } = yield* listEnvironments(repo, cwd);
    if (complete && names.size === 0) {
      return "none";
    }
    const named = Arr.some([...names], (name) => tierOf(name, false) === "production");
    let sawProduction = false;
    const checked = new Set<string>();
    for (const name of names) {
      if (tierOf(name, false) !== "production") {
        continue;
      }
      const found = yield* latestSuccessfulFor(repo, name, cwd);
      if (!found.ok) {
        continue;
      }
      checked.add(name);
      if (found.sawProduction) {
        sawProduction = true;
      }
      if (
        found.deployment !== null &&
        (yield* carriesCommit(repo, mergedSha, found.deployment.sha, cwd))
      ) {
        return "carries";
      }
    }
    if (!complete || names.size === 0 || Arr.some([...names], (name) => !checked.has(name))) {
      const live = new Set<string>();
      let probed = false;
      for (let page = 1; page <= DEPLOYMENT_MAX_PAGES; page++) {
        const listed = yield* rest(
          Deployments,
          cwd,
          `${repo}/deployments?per_page=${PAGE}&page=${page}`,
        );
        if (!listed.ok) {
          return named || sawProduction ? "listed" : "unread";
        }
        for (const deployment of listed.value) {
          if (names.size > 0 && !names.has(deployment.environment)) {
            continue;
          }
          if (checked.has(deployment.environment)) {
            continue;
          }
          if (names.size > 0 && deployment.production_environment === true) {
            sawProduction = true;
          }
          const tier = tierOf(deployment.environment, deployment.production_environment === true);
          if (tier !== "production") {
            checked.add(deployment.environment);
            continue;
          }
          if (live.has(deployment.environment)) {
            continue;
          }
          const statuses = yield* rest(
            Statuses,
            cwd,
            `${repo}/deployments/${deployment.id}/statuses?per_page=1`,
          );
          if (statuses.ok && statuses.value[0]?.state === "success") {
            live.add(deployment.environment);
            if (yield* carriesCommit(repo, mergedSha, deployment.sha, cwd)) {
              return "carries";
            }
          }
        }
        if (listed.value.length < PAGE) {
          break;
        }
        if (names.size > 0) {
          if (!probed) {
            probed = true;
            if (
              yield* settleUnclassified(
                repo,
                names,
                checked,
                (env) => live.has(env),
                (environment, production) => tierOf(environment, production) === "production",
                cwd,
              )
            ) {
              sawProduction = true;
            }
          }
          if (Arr.every([...names], (env) => checked.has(env) || live.has(env))) {
            break;
          }
        }
      }
    }
    const production = named || sawProduction;
    if (complete && !production) {
      return "none";
    }
    return production ? "listed" : "unread";
  });
  return returned;
}

const LatestRelease = Schema.Struct({ tag_name: Schema.String });

function releasedIn(ref: MrRef, mergedSha: string, cwd: string) {
  const returned: Effect.Effect<ReleasedRead, never, ForgeHttp> = Effect.gen(function* () {
    if (mergedSha === "" || ref.project === null) {
      return { ok: false, reason: "no merged commit to look for" };
    }
    const repo = `repos/${mrPath(ref)}`;
    const latest = yield* rest(LatestRelease, cwd, `${repo}/releases/latest`);
    if (!latest.ok) {
      return latest.status === 404 ? { ok: true, tag: null } : latest;
    }
    const tag = latest.value.tag_name;
    const compared = yield* rest(
      Compare,
      cwd,
      `${repo}/compare/${mergedSha}...${encodeURIComponent(tag)}`,
    );
    if (!compared.ok) {
      return compared;
    }
    const carries = compared.value.status === "identical" || compared.value.status === "ahead";
    return { ok: true, tag: carries ? tag : null };
  });
  return returned;
}

function stagingEnvironments<R>(
  ref: MrRef,
  commit: string | null,
  cwd: string,
  _run: Runner<R>,
  jobs?: ReadonlyArray<string>,
) {
  const returned: Effect.Effect<StagingRead, never, ForgeHttp> = Effect.gen(function* () {
    if (ref.project === null) {
      return { ok: false, reason: "no repository to read deployments of" };
    }
    const repo = `repos/${mrPath(ref)}`;
    const unread = (reason: string) => ({
      ok: false as const,
      reason: `GitHub could not read ${ref.project}'s stage environments: ${reason}`,
    });
    const selected = new Set<number>();
    if (jobs !== undefined && commit !== null) {
      for (const job of jobs) {
        for (let page = 1; ; page++) {
          const checks = yield* rest(
            CheckRuns,
            cwd,
            `${repo}/commits/${commit}/check-runs?check_name=${encodeURIComponent(job)}&filter=all&per_page=100&page=${page}`,
          );
          if (!checks.ok) {
            return unread(checks.reason);
          }
          for (const check of checks.value.check_runs) {
            selected.add(check.id);
          }
          if (checks.value.check_runs.length < 100) {
            break;
          }
        }
      }
    }
    const names: Array<string> = [];
    for (let page = 1; ; page++) {
      const named = yield* rest(
        EnvironmentPage,
        cwd,
        `${repo}/environments?per_page=100&page=${page}`,
      );
      if (!named.ok) {
        return unread(named.reason);
      }
      for (const { name } of named.value.environments) {
        if (isStaging(name)) {
          names.push(name);
        }
      }
      if (named.value.environments.length < 100) {
        break;
      }
    }
    const environments: Array<StagingEnvironment> = [];
    for (const name of names) {
      let live: string | null = null;
      let hasCommit = false;
      let url: string | undefined;
      for (
        let page = 1;
        page <= DEPLOYMENT_MAX_PAGES && (live === null || (commit !== null && !hasCommit));
        page++
      ) {
        const listed = yield* rest(
          Deployments,
          cwd,
          `${repo}/deployments?environment=${encodeURIComponent(name)}&per_page=${PAGE}&page=${page}`,
        );
        if (!listed.ok) {
          return unread(listed.reason);
        }
        for (const deployment of listed.value) {
          if (live !== null && (commit === null || hasCommit)) {
            break;
          }
          const candidate = deployment.sha === commit;
          if (live !== null && (!candidate || hasCommit)) {
            continue;
          }
          const latest = yield* rest(
            Statuses,
            cwd,
            `${repo}/deployments/${deployment.id}/statuses?per_page=1`,
          );
          if (!latest.ok) {
            return unread(latest.reason);
          }
          if (live === null && latest.value[0]?.state === "success") {
            live = deployment.sha;
            url = latest.value[0].environment_url || undefined;
          }
          const link =
            /^https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/\d+\/job\/(\d+)(?:[/?#]|$)/.exec(
              latest.value[0]?.log_url ?? "",
            );
          if (
            candidate &&
            (jobs === undefined ||
              (link !== null &&
                Option.getOrUndefined(
                  Option.map(Option.fromNullishOr(link[1]), (present) => Str.toLowerCase(present)),
                ) === Str.toLowerCase(mrPath(ref)) &&
                selected.has(Number(link[2]))))
          ) {
            hasCommit = true;
          }
        }
        if (listed.value.length < PAGE) {
          break;
        }
      }
      environments.push(url ? { name, live, hasCommit, url } : { name, live, hasCommit });
    }
    return { ok: true, environments };
  });
  return returned;
}

function runStatus(url: string, cwd: string) {
  return Effect.gen(function* () {
    const m =
      /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/actions\/runs\/(\d+)(?:[/?#]\S*)?$/.exec(
        Str.trim(url),
      );
    if (!m) {
      return null;
    }
    const said = yield* rest(RunState, cwd, `repos/${m[1]}/actions/runs/${m[2]}`);
    return said.ok ? (said.value.conclusion ?? said.value.status) : null;
  });
}

const RunJob = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
  conclusion: optionalText,
  html_url: optionalText,
});
const RunJobs = Schema.Struct({ jobs: Schema.Array(RunJob) });
const RunIdentity = Schema.Struct({
  status: Schema.String,
  conclusion: optionalText,
  head_branch: optionalText,
  head_sha: Schema.String,
});
const WorkflowRuns = Schema.Struct({
  workflow_runs: Schema.Array(Schema.Struct({ html_url: Schema.String })),
});

function tagPipeline(ref: MrRef, tag: string, cwd: string) {
  const returned: Effect.Effect<TagPipelineRead, never, ForgeHttp> = Effect.gen(function* () {
    if (ref.project === null) {
      return { ok: false, reason: "no repository to read runs of" };
    }
    const runs = yield* rest(
      WorkflowRuns,
      cwd,
      `repos/${mrPath(ref)}/actions/runs?branch=${encodeURIComponent(tag)}&per_page=1`,
    );
    if (!runs.ok) {
      return runs;
    }
    return { ok: true, url: runs.value.workflow_runs[0]?.html_url ?? null };
  });
  return returned;
}

function pipeline(url: string, cwd: string) {
  const returned: Effect.Effect<PipelineRead, never, ForgeHttp> = Effect.gen(function* () {
    const m =
      /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/actions\/runs\/(\d+)(?:[/?#]\S*)?$/.exec(
        Str.trim(url),
      );
    if (!m) {
      return { ok: false, reason: `${url} is not a GitHub Actions run` };
    }
    const route = `repos/${m[1]}/actions/runs/${m[2]}`;
    const status = yield* rest(RunIdentity, cwd, route);
    if (!status.ok) {
      return status;
    }
    const jobs: Array<typeof RunJob.Type> = [];
    for (let page = 1; ; page++) {
      const listed = yield* rest(RunJobs, cwd, `${route}/jobs?per_page=100&page=${page}`);
      if (!listed.ok) {
        return listed;
      }
      jobs.push(...listed.value.jobs);
      if (listed.value.jobs.length < 100) {
        break;
      }
    }
    return {
      ok: true,
      succeeded: status.value.conclusion === "success",
      project: `${HOST}/${m[1]}`,
      ref: status.value.head_branch ?? "",
      sha: status.value.head_sha,
      jobs: Arr.map(jobs, (one) => ({
        name: one.name,
        state:
          one.status === "waiting"
            ? "manual"
            : one.status === "completed"
              ? (CONCLUSIONS.get(one.conclusion ?? "") ?? "failed")
              : one.status === "in_progress"
                ? "running"
                : "pending",
        url: one.html_url ?? null,
      })),
    };
  });
  return returned;
}

function clone<R>(project: string, into: string, cwd: string, run: Runner<R>) {
  return Effect.gen(function* () {
    if ((yield* run("gh", ["auth", "status", "--hostname", HOST], cwd)).code !== 0) {
      return {
        ok: false,
        reason: `gh is not logged in to ${HOST}: log in with \`gh auth login --hostname ${HOST}\``,
      };
    }
    const repo = mrPath({ project, iid: "" });
    const cloned = yield* run("gh", ["repo", "clone", repo, into, "--", "--quiet"], cwd);
    return cloned.code === 0
      ? { ok: true, reason: "" }
      : { ok: false, reason: whatItSaid(cloned) || "gh repo clone failed" };
  });
}

const PullSnapshot = Schema.Struct({
  head: Schema.Struct({ sha: Schema.String }),
  base: Schema.Struct({ sha: Schema.String }),
  changed_files: Schema.Finite,
});

const Compared = Schema.Struct({
  merge_base_commit: Schema.Struct({ sha: Schema.String }),
  total_commits: Schema.Finite,
  commits: Schema.Array(Schema.Struct({ sha: Schema.String })),
  files: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        filename: Schema.String,
        previous_filename: Schema.optionalKey(Schema.NullOr(Schema.String)),
        status: Schema.String,
        changes: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
        patch: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

// WARNING: GitHub cuts a comparison's file list here and says nothing of the rest.
const COMPARE_FILES = 300;

const statusOf = (status: string) =>
  status === "added" || status === "copied"
    ? "added"
    : status === "removed"
      ? "deleted"
      : status === "renamed"
        ? "renamed"
        : "modified";

const ThreadComments = Schema.Struct({
  pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: optionalText }),
  nodes: Schema.Array(
    Schema.Struct({
      databaseId: Schema.NullOr(Schema.Finite),
      body: Schema.String,
      createdAt: Schema.String,
      author: Schema.NullOr(Login),
      originalCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
    }),
  ),
});
const MoreComments = Schema.Struct({
  node: Schema.NullOr(Schema.Struct({ comments: ThreadComments })),
});
const COMMENT_FIELDS = `pageInfo { hasNextPage endCursor } nodes { databaseId body createdAt author { login } originalCommit { oid } }`;
const MORE_COMMENTS = `query($thread: ID!, $after: String) { node(id: $thread) { ... on PullRequestReviewThread { comments(first: ${PAGE}, after: $after) { ${COMMENT_FIELDS} } } } }`;
const ChangeThreadsData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      viewerPermission: optionalText,
      pullRequest: Schema.NullOr(
        Schema.Struct({
          locked: Schema.Boolean,
          reviewThreads: Schema.Struct({
            pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: optionalText }),
            nodes: Schema.Array(
              Schema.Struct({
                id: Schema.String,
                isResolved: Schema.Boolean,
                viewerCanReply: Schema.Boolean,
                viewerCanResolve: Schema.Boolean,
                viewerCanUnresolve: Schema.Boolean,
                path: Schema.String,
                diffSide: Schema.Literals(["LEFT", "RIGHT"]),
                originalLine: Schema.NullOr(Schema.Finite),
                originalStartLine: Schema.NullOr(Schema.Finite),
                comments: ThreadComments,
              }),
            ),
          }),
        }),
      ),
    }),
  ),
});
const CHANGE_THREADS = `query($owner: String!, $name: String!, $number: Int!, $after: String) { repository(owner: $owner, name: $name) { viewerPermission pullRequest(number: $number) { locked reviewThreads(first: ${PAGE}, after: $after) { pageInfo { hasNextPage endCursor } nodes { id isResolved viewerCanReply viewerCanResolve viewerCanUnresolve path diffSide originalLine originalStartLine comments(first: ${PAGE}) { ${COMMENT_FIELDS} } } } } } }`;
const REPLY_THREAD = `mutation($thread: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) { comment { id } } }`;
const RESOLVE_THREAD = `mutation($thread: ID!) { thread: resolveReviewThread(input: { threadId: $thread }) { thread { id isResolved } } }`;
const REOPEN_THREAD = `mutation($thread: ID!) { thread: unresolveReviewThread(input: { threadId: $thread }) { thread { id isResolved } } }`;
const WRITERS = new Set(["WRITE", "MAINTAIN", "ADMIN"]);

function changeThreads(ref: MrRef, cwd: string) {
  const returned: Effect.Effect<ChangeThreadsRead, never, ForgeHttp> = Effect.gen(function* () {
    const where = mrWords(ref).label;
    if (ref.project === null) {
      return unavailable(`${where} names no GitHub project`);
    }
    yield* recheckLogin(LOGIN, cwd);
    const [owner, name = ""] = Str.split(mrPath(ref), "/");
    const threads: Array<ChangeThread> = [];
    let after: string | null = null;
    for (;;) {
      const page: Answered<typeof ChangeThreadsData.Type> = yield* graphqlAs(
        ChangeThreadsData,
        LOGIN,
        cwd,
        CHANGE_THREADS,
        { owner, name, number: Number(ref.iid), after },
      );
      if (!page.ok) {
        return unavailable(`could not read ${where}'s threads: ${page.reason}`, page.transient);
      }
      const permission = page.value.repository?.viewerPermission ?? null;
      const pull = page.value.repository?.pullRequest ?? null;
      if (pull === null) {
        return unavailable(`GitHub has no ${where}`);
      }
      for (const one of pull.reviewThreads.nodes) {
        const comments = [...one.comments.nodes];
        let more: typeof ThreadComments.Type.pageInfo = one.comments.pageInfo;
        // WARNING: a write's key may sit on any reply, so every reply is read before a key is called absent.
        while (more.hasNextPage && more.endCursor) {
          const page: Answered<typeof MoreComments.Type> = yield* graphqlAs(
            MoreComments,
            LOGIN,
            cwd,
            MORE_COMMENTS,
            { thread: one.id, after: more.endCursor },
          );
          const read = page.ok ? page.value.node?.comments : undefined;
          if (read === undefined) {
            return unavailable(
              `could not read every reply on a thread of ${where}${page.ok ? "" : `: ${page.reason}`}`,
              !page.ok && page.transient,
            );
          }
          comments.push(...read.nodes);
          more = read.pageInfo;
        }
        const first = comments[0];
        threads.push({
          id: one.id,
          revision: first?.originalCommit?.oid ?? null,
          path: one.path,
          oldPath: null,
          side: one.diffSide === "LEFT" ? "old" : "new",
          line: one.originalStartLine ?? one.originalLine,
          end: one.originalLine,
          resolvable: true,
          resolved: one.isResolved,
          canReply: one.viewerCanReply,
          canResolve: one.isResolved ? one.viewerCanUnresolve : one.viewerCanResolve,
          notes: Arr.map(comments, (comment) =>
            threadNote(
              String(comment.databaseId ?? ""),
              comment.author?.login ?? "ghost",
              comment.createdAt,
              comment.body,
            ),
          ),
        });
      }
      const next: { readonly hasNextPage: boolean; readonly endCursor?: string | null } =
        pull.reviewThreads.pageInfo;
      if (!next.hasNextPage || !next.endCursor) {
        // WARNING: GitHub names the viewer's role, not the token's scopes; a narrower token is refused by the write itself.
        const canStart = permission !== null && (!pull.locked || WRITERS.has(permission));
        return { _tag: "ChangeThreads", canStart, threads } as const;
      }
      after = next.endCursor;
    }
  });
  return returned;
}

const sideOf = (line: DiffLine) =>
  line.side === "old" ? { side: "LEFT", line: line.old } : { side: "RIGHT", line: line.new };

const sendThread = (ref: MrRef, write: ThreadWrite, cwd: string) =>
  Effect.gen(function* () {
    yield* recheckLogin(LOGIN, cwd);
    if (write._tag === "StartThread") {
      const to = sideOf(write.to);
      const from = sideOf(write.from);
      const comment = {
        body: markedBody(write.body, write.key),
        commit_id: write.head,
        path: write.path,
        side: to.side,
        line: to.line,
      };
      const ranged = from.side !== to.side || from.line !== to.line;
      const posted = yield* request(
        LOGIN,
        cwd,
        "POST",
        `repos/${mrPath(ref)}/pulls/${ref.iid}/comments`,
        ranged ? { ...comment, start_side: from.side, start_line: from.line } : comment,
      );
      return posted.ok ? ({ ok: true, value: null } as const) : posted;
    }
    const sent =
      write._tag === "ReplyThread"
        ? yield* graphqlAs(Schema.Unknown, LOGIN, cwd, REPLY_THREAD, {
            thread: write.thread,
            body: markedBody(write.body, write.key),
          })
        : yield* graphqlAs(
            Schema.Unknown,
            LOGIN,
            cwd,
            write.resolved ? RESOLVE_THREAD : REOPEN_THREAD,
            {
              thread: write.thread,
            },
          );
    return sent.ok ? ({ ok: true, value: write.thread } as const) : sent;
  });

function changeDiff(ref: MrRef, head: string | null, cwd: string) {
  const returned: Effect.Effect<ChangeDiffRead, never, ForgeHttp> = Effect.gen(function* () {
    const where = mrWords(ref).label;
    if (ref.project === null) {
      return unavailable(`${where} names no GitHub project`);
    }
    if (head !== null && !REVISION.test(head)) {
      return unavailable(`${head} is not a commit of ${where}`);
    }
    const repo = mrPath(ref);
    yield* recheckLogin(LOGIN, cwd);
    const pull = yield* rest(PullSnapshot, cwd, `repos/${repo}/pulls/${ref.iid}`);
    if (!pull.ok) {
      return unavailable(`could not read ${where}: ${pull.reason}`, pull.transient);
    }
    const wanted = head ?? pull.value.head.sha;
    const start = pull.value.base.sha;
    const read = yield* rest(Compared, cwd, `repos/${repo}/compare/${start}...${wanted}`);
    if (!read.ok) {
      return unavailable(
        `could not compare ${where} at ${shortSha(wanted)}: ${read.reason}`,
        read.transient,
      );
    }
    const compared = read.value;
    const whole = compared.commits.length === compared.total_commits;
    const last = whole ? Arr.last(compared.commits) : Option.none();
    if (Option.isSome(last) && !pipe(last.value.sha, Str.startsWith(wanted))) {
      return unavailable(
        `GitHub's comparison ends at ${shortSha(last.value.sha)}, not at ${shortSha(wanted)}`,
      );
    }
    if (Option.isNone(last) && wanted.length < 40) {
      return unavailable(
        `GitHub lists ${compared.commits.length} of ${where}'s ${compared.total_commits} commits, so it cannot pin ${wanted}`,
      );
    }
    const listed = compared.files ?? [];
    if (
      head === null &&
      listed.length < COMPARE_FILES &&
      listed.length !== pull.value.changed_files
    ) {
      return unavailable(
        `GitHub's comparison shows ${listed.length} file${listed.length === 1 ? "" : "s"} where ${where} shows ${pull.value.changed_files}, so it is not that pull request's diff`,
      );
    }
    const files = Arr.map(listed, (one) => {
      const status = statusOf(one.status);
      const changes = one.changes ?? 0;
      const patch = one.patch ?? null;
      const omitted =
        patch !== null || (status === "renamed" && changes === 0)
          ? null
          : changes === 0
            ? "GitHub gave no patch for this file: it is binary or empty"
            : "GitHub gave no patch for this file: it is too large";
      return changeFileOf({
        path: one.filename,
        oldPath: status === "renamed" ? (one.previous_filename ?? one.filename) : one.filename,
        status,
        binary: false,
        hunks: patch ?? "",
        omitted,
      });
    });
    const diff: ChangeDiff = {
      _tag: "ChangeDiff",
      base: compared.merge_base_commit.sha,
      start,
      head: Option.match(last, { onNone: () => wanted, onSome: (one) => one.sha }),
      files,
      omitted:
        listed.length >= COMPARE_FILES
          ? `GitHub lists at most ${COMPARE_FILES} files of a comparison; ${where} changes ${pull.value.changed_files}`
          : null,
    };
    return diff;
  });
  return returned;
}

export const github: Forge = {
  name: "github",
  reviewChanges: (ref, previous, head, cwd) =>
    ref.project === null
      ? Effect.succeed({ ok: false, reason: `${mrWords(ref).label} names no GitHub project` })
      : reviewChanges(LOGIN, ref.project, ref, previous, head, cwd),
  issues: (project, cwd, _run, which) => listIssues(LOGIN, project, cwd, which),
  requests: (project, cwd) => listRequests(LOGIN, project, cwd),
  fileIssue: (project, title, body, cwd) => createIssue(LOGIN, project, title, body, cwd),
  commentIssue: (project, number, body, cwd) => commentIssue(LOGIN, project, number, body, cwd),
  clone,
  credentials: (_project, into, run) =>
    keepCredentialHelper(into, HOST, "!gh auth git-credential", run),
  display: "GitHub",
  cli: "gh",
  noun: "pull request",
  webUrl: (project) => `https://${project}`,
  forBranch,
  fromBranch,
  protects,
  job,
  baseJob,
  targetJob,
  retryJob,
  failedAttempt,
  startPipeline: () =>
    Effect.succeed({ _tag: "Unneeded", why: "GitHub's Actions run on every push" } as const),
  jobLog,
  template,
  create: (options, cwd, run) =>
    Effect.gen(function* () {
      const made = yield* run(
        "gh",
        [
          "pr",
          "create",
          "--repo",
          mrPath({ project: options.project, iid: "" }),
          "--head",
          options.branch,
          "--assignee",
          options.assignee,
          ...(options.onto ? ["--base", options.onto] : []),
          "--title",
          options.title,
          "--body",
          options.body,
        ],
        cwd,
      );
      const url = /https?:\/\/[^\s]+\/pull\/\d+/.exec(made.stdout)?.[0];
      return made.code === 0 && url !== undefined
        ? { ok: true as const, url }
        : {
            ok: false as const,
            reason: whatItSaid(made) || "gh did not return a pull request URL",
          };
    }),
  ready,
  login,
  details,
  changeDiff,
  changeThreads,
  writeThread: (ref, write, cwd) =>
    writeThread(
      {
        where: mrWords(ref).label,
        display: "GitHub",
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
  runStatus,
  pipeline,
  tagPipeline,
  readReview,
  reply,
  merge,
  approve: (ref, head, cwd) =>
    ref.project === null
      ? Effect.succeed({ ok: false, message: `${mrWords(ref).label} names no GitHub project` })
      : approveReview(LOGIN, ref.project, ref, head, cwd),
  descends: (ref, previous, head, cwd) =>
    ref.project === null
      ? Effect.succeed({ ok: false, reason: `${mrWords(ref).label} names no GitHub project` })
      : descendsFrom(LOGIN, ref.project, previous, head, cwd),
  approvedAt: (ref, login, head, cwd) =>
    ref.project === null
      ? Effect.succeed({ ok: false, reason: `${mrWords(ref).label} names no GitHub project` })
      : approvedAt(LOGIN, ref.project, ref, login, head, cwd),
  findNote: (ref, signature, cwd) =>
    ref.project === null
      ? Effect.succeed({ ok: false, reason: `${mrWords(ref).label} names no GitHub project` })
      : findReviewNote(LOGIN, ref.project, ref, signature, cwd),
  post: (ref, body, cwd) =>
    ref.project === null
      ? Effect.succeed({ ok: false, message: `${mrWords(ref).label} names no GitHub project` })
      : postReview(LOGIN, ref.project, ref, body, cwd),
  description: (ref, cwd) =>
    Effect.map(
      requestAs(
        Schema.Struct({ body: Schema.NullOr(Schema.String) }),
        LOGIN,
        cwd,
        `repos/${mrPath(ref)}/pulls/${ref.iid}`,
      ),
      (read) => (read.ok ? { ok: true, value: read.value.body ?? "" } : read),
    ),
  replaceDescription: (ref, body, cwd) =>
    Effect.map(
      request(LOGIN, cwd, "PATCH", `repos/${mrPath(ref)}/pulls/${ref.iid}`, { body }),
      (replaced) =>
        replaced.ok
          ? { ok: true, message: `replaced the description of ${mrWords(ref).label}` }
          : {
              ok: false,
              message: `could not replace the description of ${mrWords(ref).label}: ${replaced.reason}`,
            },
    ),
  retarget: (ref, onto, cwd) =>
    Effect.map(
      request(LOGIN, cwd, "PATCH", `repos/${mrPath(ref)}/pulls/${ref.iid}`, { base: onto }),
      (retargeted) =>
        retargeted.ok
          ? { ok: true, message: `retargeted ${mrWords(ref).label} to ${onto}` }
          : {
              ok: false,
              message: `could not retarget ${mrWords(ref).label} to ${onto}: ${retargeted.reason}`,
            },
    ),
  defaultBranch: (ref, cwd) =>
    Effect.map(
      rest(DefaultBranch, cwd, `repos/${mrPath({ project: ref.project, iid: "" })}`),
      (read) => (read.ok ? { ok: true, value: read.value.default_branch } : read),
    ),
  reviewRequests: (_host, login, cwd) => reviewRequests(login, cwd),
  mine: (project, cwd) =>
    project === null ? Effect.succeed([]) : myMergeRequests(LOGIN, project, cwd),
  open: (ref, cwd, run) => run("gh", ["pr", "view", ref.iid, "--repo", mrPath(ref), "--web"], cwd),
  review: (ref) => {
    const gh = (verb: string, ...rest: ReadonlyArray<string>) =>
      Result.getOrThrow(
        CommandLine.join(["gh", "pr", verb, ref.iid, "--repo", mrPath(ref), ...rest]),
      );
    return {
      diff: gh("diff"),
      view: gh("view", "--comments"),
      checkout: gh("checkout"),
    };
  },
};
