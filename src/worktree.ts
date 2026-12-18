// WARNING: keyed by branch: git allows one checkout per checked-out branch, so Runs on one branch share one.
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { Clock, DateTime, Duration, Effect, FileSystem, Option, Path, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { isSettled } from "./herdr";
import type { Herdr, AgentInfo } from "./herdr";
import type { CheckoutKind } from "./definitions";
import {
  diffTargetOf,
  ontoOf,
  planRunOf,
  repositoryOf,
  sharedOf,
  workSourceOf,
} from "./strategies";
import { runningChecks } from "./check-processes";
import { defaultBase, linearIssueOf } from "./inputs";
import {
  branchTargetHead,
  fetchedBranchRef,
  fetchStartBranch,
  projectFromRemote,
  forgeHere,
  projectHere,
  shell,
  whatItSaid,
} from "./mr";
import type { Runner } from "./mr";
import { mrWords, parseMrTarget, readMrRef, readMrUrl } from "./board-model";
import { FORGES, forgeOf, forgeOfHost } from "./forge/forge";
import { withLock } from "./lock";
import { worktreesDirectory } from "./config";
import { withoutCredentials } from "./automode";
import type { AgentEntry } from "./registry";
import type { WorktreeRecord } from "./run";
// WARNING: type-only: a value import would cycle through the host.
import type { RunFacts } from "./runs";
import { slugify } from "./template";
import { changeBranch } from "./plan";
import { unlistedServers } from "./compaction";
import type { CompactionPorts } from "./compaction";
import { COMPACTION_PORTS } from "./compactors";
import { endAgent, endedLine, runLog } from "./agent-end";
import { readLaunches } from "./launches";
import { installDependencies } from "./dependencies";
import { epochMs } from "./time";
import { stringifyJson } from "./json";

// WARNING: decided by the Workflow's checkout declaration, never its name: a fork would inherit its parent's directory.
export function mutates(checkout: CheckoutKind) {
  return checkout !== "none";
}

// WARNING: a roaming checkout is detached and binds no branch: git allows one checkout per branch.
export function roams(checkout: CheckoutKind) {
  return checkout === "roaming";
}

const ROAMING_DIRS = ["roaming", "roaming-2", "roaming-3"];

const remoteRepository = (value: string) =>
  /^(?:https?:\/\/|ssh:\/\/|[^@\s]+@)/.test(value) && projectFromRemote(value) !== null;

// WARNING: hashed, not slugged: a clipped slug would make two destinations share one lock.
export const destinationLock = (stateDir: string, at: string) =>
  `${stateDir}/worktree-${Bun.hash(at).toString(16)}.lock`;

export const isDestinationLock = (name: string) => /^worktree-[0-9a-f]+\.lock$/.test(name);

export interface BranchAsk {
  cwd: string;
  name: string;
  inputs: Record<string, string>;
  strategies?: Record<string, string> | undefined;
  // WARNING: only a target a human gave names a branch to build: an inferred one is the caller's own checkout.
  sources?: Record<string, string> | undefined;
  explicit?: string | null | undefined;
  taskBranch?: string | null | undefined;
  change?: string | undefined;
  stackedOn?: string | undefined;
  // WARNING: the target a merge request the Run was given merges into, where the Run names no onto.
  target?: string | null | undefined;
  login?: string | null | undefined;
  githubLogin?: string | null | undefined;
  gitlabHost?: string | undefined;
  fetches?: boolean | undefined;
  run?: Runner<ChildProcessSpawner.ChildProcessSpawner>;
}

export interface CheckoutAsk extends BranchAsk {
  branchBase?: string | undefined;
  workflow: string;
  checkout: CheckoutKind;
  workspaceId?: string | null;
  workspaceLabel?: string | null;
  stateDir: string;
  recordedBy?: RecordedBy;
  claimed?: (worktree: WorktreeRecord) => Effect.Effect<void>;
  starting?: { readonly run: string; readonly cwd: string };
}

export interface Recorded {
  readonly run: string;
  readonly worktree: WorktreeRecord | null;
  readonly live: Effect.Effect<string | null>;
  readonly release: Effect.Effect<string | null>;
}

export type RecordedBy = (at: string) => Effect.Effect<Recorded | null>;

export type BranchSource =
  | "explicit"
  | "from target"
  | "from the reviewed branch"
  | "from the merge request"
  | "from the task"
  | "from plan"
  | "from the work"
  | "from the run name";

export interface BranchPlan {
  branch: string;
  task: string;
  base: string;
  refused: string | null;
  source: BranchSource | null;
}

export const BRANCH_INPUT = "branch";

// WARNING: optional, not a new strategy: inference never supplies it, and a Run without it still starts.
export function branchListed(checkout: CheckoutKind, inputs: Record<string, string>) {
  const returned: Record<string, string> =
    mutates(checkout) && !roams(checkout) ? { ...inputs, [BRANCH_INPUT]: "optional" } : inputs;
  return returned;
}

export const TASK_INPUT = "task";

const SLUG_MAX = 40;

// WARNING: a review or named merge request whose branch cannot be established is refused, never given a new branch.
export const branchFor = Effect.fn("worktree.branchFor")(function* (opts: BranchAsk) {
  const run = opts.run ?? shell;
  const refuse: (why: string) => BranchPlan = (why) => ({
    branch: "",
    task: "",
    base: "",
    refused: why,
    source: null,
  });
  const asked = yield* branchName(opts, run);
  if (asked.refused !== null) {
    return refuse(asked.refused);
  }
  let plan = asked.branch;
  if (asked.generated) {
    const identity = yield* whoami(opts, run);
    if (!identity.ok) {
      return refuse(identity.reason);
    }
    const { forge, who } = identity;
    if (who === null) {
      const variable = LOGIN_ENV[forge.name];
      return refuse(
        `no ${forge.display} login to name a branch under: ${variable} is unset and ${forge.cli} could not say who you are. Log in with \`${forge.cli} auth login\`, or set ${variable}.`,
      );
    }
    plan = `${who}/${asked.branch}`;
  }
  const branch = changeBranch(plan, opts.change);
  if (asked.generated) {
    // WARNING: validated now: an illegal ref would fail at worktree add, after the Run had started.
    const legal = yield* run("git", ["check-ref-format", `refs/heads/${branch}`], opts.cwd);
    if (legal.code !== 0) {
      return refuse(`${branch} is not a branch name git will accept`);
    }
  }
  const fetches = opts.fetches !== false;
  const base =
    opts.stackedOn === undefined
      ? yield* baseFor(branch, opts.cwd, run, {
          reviewed: asked.reviewed,
          fetches,
          onto: ontoOf(opts) ?? opts.target ?? null,
        })
      : yield* stackedBase(branch, changeBranch(plan, opts.stackedOn), opts.cwd, run, fetches);
  if (base.refused !== undefined) {
    return refuse(base.refused);
  }
  return {
    branch,
    task: changeBranch(asked.branch, opts.change),
    base: base.base,
    refused: null,
    source: asked.source,
  } satisfies BranchPlan;
});

// WARNING: never the OS user or the assignee: a wrong login puts a branch under someone else's name.
const whoami = Effect.fn("worktree.whoami")(function* (
  opts: BranchAsk,
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
) {
  const here = yield* forgeHere(opts.cwd, run, opts.gitlabHost);
  if (!here.ok) {
    return here;
  }
  const { forge } = here;
  const named = Option.getOrUndefined(
    Option.map(
      Option.fromNullishOr(forge.name === "github" ? opts.githubLogin : opts.login),
      (present_) => Str.trim(present_),
    ),
  );
  return { ...here, who: named ? named : yield* forge.login(opts.cwd, run, here.project) };
});

const LOGIN_ENV = { gitlab: "GITLAB_USER_LOGIN", github: "GITHUB_ACTOR" } as const;

interface Named {
  refused: string | null;
  branch: string;
  reviewed: boolean;
  generated: boolean;
  source: BranchSource | null;
}

const refusedName: (why: string) => Named = (why) => ({
  refused: why,
  branch: "",
  reviewed: false,
  generated: false,
  source: null,
});

const verbatim: (branch: string, source: BranchSource, reviewed?: boolean) => Named = (
  branch: string,
  source: BranchSource,
  reviewed = false,
) => ({
  refused: null,
  branch,
  reviewed,
  generated: false,
  source,
});

const branchName = Effect.fn("worktree.branchName")(function* (
  opts: BranchAsk,
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
) {
  const path = yield* Path.Path;
  const explicit = Option.getOrUndefined(
    Option.map(Option.fromNullishOr(opts.explicit), (present__) => Str.trim(present__)),
  );
  if (explicit) {
    return verbatim(explicit, "explicit");
  }
  const shared = sharedOf(opts);
  if (shared) {
    return verbatim(shared, "explicit", true);
  }
  // WARNING: reviewed means the branch already holds the work, so it is cut from that work.
  const work = workSourceOf(opts);
  if (work?.kind === "review") {
    const reviewed = yield* reviewedBranch(opts.cwd, diffTargetOf(opts)?.value ?? "", run);
    if (reviewed.refused !== undefined) {
      return refusedName(reviewed.refused);
    }
    return verbatim(reviewed.branch, "from the reviewed branch", reviewed.reviewed);
  }
  const mr =
    work !== null && said(opts, work.name) ? yield* mrNamedBy(work.value, opts.cwd, run) : null;
  if (mr) {
    const named = yield* reviewedBranch(opts.cwd, mrWords(mr).target, run);
    if (!named.context) {
      if (named.refused !== undefined) {
        return refusedName(named.refused);
      }
      return verbatim(named.branch, "from the merge request", true);
    }
  }
  const target = diffTargetOf(opts);
  const fromTarget = target && said(opts, target.name) ? targetBranch(target.value) : null;
  if (fromTarget) {
    return verbatim(fromTarget, "from target");
  }
  const task = Option.getOrUndefined(
    Option.map(Option.fromNullishOr(opts.inputs[TASK_INPUT]), (present___) => Str.trim(present___)),
  );
  if (task) {
    return generated(task, "from the task");
  }
  const taskBranch = Option.getOrUndefined(
    Option.map(Option.fromNullishOr(opts.taskBranch), (present____) => Str.trim(present____)),
  );
  if (taskBranch) {
    return verbatim(taskBranch, "from the task", true);
  }
  // WARNING: a plan's directory name, never a Run's own plan directory, which always reads plan.
  const ownPlan = work !== null && planRunOf(work.value) !== null;
  if (work?.kind === "plan-dir" && !ownPlan && said(opts, work.name)) {
    return generated(path.basename(work.value), "from plan", work.value);
  }
  // WARNING: the whole described work, never the 24-character label: a truncated name must not become a branch.
  const described = work !== null && !ownPlan && said(opts, work.name);
  // WARNING: an issue's URL names the same work as its id; slugging the URL would name the branch after linear.app.
  const issue = work?.kind === "linear" ? linearIssueOf(work.value) : null;
  if (described) {
    return generated(issue ?? work.value, "from the work");
  }
  // WARNING: a Run naming no work gets no name: two sharing one would share a branch, checkout and stash.
  return generated(opts.name, "from the run name", `${opts.name}\n${work?.value ?? ""}`);
});

function generated(from: string, source: BranchSource, distinctBy = from) {
  const returned: Named = {
    refused: null,
    branch: taskSlug(from, distinctBy),
    reviewed: false,
    generated: true,
    source,
  };
  return returned;
}

// WARNING: a digest of the whole text, since slugs drop letters and the branch keys the worktree.
function taskSlug(from: string, distinctBy: string) {
  const derived = slugify(from, SLUG_MAX);
  if (letters(from) === letters(derived)) {
    return derived;
  }
  return `${derived}-${pipe_(Bun.hash(distinctBy).toString(36), Str.slice(0, 6))}`;
}

function letters(text: string) {
  return pipe_(Str.toLowerCase(text), Str.replaceAll(/[^\p{L}\p{N}]+/gu, ""));
}

// WARNING: a reviewed branch is cut from its own remote tip, never the default; refused if neither remote nor local has it.
const baseFor = Effect.fn("worktree.baseFor")(function* (
  branch: string,
  cwd: string,
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
  opts: { reviewed: boolean; fetches: boolean; onto: string | null },
) {
  const exists = (ref: string) => run("git", ["rev-parse", "--verify", ref], cwd);
  if ((yield* exists(`origin/${branch}`)).code === 0) {
    return { base: `origin/${branch}` };
  }
  if (opts.reviewed) {
    if ((yield* exists(`refs/heads/${branch}`)).code === 0) {
      return { base: branch };
    }
    if (opts.fetches) {
      yield* run("git", ["fetch", "origin", branch], cwd);
    }
    if ((yield* exists(`origin/${branch}`)).code === 0) {
      return { base: `origin/${branch}` };
    }
    return { refused: `${branch} is not on the remote, so there is no reviewed work to fix` };
  }
  if (opts.onto !== null && opts.fetches) {
    const fetched = yield* fetchStartBranch(run, cwd, opts.onto);
    return fetched.code === 0
      ? { base: fetched.ref }
      : { refused: `could not fetch ${opts.onto} from origin: ${whatItSaid(fetched)}` };
  }
  return { base: yield* defaultStart(cwd, run, opts.onto) };
});

const stackedBase = Effect.fn("worktree.stackedBase")(function* (
  branch: string,
  blocker: string,
  cwd: string,
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
  fetches: boolean,
) {
  const exists = (ref: string) => run("git", ["rev-parse", "--verify", ref], cwd);
  if ((yield* exists(`origin/${branch}`)).code === 0) {
    return { base: `origin/${branch}` };
  }
  if (fetches) {
    yield* run("git", ["fetch", "origin", blocker], cwd);
  }
  if ((yield* exists(`origin/${blocker}`)).code === 0) {
    return { base: `origin/${blocker}` };
  }
  if ((yield* exists(`refs/heads/${blocker}`)).code === 0) {
    return { base: blocker };
  }
  return { refused: `${blocker}, the branch ${branch} is stacked on, is neither pushed nor here` };
});

export const defaultStart = Effect.fn("worktree.defaultStart")(function* (
  cwd: string,
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
  onto: string | null = null,
) {
  const head = onto ?? (yield* defaultBase(run, cwd)) ?? "master";
  const tracked = (yield* run("git", ["rev-parse", "--verify", `origin/${head}`], cwd)).code === 0;
  if (onto !== null) {
    const fetched = fetchedBranchRef(onto);
    const newer =
      (yield* run("git", ["rev-parse", "--verify", fetched], cwd)).code === 0 &&
      !(
        tracked &&
        (yield* run("git", ["merge-base", "--is-ancestor", fetched, `origin/${head}`], cwd))
          .code === 0
      );
    if (newer) {
      return fetched;
    }
  }
  return tracked ? `origin/${head}` : head;
});

// WARNING: only these provenances are a human's word; anything inferred describes the surroundings, never the branch.
const SAID = new Set(["explicit", "typed", "asked"]);

function said(opts: BranchAsk, name: string) {
  return SAID.has(opts.sources?.[name] ?? "");
}

// WARNING: HEAD and a sha are refs a human may review, but not branches to build.
function targetBranch(target: string) {
  const head = branchTargetHead(target) ?? "";
  if (head === "" || head === "HEAD" || /^[0-9a-f]{7,40}$/.test(head)) {
    const returned: string | null = null;
    return returned;
  }
  const returned: string | null = head;
  return returned;
}

const OUTSIDE_URL = /[\s<>"{}|\\^`[\]]+/;
const PROSE_EDGES = /^[('"]+|[)'".,;:!?]+$/g;

const mrUrlsIn = (text: string) =>
  Arr.flatMap(Str.split(text, OUTSIDE_URL), (word) => {
    const said = pipe_(word, Str.replaceAll(PROSE_EDGES, ""));
    const ref = readMrUrl(said);
    if (Str.split(said, "://").length > 2) {
      return [ref, ref];
    }
    return ref === null ? [] : [ref];
  });

// WARNING: a bare !42 in prose is not read: #1 and issue numbers make it a guess.
const mrNamedBy = Effect.fn("worktree.mrNamedBy")(function* (
  text: string,
  cwd: string,
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
) {
  const urls = mrUrlsIn(text);
  if (urls.length > 0) {
    return urls.length === 1 ? urls[0]! : null;
  }
  const whole = /\s/.test(Str.trim(text)) ? null : readMrRef(text, { project: null });
  if (whole?.project === null) {
    return { ...whole, project: yield* projectHere(cwd, run) };
  }
  return whole;
});

const reviewedBranch = Effect.fn("worktree.reviewedBranch")(function* (
  cwd: string,
  target: string,
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
) {
  const mr = parseMrTarget(target);
  if (mr) {
    // WARNING: a merge request of another project cannot be fixed from this checkout: herdr worktree only makes this repository's.
    const words = mrWords(mr);
    const named = mr.project === null ? `${words.sign}${mr.iid}` : words.label;
    if (mr.project) {
      const here = yield* projectHere(cwd, run);
      if (here === null) {
        return { refused: `${cwd} has no remote, so ${named} may not be its own`, context: true };
      }
      if (mr.project !== here) {
        return {
          refused: `${named} is in ${mr.project}, and this is a checkout of ${here}`,
          context: true,
        };
      }
    }
    const panel = yield* forgeOf(mr).details(mr, cwd, run);
    if (panel._tag !== "Details") {
      return { refused: panel.reason };
    }
    const context = panel.state === "merged" || panel.state === "closed";
    if (panel.fork === true) {
      return {
        refused: `${named} comes from a fork, so its branch is not in this checkout`,
        context,
      };
    }
    const source = Str.trim(panel.sourceBranch);
    return source
      ? { branch: source, reviewed: true, context }
      : { refused: `${named} names no source branch`, context };
  }
  const head = branchTargetHead(target);
  if (head !== null) {
    if (head === "") {
      return { refused: `${target} names no branch to work on` };
    }
    return (yield* isBranch(head, cwd, run))
      ? { branch: head, reviewed: true }
      : { refused: `${head} is not a branch, so there is nothing to fix on it` };
  }
  if (target === "") {
    return { refused: "the review names no target, so no branch holds its work" };
  }
  if (Str.trim(target) !== "worktree") {
    return { refused: `${target} is not a target Collie can find a branch for` };
  }
  const at = yield* run("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  const branch = Str.trim(at.stdout);
  if (at.code !== 0 || branch === "" || branch === "HEAD") {
    return { refused: `${cwd} is not on a branch to fix` };
  }
  return { branch, reviewed: false };
});

// WARNING: the work's branch is where it was placed or its diff target names, never the caller's HEAD.
export const workOf = Effect.fn("worktree.workOf")(function* (
  opts: BranchAsk & { readonly branch: string | null },
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
) {
  const listing = yield* gitWorktrees(run, opts.cwd);
  if (listing === null) {
    return null;
  }
  const reviewed =
    opts.branch === null && diffTargetOf(opts) != null
      ? yield* reviewedBranch(opts.cwd, diffTargetOf(opts)?.value ?? "", run)
      : null;
  if (reviewed !== null && !("branch" in reviewed)) {
    return null;
  }
  const branch = opts.branch ?? reviewed?.branch ?? null;
  if (branch === null || branch === "" || branch === "HEAD") {
    return null;
  }
  const origin = yield* run("git", ["rev-parse", "--abbrev-ref", "origin/HEAD"], opts.cwd);
  const base =
    origin.code === 0 ? pipe_(Str.trim(origin.stdout), Str.replace(/^origin\//, "")) : "";
  if (base === "" ? branch === "main" || branch === "master" : branch === base) {
    return null;
  }
  return `${listing.repo}#${branch}`;
});

const isBranch = Effect.fn("worktree.isBranch")(function* (
  ref: string,
  cwd: string,
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
) {
  for (const full of [`refs/heads/${ref}`, `refs/remotes/origin/${ref}`]) {
    if ((yield* run("git", ["rev-parse", "--verify", "--quiet", full], cwd)).code === 0) {
      return true;
    }
  }
  return false;
});

// WARNING: nested, not flattened: feature/foo flattened would collide with a branch named feature-foo.
const branchPath = (branch: string) => Str.split(branch, "/");

interface Listed {
  path: string;
  branch: string | null;
  prunable?: boolean;
}

const gitWorktrees = Effect.fn("worktree.gitWorktrees")(function* (
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
  cwd: string,
) {
  const listed = yield* run("git", ["worktree", "list", "--porcelain"], cwd);
  if (listed.code !== 0) {
    return null;
  }
  const checkouts: Array<Listed> = [];
  for (const block of Str.split(listed.stdout, /\n\s*\n/)) {
    const at = Option.getOrUndefined(
      Option.flatMap(Option.fromNullishOr(/^worktree (.+)$/m.exec(block)), (present_____) =>
        Option.map(Option.fromNullishOr(present_____[1]), (present______) =>
          Str.trim(present______),
        ),
      ),
    );
    if (at === undefined) {
      continue;
    }
    const ref = Option.getOrUndefined(
      Option.flatMap(Option.fromNullishOr(/^branch (.+)$/m.exec(block)), (present_______) =>
        Option.map(Option.fromNullishOr(present_______[1]), (present________) =>
          Str.trim(present________),
        ),
      ),
    );
    const prunable = /^prunable(?:\s|$)/m.test(block);
    checkouts.push({
      path: at,
      branch:
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(ref), (present_________) =>
            pipe_(present_________, Str.replace(/^refs\/heads\//, "")),
          ),
        ) ?? null,
      ...(prunable && { prunable: true }),
    });
  }
  // WARNING: git lists the main worktree first, the one repository command that survives removing a checkout.
  const repo = checkouts[0]?.path;
  return repo === undefined ? null : { repo, checkouts };
});

const liveCheckout = (
  checkout: Listed,
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
  repo: string,
) =>
  Effect.gen(function* () {
    if (checkout.prunable === true) {
      return false;
    }
    const fs = yield* FileSystem.FileSystem;
    if (yield* fs.exists(checkout.path).pipe(Effect.orElseSucceed(() => true))) {
      return true;
    }
    // WARNING: a synthetic test checkout may not exist on disk while real git marks a missing worktree prunable or fails rev-parse inside it.
    const real = yield* run("git", ["rev-parse", "--git-dir"], repo).pipe(
      Effect.map((res) => res.code === 0 && Str.trim(res.stdout) !== ""),
      Effect.orElseSucceed(() => false),
    );
    return !real;
  });

// WARNING: a checkout's basename is its branch or nothing, never the repository's name.
export const repositoryName = Effect.fn("worktree.repositoryName")(function* (
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
  cwd: string,
) {
  const path = yield* Path.Path;
  const listing = yield* gitWorktrees(run, cwd);
  return listing === null ? null : path.basename(listing.repo);
});

// WARNING: reuses the checkout a branch already has: git allows one worktree per checked-out branch.
const gitCheckout = Effect.fn("worktree.gitCheckout")(function* (opts: {
  cwd: string;
  branch: string;
  base?: string | undefined;
  worktrees: string;
  stateDir: string;
  recordedBy?: RecordedBy | undefined;
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>;
}) {
  const path = yield* Path.Path;
  const { run, branch } = opts;
  const listing = yield* gitWorktrees(run, opts.cwd);
  if (!listing) {
    return { refused: `${opts.cwd} is not a git checkout` };
  }
  // WARNING: git lists a checkout before it is filled, so even a listed slot waits for the lock.
  const first = path.join(opts.worktrees, path.basename(listing.repo), ...branchPath(branch));
  return yield* withLock(
    destinationLock(opts.stateDir, first),
    Effect.succeed({ refused: `${first} is being checked out by another Run starting now` }),
    cutBranchCheckout({ ...opts, repo: listing.repo, first }),
    Duration.minutes(2),
  );
});

const freeSlot = Effect.fn("worktree.freeSlot")(function* (opts: {
  repo: string;
  first: string;
  listing: { readonly checkouts: ReadonlyArray<{ readonly path: string }> };
  recordedBy?: RecordedBy | undefined;
}) {
  const passed: Array<string> = [];
  for (const slot of [opts.first, `${opts.first}-2`, `${opts.first}-3`]) {
    // WARNING: git lists a checkout whose directory is gone and refuses to add another there.
    const taken =
      (yield* occupant(slot)) ??
      (Arr.some(opts.listing.checkouts, (checkout) => checkout.path === slot)
        ? { owner: opts.repo }
        : null);
    if (taken === null) {
      return { at: slot, passed };
    }
    const recorded = opts.recordedBy === undefined ? null : yield* opts.recordedBy(slot);
    passed.push(`${slot} is ${occupiedAs(taken.owner, recorded)}`);
  }
  return { at: null, refused: `${Arr.join(passed, "; ")}; free one of them and retry` };
});

const cutBranchCheckout = Effect.fn("worktree.cutBranchCheckout")(function* (opts: {
  repo: string;
  first: string;
  branch: string;
  base?: string | undefined;
  recordedBy?: RecordedBy | undefined;
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>;
}) {
  const { run, branch } = opts;
  let listing = yield* gitWorktrees(run, opts.repo);
  if (!listing) {
    return { refused: `${opts.repo} is not a git checkout` };
  }
  const existing = Option.getOrUndefined(
    Arr.findFirst(listing.checkouts, (checkout) => checkout.branch === branch),
  );
  if (existing) {
    if (yield* liveCheckout(existing, run, opts.repo)) {
      return { path: existing.path, created: false, passed: [] };
    }
    // WARNING: git still registers a vanished/moved worktree as owning the branch until pruned.
    yield* run("git", ["worktree", "prune"], opts.repo);
    listing = (yield* gitWorktrees(run, opts.repo)) ?? listing;
    const afterPrune = Option.getOrUndefined(
      Arr.findFirst(listing.checkouts, (checkout) => checkout.branch === branch),
    );
    if (afterPrune && (yield* liveCheckout(afterPrune, run, opts.repo))) {
      return { path: afterPrune.path, created: false, passed: [] };
    }
  }

  const slot = yield* freeSlot({ ...opts, listing });
  if (slot.at === null) {
    return { refused: slot.refused };
  }
  const { at, passed } = slot;

  const known =
    (yield* run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], opts.repo))
      .code === 0;
  let start = "";
  if (!known) {
    const base = opts.base || "HEAD";
    const resolved = yield* run(
      "git",
      ["rev-parse", "--verify", "--quiet", `${base}^{commit}`],
      opts.repo,
    );
    if (resolved.code !== 0) {
      return { refused: `${base} is not a commit` };
    }
    start = Str.trim(resolved.stdout);
    // WARNING: git branch, not worktree add -b: -b fails the same whether or not it made the branch.
    const made = yield* run("git", ["branch", branch, start], opts.repo);
    if (made.code !== 0) {
      return { refused: whatItSaid(made) || `git would not make ${branch}` };
    }
    const remoteBase = opts.base;
    if (remoteBase !== undefined && pipe_(remoteBase, Str.startsWith("origin/"))) {
      yield* run("git", ["branch", "--set-upstream-to", remoteBase, branch], opts.repo);
    }
  }
  const added = yield* run("git", ["worktree", "add", at, branch], opts.repo);
  if (added.code !== 0) {
    // WARNING: deleted only while still where it was made, so nobody else's branch goes with it.
    if (!known) {
      yield* run("git", ["update-ref", "-d", `refs/heads/${branch}`, start], opts.repo);
    }
    return { refused: whatItSaid(added) || `git would not add a worktree at ${at}` };
  }
  return { path: at, created: true, passed };
});

const newOnOrigin = Effect.fn("worktree.newOnOrigin")(function* (branch: string, cwd: string) {
  const local = yield* shell(
    "git",
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    cwd,
  );
  if (local.code === 0) {
    return null;
  }
  // WARNING: ls-remote exits 2 for a missing ref; any other failure says nothing.
  const remote = yield* shell(
    "git",
    ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`],
    cwd,
  );
  if (remote.code !== 2) {
    return null;
  }
  const url = yield* shell("git", ["remote", "get-url", "origin"], cwd);
  return url.code === 0 && Str.trim(url.stdout) !== ""
    ? withoutCredentials(Str.trim(url.stdout))
    : null;
});

// WARNING: git writes the .git file once, at worktree add: its time tells this checkout from a later one at the same path.
const madeAt = Effect.fn("worktree.madeAt")(function* (worktreePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stat = yield* Effect.result(fs.stat(path.join(worktreePath, ".git")));
  if (stat._tag === "Failure") {
    return null;
  }
  const mtime = stat.success.mtime;
  return Option.isSome(mtime) ? mtime.value.getTime() : null;
});

// WARNING: fails closed: an owner that cannot be read is null, never assumed, since unknown and nobody must not decide alike.
const occupant = Effect.fn("worktree.occupant")(function* (at: string) {
  const fs = yield* FileSystem.FileSystem;
  // WARNING: a dangling symlink holds the path, though exists follows it and says no.
  const there =
    Option.isSome(yield* fs.readLink(at).pipe(Effect.option)) ||
    (yield* fs.exists(at).pipe(Effect.orElseSucceed(() => true)));
  if (!there) {
    return null;
  }
  const marker = yield* fs.readFileString(`${at}/.git`).pipe(Effect.orElseSucceed(() => ""));
  return { owner: /gitdir:\s*(.+?)\/\.git\/worktrees\//.exec(marker)?.[1] ?? null };
});

const occupiedAs = (owner: string | null, recorded: Recorded | null) =>
  `${
    owner === null
      ? "a checkout that does not say which repository it belongs to"
      : `a checkout of ${owner}`
  }${recorded === null ? "" : `, recorded by Run ${recorded.run}`}`;

export const isTheOneMade = Effect.fn("worktree.isTheOneMade")(function* (
  at: string,
  record: WorktreeRecord | null,
) {
  if (record === null || !record.created_by_collie || record.made_at === null) {
    return false;
  }
  return (yield* madeAt(at)) === record.made_at;
});

const wouldLose = Effect.fn("worktree.wouldLose")(function* (
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
  at: string,
) {
  const dirty = yield* run("git", ["status", "--porcelain"], at);
  if (dirty.code !== 0) {
    return { unread: "could not read the working tree" };
  }
  if (Str.trim(dirty.stdout) !== "") {
    return { lost: "uncommitted changes" };
  }
  const only = yield* run("git", ["rev-list", "HEAD", "--not", "--branches", "--remotes"], at);
  if (only.code !== 0) {
    return { unread: "could not read what is unpushed" };
  }
  const count = commits(only);
  return count === 0
    ? null
    : { lost: `${count} commit${count === 1 ? "" : "s"} on no branch or remote` };
});

// WARNING: one roaming checkout per repository: two Runs in one working tree share an index and a stash.
const roamingCheckout = Effect.fn("worktree.roamingCheckout")(function* (opts: {
  cwd: string;
  worktrees: string;
  stateDir: string;
  recordedBy?: RecordedBy | undefined;
  claimed?: ((worktree: WorktreeRecord) => Effect.Effect<void>) | undefined;
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>;
}) {
  const path = yield* Path.Path;
  const { run } = opts;
  const listing = yield* gitWorktrees(run, opts.cwd);
  if (!listing) {
    return { refused: `${opts.cwd} is not a git checkout` };
  }

  const slots = Arr.map(ROAMING_DIRS, (dir) =>
    path.join(opts.worktrees, path.basename(listing.repo), dir),
  );
  const at = slots[0]!;
  // WARNING: the look and the claim are one step under the lock, or two starts both find the same slot free.
  return yield* withLock(
    destinationLock(opts.stateDir, at),
    Effect.succeed({ refused: `${at} is being claimed by another Run starting now` }),
    Effect.gen(function* () {
      const made = yield* claimRoaming({
        ...opts,
        slots,
        repo: listing.repo,
      });
      if (made.refused !== undefined) {
        return made;
      }
      const worktree = {
        path: made.path,
        branch: "",
        managed_by: "git",
        workspace_id: null,
        created_by_collie: true,
        created_branch: false,
        created_on: null,
        made_at: yield* madeAt(made.path),
        root_tab_id: null,
        root_pane_id: null,
      } satisfies WorktreeRecord;
      if (opts.claimed !== undefined) {
        yield* opts.claimed(worktree);
      }
      return { ...made, worktree };
    }),
  );
});

const claimRoaming = Effect.fn("worktree.claimRoaming")(function* (opts: {
  slots: ReadonlyArray<string>;
  repo: string;
  recordedBy?: RecordedBy | undefined;
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>;
}) {
  const { run } = opts;
  const listing = yield* gitWorktrees(run, opts.repo);
  if (listing === null) {
    return { refused: `could not list the worktrees of ${opts.repo}` };
  }
  const listed = new Set(Arr.map(listing.checkouts, (checkout) => checkout.path));
  const seen: Array<{
    at: string;
    taken: { owner: string | null } | null;
    recorded: Recorded | null;
  }> = [];
  for (const at of opts.slots) {
    const taken = yield* occupant(at);
    const recorded =
      taken === null || opts.recordedBy === undefined ? null : yield* opts.recordedBy(at);
    if (taken !== null && recorded !== null && taken.owner === opts.repo && listed.has(at)) {
      const live = yield* recorded.live;
      if (live !== null) {
        return { refused: `${at} is ${occupiedAs(taken.owner, recorded)}: ${live}` };
      }
    }
    seen.push({ at, taken, recorded });
  }

  // WARNING: a checkout's memory of the remote can be a week stale, so fetch before judging the base.
  const fetched = yield* run("git", ["fetch", "--quiet", "origin"], opts.repo);
  if (
    fetched.code !== 0 &&
    (yield* run("git", ["remote", "get-url", "origin"], opts.repo)).code === 0
  ) {
    return { refused: `could not fetch origin: ${whatItSaid(fetched) || "git fetch failed"}` };
  }
  const base = yield* defaultStart(opts.repo, run);

  // WARNING: Collie never stashes, commits, resets or deletes a slot.
  const passed: Array<{ at: string; kept: string }> = [];
  for (const { at, taken, recorded } of seen) {
    if (taken === null) {
      const added = yield* run("git", ["worktree", "add", "--detach", at, base], opts.repo);
      if (added.code !== 0) {
        return { refused: whatItSaid(added) || `git would not add a worktree at ${at}` };
      }
      return { path: at, base, passed };
    }
    const held = occupiedAs(taken.owner, recorded);
    const pass = (why: string) => passed.push({ at, kept: `${held}, kept: ${why}` });
    if (taken.owner !== null && taken.owner !== opts.repo) {
      pass("another clone's");
    } else if (recorded === null) {
      pass("recorded by no Run");
    } else if (taken.owner === null || !listed.has(at)) {
      pass("not one git lists");
    } else if (!(yield* isTheOneMade(at, recorded.worktree))) {
      pass("not the checkout that Run made");
    } else {
      // WARNING: the fetch can prune the only ref a commit was on, so check again after it.
      const before = yield* wouldLose(run, at);
      if (before !== null && "unread" in before) {
        return { refused: `${at} is ${held}: ${before.unread}` };
      }
      if (before !== null) {
        pass(before.lost);
        continue;
      }
      const released = yield* recorded.release;
      if (released !== null) {
        return { refused: `${at} is ${held}: ${released}` };
      }
      // WARNING: check again once agents are closed: one could have written until then; past release a slot is refused, never passed over.
      const after = yield* wouldLose(run, at);
      if (after !== null) {
        return {
          refused: `${at} is ${held}${"lost" in after ? `, kept: ${after.lost}` : `: ${after.unread}`}`,
        };
      }
      const moved = yield* run(
        "git",
        ["checkout", "--quiet", "--no-overwrite-ignore", "--detach", base],
        at,
      );
      if (moved.code !== 0) {
        return {
          refused: `${at} is ${held}: ${whatItSaid(moved) || `git would not move it to ${base}`}`,
        };
      }
      return { path: at, base, from: recorded.run, passed };
    }
  }
  return {
    refused: Arr.join(
      Arr.map(passed, (one) => `${one.at} is ${one.kept}`),
      "; ",
    ),
  };
});

export interface Checkout {
  cwd: string;
  workspaceId: string | null;
  workspaceLabel: string | null;
  worktree: WorktreeRecord | null;
  note: string;
  refused: string | null;
  branch: string | null;
  task: string | null;
  branchSource: BranchSource | null;
}

const whyNotWorkIn = Effect.fn("worktree.whyNotWorkIn")(function* (
  herdr: Herdr,
  cwd: string,
  branch: string,
  base: { readonly ref: string; readonly in: string },
) {
  const status = yield* shell("git", ["status", "--porcelain"], cwd);
  if (status.code !== 0) {
    return "git could not read it";
  }
  if (Str.trim(status.stdout) !== "") {
    return "it has uncommitted changes";
  }
  const head = yield* shell("git", ["rev-parse", "HEAD"], cwd);
  if (head.code !== 0) {
    return "git could not read it";
  }
  const hasOrigin = (yield* shell("git", ["remote", "get-url", "origin"], base.in)).code === 0;
  const remote = hasOrigin
    ? yield* shell("git", ["ls-remote", "--exit-code", "origin", `refs/heads/${branch}`], base.in)
    : null;
  if (remote !== null && remote.code !== 0 && remote.code !== 2) {
    return `origin would not say where ${branch} is`;
  }
  const wanted =
    remote?.code === 0
      ? { at: Str.split(remote.stdout, "\t")[0], name: `${branch}'s head on origin` }
      : {
          at: Str.trim(
            (yield* shell("git", ["rev-parse", `${base.ref}^{commit}`], base.in)).stdout,
          ),
          name: base.ref,
        };
  if (Str.trim(head.stdout) !== wanted.at) {
    return `it is not at ${wanted.name}`;
  }
  const agents = yield* Effect.result(herdr.agentList());
  if (agents._tag === "Failure") {
    return "core would not say which agents work in it";
  }
  for (const agent of agents.success) {
    if (isSettled(agent.status)) {
      continue;
    }
    if (worksIn(agent, cwd)) {
      return `agent ${agent.name} is ${agent.status} in it`;
    }
  }
  return null;
});

const withDependencies = Effect.fn("worktree.withDependencies")(function* (checkout: Checkout) {
  const installed = yield* installDependencies(shell, checkout.cwd);
  if (installed.refused !== undefined) {
    return { ...checkout, refused: installed.refused };
  }
  if (installed.ran === null) {
    return checkout;
  }
  return {
    ...checkout,
    note: Arr.join(
      [checkout.note, `brought its dependencies to its head with ${installed.ran}`],
      "; ",
    ),
  };
});

// WARNING: a mutating Run never falls back to its launch directory: two Runs in one checkout share an index and a stash.
export const checkoutFor = Effect.fn("worktree.checkoutFor")(function* (
  herdr: Herdr,
  opts: CheckoutAsk,
) {
  const here: Checkout = {
    cwd: opts.cwd,
    workspaceId: opts.workspaceId ?? null,
    workspaceLabel: opts.workspaceLabel ?? null,
    worktree: null,
    note: "",
    refused: null,
    branch: null,
    task: null,
    branchSource: null,
  };
  if (!mutates(opts.checkout)) {
    return here;
  }

  if (roams(opts.checkout)) {
    const repository = repositoryOf(opts)?.value ?? "";
    let from = repository || opts.cwd;
    const project = remoteRepository(repository)
      ? (Option.getOrUndefined(
          Option.map(
            Option.fromNullishOr(projectFromRemote(repository)),
            (present___________) => Str.split(present___________, "/-/")[0],
          ),
        ) ?? null)
      : null;
    if (project !== null) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      from = path.join(opts.stateDir, "renovate-repositories", Bun.hash(repository).toString(16));
      const host = Str.split(project, "/")[0];
      const forge = forgeOfHost(host, opts.gitlabHost);
      if (forge === null) {
        return { ...here, refused: `${host} is neither GitHub nor GitLab` };
      }
      if (!(yield* fs.exists(path.join(from, ".git")))) {
        yield* fs.makeDirectory(path.dirname(from), { recursive: true });
        const cloned = yield* FORGES[forge].clone(project, from, opts.stateDir, shell);
        if (!cloned.ok) {
          return { ...here, refused: `could not clone ${repository}: ${cloned.reason}` };
        }
      }
      const kept = yield* FORGES[forge].credentials(project, from, shell);
      if (!kept.ok) {
        return { ...here, refused: `could not keep credentials for ${repository}: ${kept.reason}` };
      }
    }
    const made = yield* roamingCheckout({
      cwd: from,
      worktrees: yield* worktreesDirectory(herdr.env),
      stateDir: opts.stateDir,
      recordedBy: opts.recordedBy,
      claimed: opts.claimed,
      run: shell,
    });
    if (made.refused !== undefined) {
      return { ...here, refused: `no worktree for ${from}: ${made.refused}` };
    }
    const { worktree } = made;
    return yield* withDependencies({
      ...here,
      cwd: worktree.path,
      worktree,
      note: Arr.join(
        [
          ...Arr.map(made.passed, (one) => `passed over ${one.at}: ${one.kept}`),
          made.from === undefined
            ? `created worktree ${worktree.path} detached at ${made.base}`
            : `took worktree ${worktree.path} over from Run ${made.from}, detached at ${made.base}`,
        ],
        "; ",
      ),
    });
  }

  const plan = yield* branchFor(opts);
  if (plan.refused) {
    return { ...here, refused: plan.refused } satisfies Checkout;
  }
  if (opts.branchBase !== undefined) {
    const local = yield* shell(
      "git",
      ["rev-parse", "--verify", "--quiet", `refs/heads/${plan.branch}`],
      opts.cwd,
    );
    if (local.code === 0 && Str.trim(local.stdout) !== opts.branchBase) {
      return {
        ...here,
        refused: `Local branch ${plan.branch} differs from the fetched revision; preserve or move it before starting remotely.`,
      };
    }
    const trees = yield* gitWorktrees(shell, opts.cwd);
    const existing = Option.getOrUndefined(
      Option.map(Option.fromNullishOr(trees), (present) =>
        Option.getOrUndefined(
          Arr.findFirst(present.checkouts, (one) => one.branch === plan.branch),
        ),
      ),
    );
    if (existing !== undefined) {
      const dirty = yield* shell("git", ["status", "--porcelain"], existing.path);
      if (dirty.code !== 0 || Str.trim(dirty.stdout) !== "") {
        return {
          ...here,
          refused: `The checkout of ${plan.branch} has local changes; preserve them before starting remotely.`,
        };
      }
    }
    plan.base = opts.branchBase;
  }
  here.branch = plan.branch;
  here.task = plan.task;
  here.branchSource = plan.source;

  let notTaken = "";
  if (opts.starting !== undefined) {
    const { run, cwd } = opts.starting;
    const why = yield* whyNotWorkIn(herdr, cwd, plan.branch, { ref: plan.base, in: opts.cwd });
    const whose = `${cwd}, Run ${run}'s checkout`;
    if (why === null) {
      return yield* withDependencies({
        ...here,
        cwd,
        note: `working in ${whose}: it is clean, at ${plan.branch}'s head, and no agent is working in it`,
      });
    }
    notTaken = `not working in ${whose}: ${why}; `;
  }

  const refuse: (why: string) => Checkout = (why) => ({
    ...here,
    refused: `no worktree for ${plan.branch}: ${why}`,
  });

  const newOn = yield* newOnOrigin(plan.branch, opts.cwd);
  const made = yield* gitCheckout({
    cwd: opts.cwd,
    branch: plan.branch,
    base: plan.base,
    worktrees: yield* worktreesDirectory(herdr.env),
    stateDir: opts.stateDir,
    recordedBy: opts.recordedBy,
    run: shell,
  });
  if (made.refused !== undefined) {
    return refuse(made.refused);
  }
  const worktree = {
    path: made.path,
    branch: plan.branch,
    managed_by: "git",
    workspace_id: null,
    created_by_collie: made.created,
    created_branch: made.created && newOn !== null,
    created_on: made.created ? newOn : null,
    made_at: yield* madeAt(made.path),
    root_tab_id: null,
    root_pane_id: null,
  } satisfies WorktreeRecord;
  return yield* withDependencies({
    ...here,
    cwd: worktree.path,
    worktree,
    note: `${notTaken}${made.created ? "created" : "reused"} worktree ${worktree.path} on ${plan.branch}${
      made.passed.length === 0 ? "" : `, passing over ${Arr.join(made.passed, "; ")}`
    }`,
  });
});

export const checkoutRefusal = Effect.fn("worktree.checkoutRefusal")(function* (
  herdr: Herdr,
  opts: BranchAsk & Pick<CheckoutAsk, "recordedBy" | "starting">,
) {
  const path = yield* Path.Path;
  const plan = yield* branchFor(opts);
  if (plan.refused) {
    return plan.refused;
  }
  if (
    opts.starting !== undefined &&
    (yield* whyNotWorkIn(herdr, opts.starting.cwd, plan.branch, {
      ref: plan.base,
      in: opts.cwd,
    })) === null
  ) {
    return null;
  }
  const listing = yield* gitWorktrees(shell, opts.cwd);
  if (!listing) {
    return `no worktree for ${plan.branch}: ${opts.cwd} is not a git checkout`;
  }
  const existing = Option.getOrUndefined(
    Arr.findFirst(listing.checkouts, (checkout) => checkout.branch === plan.branch),
  );
  if (existing !== undefined && (yield* liveCheckout(existing, shell, listing.repo))) {
    return null;
  }
  const first = path.join(
    yield* worktreesDirectory(herdr.env),
    path.basename(listing.repo),
    ...branchPath(plan.branch),
  );
  const slot = yield* freeSlot({ ...opts, repo: listing.repo, first, listing });
  return slot.at === null ? `no worktree for ${plan.branch}: ${slot.refused}` : null;
});

const RECHECK_MS = 3 * 60_000;
const REPORT_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
export const WORKTREE_ARCHIVES_DIR = "worktree-archives";
export const WORKTREE_ABANDON_CLEAN_MS = 14 * DAY_MS;
export const WORKTREE_ABANDON_DIRTY_MS = 30 * DAY_MS;
export const PRUNE_FILE = "worktrees.json";

export const WorktreeArchiveManifest = Schema.Struct({
  version: Schema.Literal(1),
  repo: Schema.String,
  worktree_path: Schema.String,
  branch: Schema.String,
  head_sha: Schema.NullOr(Schema.String),
  run_id: Schema.NullOr(Schema.String),
  task_id: Schema.NullOr(Schema.String),
  made_at: Schema.String,
  archived_at: Schema.String,
  reason: Schema.String,
  files: Schema.Struct({
    bundle: Schema.NullOr(Schema.String),
    working_patch: Schema.NullOr(Schema.String),
    untracked: Schema.NullOr(Schema.String),
  }),
  restore_commands: Schema.Array(Schema.String),
});
export const WorktreeArchiveManifestJson = Schema.fromJsonString(WorktreeArchiveManifest);
const decodeWorktreeArchiveManifest = Schema.decodeUnknownOption(WorktreeArchiveManifestJson);

const PruneEntry = Schema.Struct({
  checked_at: Schema.Finite,
  line: Schema.String,
  removed: Schema.Boolean,
  // WARNING: the verdicts file is per installation: each repository's sweep keys its own entries.
  repo: Schema.String,
});
const PruneStateJson = Schema.fromJsonString(
  Schema.Record(Schema.String, PruneEntry.pipe(Schema.mutableKey)),
);
type PruneState = Schema.Schema.Type<typeof PruneStateJson>;

export interface Landed {
  readonly why: string;
  readonly heads: ReadonlyArray<string>;
}

export interface Settling {
  readonly owedAt: ReadonlySet<string>;
  readonly owedOn: ReadonlySet<string>;
  readonly landedAt: ReadonlyMap<string, Landed>;
  readonly landedOn: ReadonlyMap<string, Landed>;
  readonly openOn: ReadonlyMap<string, string>;
  readonly taskHolds: ReadonlyMap<string, string>;
  readonly protect: ReadonlySet<string>;
  readonly reposOf?: ReadonlyMap<string, ReadonlyArray<string>>;
}

// WARNING: keyed by project and branch: a branch name means nothing outside its repository.
export const onBranch = (project: string, branch: string) => `${project}\n${branch}`;

const branchKeysOf = (keys: ReadonlyArray<string>, branch: string) =>
  Arr.map(Arr.dedupe(Arr.filter(keys, (key) => key !== "")), (key) => onBranch(key, branch));

const anyOwedOn = (settling: Settling, keys: ReadonlyArray<string>, branch: string) =>
  Arr.some(branchKeysOf(keys, branch), (key) => settling.owedOn.has(key));

const firstLandedOn = (settling: Settling, keys: ReadonlyArray<string>, branch: string) => {
  for (const key of branchKeysOf(keys, branch)) {
    const found = settling.landedOn.get(key);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
};

const firstOpenOn = (settling: Settling, keys: ReadonlyArray<string>, branch: string) => {
  for (const key of branchKeysOf(keys, branch)) {
    const found = settling.openOn.get(key);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
};

export const NOTHING_SETTLING: Settling = {
  owedAt: new Set(),
  owedOn: new Set(),
  landedAt: new Map(),
  landedOn: new Map(),
  openOn: new Map(),
  taskHolds: new Map(),
  protect: new Set(),
};

interface InUse {
  paths: ReadonlyMap<string, string>;
  agentPaths: ReadonlyMap<string, string>;
  agents: ReadonlyArray<AgentInfo>;
}

const worksIn = (agent: AgentInfo, dir: string) =>
  inside(dir, agent.cwd) || inside(dir, agent.foregroundCwd);

const inUse = Effect.fn("worktree.inUse")(function* (
  herdr: Herdr,
  opts: {
    stateDir: string;
    paths: ReadonlyMap<string, string>;
    keep?: string | undefined;
    leftovers: ReadonlySet<string>;
  },
) {
  const agents = yield* Effect.result(herdr.agentList());
  if (agents._tag === "Failure") {
    return null;
  }
  const paths = new Map(opts.paths);
  const agentPaths = new Map<string, string>();
  for (const agent of agents.success) {
    // WARNING: a finished Run's idle agent is what removal ends; counting it as work kept every checkout forever.
    if (opts.leftovers.has(agent.paneId) && agent.status !== "working") {
      continue;
    }
    // WARNING: an agent cd-ed into a checkout is working in it, so both directories count.
    for (const dir of [agent.cwd, agent.foregroundCwd]) {
      if (dir) {
        paths.set(dir, "an agent is working in it");
        agentPaths.set(dir, "an agent is working in it");
      }
    }
  }
  const servers = yield* unlistedServers(opts.stateDir, [herdr]);
  if (servers === null) {
    return null;
  }
  for (const record of servers) {
    const why = `${record.agent}'s server may still be writing in it`;
    paths.set(record.cwd, why);
    agentPaths.set(record.cwd, why);
  }
  if (opts.keep) {
    if (!paths.has(opts.keep)) {
      paths.set(opts.keep, "a run is starting in it");
    }
    if (!agentPaths.has(opts.keep)) {
      agentPaths.set(opts.keep, "a run is starting in it");
    }
  }
  return { paths, agentPaths, agents: agents.success } satisfies InUse;
});

const inside = (at: string, dir: string | null | undefined) =>
  dir !== null && dir !== undefined && (dir === at || pipe_(dir, Str.startsWith(`${at}/`)));

// WARNING: the only chance to end these agents: once the checkout is removed, no later sweep returns.
const endLeftovers = Effect.fn("worktree.endLeftovers")(function* (
  herdr: Herdr,
  opts: {
    at: string;
    leftovers: ReadonlySet<string>;
    agents: ReadonlyArray<AgentInfo>;
    stateDir: string;
    ports: CompactionPorts;
    registered: ReadonlyArray<AgentEntry>;
  },
) {
  const why = `its checkout ${opts.at} was removed`;
  let left = 0;
  for (const agent of opts.agents) {
    if (!opts.leftovers.has(agent.paneId) || !worksIn(agent, opts.at)) {
      continue;
    }
    const entry = Option.getOrUndefined(
      Arr.findFirst(
        opts.registered,
        (one) => one.paneId === agent.paneId && one.agent === agent.name,
      ),
    );
    if (entry === undefined) {
      continue;
    }
    const launched = Option.getOrUndefined(
      Arr.findLast(yield* readLaunches(entry.runId), (one) => one.agent === entry.agent),
    );
    const ended = yield* endAgent(
      {
        herdr,
        ports: opts.ports,
        stateDir: opts.stateDir,
        log: runLog(opts.stateDir, entry.runId),
      },
      launched ?? { agent: entry.agent },
      why,
      "caller",
      opts.agents,
    ).pipe(Effect.orElseSucceed(() => null));
    // WARNING: proves this Run's incarnation only, so no agent takes a removed checkout's work over.
    const killed =
      ended?._tag === "Closed" &&
      (yield* herdr.terminalKill(agent.paneId).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ));
    if (!killed) {
      left += 1;
    } else {
      yield* runLog(opts.stateDir, entry.runId)(endedLine(entry.agent, why)).pipe(Effect.ignore);
    }
  }
  return left;
});

function heldByPaths(paths: ReadonlyMap<string, string>, worktree: { path: string }) {
  for (const [dir, why] of paths) {
    if (inside(worktree.path, dir)) {
      const returned: string | null = why;
      return returned;
    }
  }
  const returned: string | null = null;
  return returned;
}

function heldBy(use: InUse, worktree: { path: string }) {
  return heldByPaths(use.paths, worktree);
}

type Verdict =
  | { keep: string; why?: undefined; archive?: undefined; abandoned?: undefined }
  | {
      keep?: undefined;
      why: string;
      abandoned?: true;
      archive?: { readonly unpushed: number; readonly upstream: string | null };
    };

const keepIt: (keep: string) => Verdict = (keep) => ({ keep });
const settledBecause: (why: string) => Verdict = (why) => ({ why });

const settled = Effect.fn("worktree.settled")(function* (
  worktree: Listed & { branch: string },
  opts: {
    repo: string;
    hostCwd: string;
    use: InUse;
    livePaths: ReadonlyMap<string, string>;
    run: Runner<ChildProcessSpawner.ChildProcessSpawner>;
    settling: Settling;
    project: string;
    repos?: ReadonlyArray<string>;
    now: number;
    lastActivity: number;
    abandonCleanMs: number;
    abandonDirtyMs: number;
  },
) {
  const { run, settling } = opts;
  const repoKeys = [opts.project, ...(opts.repos ?? [])];
  const dirty = yield* run("git", ["status", "--porcelain"], worktree.path);
  const dirtyReadable = dirty.code === 0;
  const isDirty = dirtyReadable && Str.trim(dirty.stdout) !== "";
  const landed =
    settling.landedAt.get(worktree.path) ?? firstLandedOn(settling, repoKeys, worktree.branch);
  const upstream = yield* upstreamRemote(worktree, run);
  const unpushed = yield* unpushedCountOf(worktree, run, upstream, landed?.heads ?? []);

  const normalVerdict = yield* Effect.gen(function* () {
    if (settling.owedAt.has(worktree.path) || anyOwedOn(settling, repoKeys, worktree.branch)) {
      return keepIt("its Task still owes work");
    }
    if (!dirtyReadable) {
      return keepIt("could not read the working tree");
    }
    if (isDirty) {
      return keepIt("uncommitted changes");
    }
    if (unpushed.verdict !== null) {
      return unpushed.verdict;
    }

    const held = heldBy(opts.use, worktree);
    if (held) {
      return keepIt(held);
    }

    // WARNING: a roaming checkout has no branch to ask about: its work was pushed to the Renovate branches it moved across.
    const settledBy = worktree.branch === "" ? null : yield* landedBy(worktree, landed, opts);
    if (settledBy !== null && settledBy.keep !== undefined) {
      return settledBy;
    }
    // WARNING: checked last: a checkout is never removed from under its open Task.
    const task = settling.taskHolds.get(worktree.path);
    if (task !== undefined) {
      return keepIt(task);
    }
    return settledBy ?? settledBecause("its Run is over and it holds nothing");
  });

  if (normalVerdict.keep === undefined) {
    return normalVerdict;
  }

  if (
    !dirtyReadable ||
    !unpushed.readable ||
    inside(worktree.path, opts.hostCwd) ||
    heldByPaths(opts.livePaths, worktree) !== null ||
    heldByPaths(opts.use.agentPaths, worktree) !== null ||
    (worktree.branch !== "" && firstOpenOn(settling, repoKeys, worktree.branch) !== undefined)
  ) {
    return normalVerdict;
  }

  const ageMs = opts.now - opts.lastActivity;
  if (!isDirty && unpushed.count === 0 && ageMs >= opts.abandonCleanMs) {
    const returned: Verdict = {
      why: `abandoned clean worktree (${Math.floor(ageMs / DAY_MS)}d)`,
      abandoned: true,
    };
    return returned;
  }
  if ((isDirty || unpushed.count > 0) && ageMs >= opts.abandonDirtyMs) {
    const kind = isDirty && unpushed.count > 0 ? "dirty/unpushed" : isDirty ? "dirty" : "unpushed";
    const returned: Verdict = {
      why: `abandoned ${kind} worktree (${Math.floor(ageMs / DAY_MS)}d)`,
      abandoned: true,
      archive: { unpushed: unpushed.count, upstream },
    };
    return returned;
  }
  return normalVerdict;
});

// WARNING: a remote branch that is gone counts as merged or abandoned on purpose.
const landedBy = Effect.fn("worktree.landedBy")(function* (
  worktree: { path: string; branch: string },
  landed: Landed | undefined,
  opts: {
    repo: string;
    run: Runner<ChildProcessSpawner.ChildProcessSpawner>;
    settling: Settling;
    project: string;
    repos?: ReadonlyArray<string>;
  },
) {
  const repoKeys = [opts.project, ...(opts.repos ?? [])];
  if (anyOwedOn(opts.settling, repoKeys, worktree.branch)) {
    return keepIt("its Task still owes work");
  }
  if (landed !== undefined) {
    return settledBecause(landed.why);
  }
  const open = firstOpenOn(opts.settling, repoKeys, worktree.branch);
  if (open !== undefined) {
    return keepIt(`${open} is still open`);
  }
  const upstream = yield* upstreamRemote(worktree, opts.run);
  const remotes =
    upstream !== null
      ? [upstream]
      : Arr.filter(
          Arr.map(Str.split((yield* opts.run("git", ["remote"], opts.repo)).stdout, "\n"), (line) =>
            Str.trim(line),
          ),
          (line) => line !== "",
        );
  if (remotes.length === 0) {
    return keepIt("no remote to compare against");
  }
  for (const remote of remotes) {
    const heads = yield* opts.run(
      "git",
      ["ls-remote", "--heads", remote, worktree.branch],
      opts.repo,
    );
    if (heads.code !== 0) {
      return keepIt("could not reach the remote");
    }
    if (Str.trim(heads.stdout) !== "") {
      return keepIt("still on the remote");
    }
  }
  return settledBecause("its remote branch is gone");
});

const upstreamRemote = Effect.fn("worktree.upstreamRemote")(function* (
  worktree: { path: string },
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
) {
  const upstream = yield* run(
    "git",
    ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    worktree.path,
  );
  const name = upstream.code === 0 ? Str.trim(upstream.stdout) : "";
  return name === "" ? null : (Str.split(name, "/")[0] ?? null);
});

function commits(result: { stdout: string }) {
  return Arr.filter(Str.split(result.stdout, "\n"), (line) => Str.trim(line) !== "").length;
}

// WARNING: a squash merge leaves only the merged head to go by; a pruned branch's commits live in the default branch's ref.
const unpushedCountOf = Effect.fn("worktree.unpushedCountOf")(function* (
  worktree: { path: string },
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
  upstream: string | null,
  mergedHeads: ReadonlyArray<string>,
) {
  const remotes = upstream === null ? "--remotes" : `--remotes=${upstream}`;
  const unique = yield* run("git", ["rev-list", "HEAD", "--not", remotes], worktree.path);
  if (unique.code !== 0) {
    return {
      readable: false as const,
      count: 0,
      verdict: keepIt("could not read what is unpushed"),
    };
  }
  const count = commits(unique);
  if (count === 0) {
    return { readable: true as const, count: 0, verdict: null };
  }
  if (mergedHeads.length > 0) {
    const head = yield* run("git", ["rev-parse", "HEAD"], worktree.path);
    if (head.code === 0 && mergedHeads.includes(Str.trim(head.stdout))) {
      return { readable: true as const, count: 0, verdict: null };
    }
  }
  return {
    readable: true as const,
    count,
    verdict: keepIt(`${count} commit(s) on no remote`),
  };
});

const REVIEWING = "reviewing-";

export const reviewingDir = (runId: string) => `${REVIEWING}${runId}`;

function fromRuns(
  runs: ReadonlyArray<RunFacts>,
  registered: ReadonlyArray<AgentEntry>,
  settling: Settling,
  checking: ReadonlySet<string>,
  extraRepos: ReadonlyArray<string> = [],
) {
  const mine = new Map<string, WorktreeRecord>();
  const projects = new Map<string, string>();
  const paths = new Map<string, string>();
  const livePaths = new Map<string, string>();
  const lastActivity = new Map<string, number>();
  const meta = new Map<string, { readonly runId: string; readonly taskId: string | null }>();
  const panes = new Map<string, Set<string>>();
  const roaming = Arr.flatMap(runs, ({ worktree }) =>
    worktree?.created_by_collie && worktree.branch === "" ? [worktree.path] : [],
  );
  const bumpActivity = (at: string, ts: number, runId: string, taskId: string | null) => {
    const prev = lastActivity.get(at) ?? 0;
    if (ts >= prev) {
      lastActivity.set(at, ts);
      meta.set(at, { runId, taskId });
    }
  };
  for (const run of runs) {
    const going = run.state === "running" || run.state === "waiting";
    const worktree = run.worktree?.created_by_collie ? run.worktree : null;
    const at =
      worktree?.path ??
      Option.getOrUndefined(Arr.findFirst(roaming, (path) => inside(path, run.cwd)));
    // WARNING: a stopped or failed Run can resume in its checkout until its work lands.
    const branch = run.branch ?? run.worktree?.branch ?? "";
    const repoKeys = [
      ...(settling.reposOf?.get(run.id) ?? []),
      ...extraRepos,
      run.project,
      run.cwd,
    ];
    const landed =
      (run.worktree !== null && settling.landedAt.has(run.worktree.path)) ||
      firstLandedOn(settling, repoKeys, branch) !== undefined;
    const resumable =
      (run.state === "stopped" || (run.state === "failed" && !roaming.includes(at ?? ""))) &&
      !landed;
    if (going) {
      paths.set(run.cwd, "a run is still working in it");
      livePaths.set(run.cwd, "a run is still working in it");
    } else if (checking.has(run.id)) {
      paths.set(run.cwd, "its check is still running in it");
      livePaths.set(run.cwd, "its check is still running in it");
    } else if (resumable) {
      paths.set(run.cwd, `a ${run.state} run can resume in it`);
    }
    if (worktree !== null) {
      mine.set(worktree.path, worktree);
      projects.set(worktree.path, run.project);
      const runTs = Math.max(
        worktree.made_at ?? 0,
        run.finished !== null ? epochMs(run.finished) : 0,
        run.created !== "" ? epochMs(run.created) : 0,
      );
      bumpActivity(worktree.path, runTs, run.id, run.task);
    }
    if (at === undefined || going || resumable || checking.has(run.id)) {
      continue;
    }
    const left = panes.get(at) ?? new Set<string>();
    for (const entry of registered) {
      if (entry.runId === run.id) {
        left.add(entry.paneId);
      }
    }
    panes.set(at, left);
  }
  return { mine, paths, livePaths, lastActivity, meta, panes, projects };
}

interface PruneOptions {
  herdr: Herdr;
  stateDir: string;
  runs: ReadonlyArray<RunFacts>;
  registered: ReadonlyArray<AgentEntry>;
  cwd: string;
  hostCwd?: string;
  keep?: string;
  now?: number | undefined;
  abandonCleanMs?: number | undefined;
  abandonDirtyMs?: number | undefined;
  run?: Runner<ChildProcessSpawner.ChildProcessSpawner>;
  only?: string;
  dryRun?: boolean;
  settling?: Settling;
  ports?: CompactionPorts;
  remembered?: (path: string) => Effect.Effect<string | undefined, never, FileSystem.FileSystem>;
}

export interface Judged {
  path: string;
  keep?: string;
  why?: string;
  archive?: string;
  removed: boolean;
}

const prune = Effect.fn("worktree.prune")(function* (
  opts: PruneOptions & {
    recorded: ReturnType<typeof fromRuns>;
    checking: ReadonlySet<string>;
    listing: { worktrees: ReadonlyArray<Listed>; source: string } | null;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const run = opts.run ?? shell;
  const now = opts.now ?? (yield* Clock.currentTimeMillis);
  const statePath = path.join(opts.stateDir, PRUNE_FILE);
  // WARNING: a branch with a slash nests, so the last path part would read feature/foo as foo.
  const nameOf = (worktree: { path: string; branch: string }) =>
    worktree.branch || path.basename(worktree.path);
  const state = yield* fs.readFileString(statePath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(PruneStateJson)),
    Effect.orElseSucceed(() => {
      const returned: PruneState = {};
      return returned;
    }),
  );
  const before = `${yield* Schema.encodeEffect(PruneStateJson)(state).pipe(Effect.orDie)}\n`;

  const { mine } = opts.recorded;
  const settling = opts.settling ?? NOTHING_SETTLING;
  const hostCwd = opts.hostCwd ?? opts.cwd;
  const listing = opts.listing;
  // WARNING: match made_at too, or a human's checkout later made at the same path reads as Collie's.
  const candidates: Array<Listed & { branch: string }> = [];
  for (const worktree of listing?.worktrees ?? []) {
    if (opts.only !== undefined && worktree.path !== opts.only) {
      continue;
    }
    const branch = worktree.branch ?? "";
    const record = mine.get(worktree.path);
    if (!record || record.made_at === null) {
      continue;
    }
    if (settling.protect.has(worktree.path)) {
      continue;
    }
    // WARNING: a repository's main checkout is never Collie's, whatever a record says.
    const git = yield* fs.stat(path.join(worktree.path, ".git")).pipe(Effect.option);
    if (Option.isSome(git) && git.value.type === "Directory") {
      continue;
    }
    if ((yield* madeAt(worktree.path)) !== record.made_at) {
      continue;
    }
    candidates.push({ ...worktree, branch });
  }

  // WARNING: repository commands run in the repository's own checkout, never a candidate a removal may delete.
  const repo = listing?.source ?? opts.cwd;
  const round = { state, statePath, before, now, repo };

  for (const [known, entry] of Rec.toEntries(state)) {
    if (entry.repo !== repo || opts.only !== undefined) {
      continue;
    }
    if (Arr.some(candidates, (worktree) => worktree.path === known)) {
      continue;
    }
    if (!entry.removed || now - entry.checked_at > REPORT_MS) {
      delete state[known];
    }
  }

  const fresh = opts.dryRun === true || opts.only !== undefined;
  const judged: Array<Judged> = [];
  const due: Array<Listed & { branch: string }> = [];
  for (const worktree of candidates) {
    const entry = state[worktree.path];
    if (!(fresh || !entry || entry.removed || now - entry.checked_at >= RECHECK_MS)) {
      continue;
    }
    const kept = opts.remembered === undefined ? undefined : yield* opts.remembered(worktree.path);
    if (kept === undefined) {
      due.push(worktree);
    } else {
      judged.push({ path: worktree.path, keep: kept, removed: false });
    }
  }
  if (due.length === 0) {
    return { lines: yield* conclude(round), judged };
  }

  const remoteSlug = yield* projectHere(repo, run).pipe(
    Effect.map((slug) => (slug === null ? null : Str.toLowerCase(slug))),
    Effect.orElseSucceed(() => null),
  );
  const repoKeys = Arr.filter(
    [repo, remoteSlug],
    (key): key is string => key !== null && key !== "",
  );
  const { paths, livePaths, lastActivity, meta, panes, projects } = fromRuns(
    opts.runs,
    opts.registered,
    settling,
    opts.checking,
    repoKeys,
  );

  // WARNING: a core that will not answer is no proof nothing is live: judge nothing, write nothing.
  const leftovers = new Set(Arr.flatMap([...panes.values()], (left) => [...left]));
  const use = yield* inUse(opts.herdr, {
    stateDir: opts.stateDir,
    paths,
    keep: opts.keep,
    leftovers,
  });
  if (!use) {
    const standing = yield* conclude(round);
    const unknown = "could not ask core what is live";
    return {
      lines: [...standing, ...Arr.map(due, (worktree) => `kept ${nameOf(worktree)} · ${unknown}`)],
      judged: [
        ...judged,
        ...Arr.map(due, (worktree) => ({ path: worktree.path, keep: unknown, removed: false })),
      ],
    };
  }

  const abandonCleanMs = opts.abandonCleanMs ?? WORKTREE_ABANDON_CLEAN_MS;
  const abandonDirtyMs = opts.abandonDirtyMs ?? WORKTREE_ABANDON_DIRTY_MS;

  for (const worktree of due) {
    const name = nameOf(worktree);
    const record = mine.get(worktree.path);
    const verdict = yield* settled(worktree, {
      repo,
      hostCwd,
      use,
      livePaths,
      run,
      settling,
      project: projects.get(worktree.path) ?? "",
      repos: repoKeys,
      now,
      lastActivity: lastActivity.get(worktree.path) ?? record?.made_at ?? now,
      abandonCleanMs,
      abandonDirtyMs,
    });
    if (opts.dryRun === true && verdict.keep === undefined) {
      judged.push({ path: worktree.path, why: verdict.why, removed: false });
      continue;
    }
    // WARNING: the branch is deleted with -d, which git refuses if unmerged: that refusal is the guard.
    const outcome =
      verdict.keep === undefined
        ? yield* removeWorktree(opts.herdr, worktree, {
            name,
            why: verdict.why,
            abandoned: verdict.abandoned === true,
            archive: verdict.archive,
            madeAt: record?.made_at ?? now,
            now,
            meta: meta.get(worktree.path) ?? null,
            repo,
            run,
            leftovers: panes.get(worktree.path) ?? new Set(),
            agents: use.agents,
            stateDir: opts.stateDir,
            ports: opts.ports ?? COMPACTION_PORTS,
            registered: opts.registered,
          })
        : { line: `kept ${name} · ${verdict.keep}`, removed: false };
    state[worktree.path] = { checked_at: now, repo, line: outcome.line, removed: outcome.removed };
    const entry: Judged =
      verdict.keep !== undefined
        ? { path: worktree.path, removed: outcome.removed, keep: verdict.keep }
        : outcome.removed
          ? { path: worktree.path, removed: outcome.removed, why: verdict.why }
          : {
              path: worktree.path,
              removed: outcome.removed,
              keep: pipe_(outcome.line, Str.replace(/^kept [^·]* · /, "")),
            };
    if (outcome.archive !== undefined) {
      entry.archive = outcome.archive;
    }
    judged.push(entry);
  }

  return { lines: yield* conclude(round), judged };
});

const conclude = Effect.fn("worktree.conclude")(function* (opts: {
  state: PruneState;
  statePath: string;
  before: string;
  now: number;
  repo: string;
}) {
  const encoded = `${yield* Schema.encodeEffect(PruneStateJson)(opts.state).pipe(Effect.orDie)}\n`;
  if (encoded !== opts.before) {
    yield* (yield* FileSystem.FileSystem).writeFileString(opts.statePath, encoded);
  }
  return reported(opts.state, opts.now, opts.repo);
});

function reported(state: PruneState, now: number, repo?: string) {
  const returned: Array<string> = Arr.map(
    Arr.filter(
      Rec.values(state),
      (entry) =>
        (repo === undefined || entry.repo === repo) &&
        (!entry.removed || now - entry.checked_at <= REPORT_MS),
    ),
    (entry) => entry.line,
  );
  return returned;
}

interface Removal {
  line: string;
  removed: boolean;
  archive?: string;
}

const archiveAndVerifyWorktree = Effect.fn("worktree.archiveAndVerifyWorktree")(function* (
  worktree: Listed & { branch: string },
  opts: {
    stateDir: string;
    repo: string;
    why: string;
    madeAt: number;
    now: number;
    meta: { readonly runId: string; readonly taskId: string | null } | null;
    unpushed: number;
    upstream: string | null;
    run: Runner<ChildProcessSpawner.ChildProcessSpawner>;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const slug = slugify(worktree.branch || path.basename(worktree.path)) || "worktree";
  const isoNow = DateTime.formatIso(DateTime.makeUnsafe(opts.now));
  const stamp = Str.replaceAll(isoNow, /[:.]/g, "-");
  const baseDir = path.join(opts.stateDir, WORKTREE_ARCHIVES_DIR, `${slug}-${stamp}`);
  let archiveDir = baseDir;
  for (
    let suffix = 1;
    yield* fs.exists(archiveDir).pipe(Effect.orElseSucceed(() => false));
    suffix += 1
  ) {
    archiveDir = `${baseDir}-${suffix}`;
  }
  const abort = (reason: string) =>
    fs
      .remove(archiveDir, { recursive: true, force: true })
      .pipe(Effect.ignore, Effect.as({ ok: false as const, reason }));

  const created = yield* fs.makeDirectory(archiveDir, { recursive: true }).pipe(Effect.result);
  if (created._tag === "Failure") {
    return yield* abort("recovery archive directory could not be created");
  }

  const headRes = yield* opts.run("git", ["rev-parse", "HEAD"], worktree.path);
  const headSha = headRes.code === 0 ? Str.trim(headRes.stdout) : null;

  let bundleFile: string | null = null;
  if (opts.unpushed > 0) {
    const bundlePath = path.join(archiveDir, "bundle.git");
    const remotes = opts.upstream === null ? "--remotes" : `--remotes=${opts.upstream}`;
    const bundled = yield* opts.run(
      "git",
      ["bundle", "create", bundlePath, "HEAD", "--not", remotes],
      worktree.path,
    );
    if (bundled.code !== 0) {
      return yield* abort(
        `recovery archive bundle failed: ${whatItSaid(bundled) || "git bundle create failed"}`,
      );
    }
    const verified = yield* opts.run("git", ["bundle", "verify", "--", bundlePath], opts.repo);
    if (verified.code !== 0) {
      return yield* abort(
        `recovery archive verification failed: ${whatItSaid(verified) || "git bundle verify failed"}`,
      );
    }
    bundleFile = "bundle.git";
  }

  let patchFile: string | null = null;
  const diffRes =
    headSha !== null
      ? yield* opts.run("git", ["diff", "HEAD", "--"], worktree.path)
      : yield* opts.run("git", ["diff", "--"], worktree.path);
  if (diffRes.code !== 0) {
    return yield* abort(
      `recovery archive diff failed: ${whatItSaid(diffRes) || "git diff failed"}`,
    );
  }
  if (diffRes.stdout !== "") {
    const patchPath = path.join(archiveDir, "working.patch");
    const wrote = yield* fs.writeFileString(patchPath, diffRes.stdout).pipe(Effect.result);
    if (wrote._tag === "Failure") {
      return yield* abort("recovery archive could not write working.patch");
    }
    const stat = yield* fs.stat(patchPath).pipe(Effect.option);
    if (Option.isNone(stat) || Number(stat.value.size) === 0) {
      return yield* abort("recovery archive verification failed: working.patch is empty");
    }
    patchFile = "working.patch";
  }

  let untrackedFile: string | null = null;
  const untrackedRes = yield* opts.run(
    "git",
    ["ls-files", "--others", "--exclude-standard", "-z"],
    worktree.path,
  );
  if (untrackedRes.code !== 0) {
    return yield* abort(
      `recovery archive untracked listing failed: ${whatItSaid(untrackedRes) || "git ls-files failed"}`,
    );
  }
  if (untrackedRes.stdout !== "") {
    const listPath = path.join(archiveDir, ".untracked.list");
    const tarPath = path.join(archiveDir, "untracked.tar.gz");
    const wroteList = yield* fs.writeFileString(listPath, untrackedRes.stdout).pipe(Effect.result);
    if (wroteList._tag === "Failure") {
      return yield* abort("recovery archive could not write untracked file list");
    }
    const tarred = yield* opts.run(
      "tar",
      ["-czf", tarPath, "-C", worktree.path, "--null", "-T", listPath],
      archiveDir,
    );
    yield* fs.remove(listPath, { force: true }).pipe(Effect.ignore);
    if (tarred.code !== 0) {
      return yield* abort(
        `recovery archive untracked tar failed: ${whatItSaid(tarred) || "tar failed"}`,
      );
    }
    const verifiedTar = yield* opts.run("tar", ["-tzf", tarPath], archiveDir);
    if (verifiedTar.code !== 0) {
      return yield* abort(
        `recovery archive verification failed: ${whatItSaid(verifiedTar) || "tar verify failed"}`,
      );
    }
    untrackedFile = "untracked.tar.gz";
  }

  const restoreCommands: Array<string> = [];
  if (bundleFile !== null) {
    restoreCommands.push(
      `git -C ${opts.repo} fetch ${path.join(archiveDir, bundleFile)} HEAD:refs/heads/recovered-${slug}`,
    );
  }
  if (patchFile !== null) {
    restoreCommands.push(`git apply ${path.join(archiveDir, patchFile)}`);
  }
  if (untrackedFile !== null) {
    restoreCommands.push(`tar -xzf ${path.join(archiveDir, untrackedFile)} -C <target>`);
  }

  const manifestPath = path.join(archiveDir, "manifest.json");
  const manifestBody = stringifyJson(
    {
      version: 1,
      repo: opts.repo,
      worktree_path: worktree.path,
      branch: worktree.branch,
      head_sha: headSha,
      run_id: opts.meta?.runId ?? null,
      task_id: opts.meta?.taskId ?? null,
      made_at: DateTime.formatIso(DateTime.makeUnsafe(opts.madeAt)),
      archived_at: isoNow,
      reason: opts.why,
      files: {
        bundle: bundleFile,
        working_patch: patchFile,
        untracked: untrackedFile,
      },
      restore_commands: restoreCommands,
    },
    2,
  );
  const wroteManifest = yield* fs
    .writeFileString(manifestPath, `${manifestBody}\n`)
    .pipe(Effect.result);
  if (wroteManifest._tag === "Failure") {
    return yield* abort("recovery archive could not write manifest.json");
  }
  const readBack = yield* fs.readFileString(manifestPath).pipe(Effect.option);
  if (Option.isNone(readBack) || Option.isNone(decodeWorktreeArchiveManifest(readBack.value))) {
    return yield* abort("recovery archive verification failed: manifest.json is invalid");
  }
  return { ok: true as const, dir: archiveDir };
});

const removeWorktree = Effect.fn("worktree.removeWorktree")(function* (
  herdr: Herdr,
  worktree: Listed & { branch: string },
  opts: {
    name: string;
    why: string;
    abandoned?: boolean;
    archive?: { readonly unpushed: number; readonly upstream: string | null };
    madeAt: number;
    now: number;
    meta: { readonly runId: string; readonly taskId: string | null } | null;
    repo: string;
    run: Runner<ChildProcessSpawner.ChildProcessSpawner>;
    leftovers: ReadonlySet<string>;
    agents: ReadonlyArray<AgentInfo>;
    stateDir: string;
    ports: CompactionPorts;
    registered: ReadonlyArray<AgentEntry>;
  },
) {
  const kept: (why: string) => Removal = (why) => ({
    line: `kept ${opts.name} · ${why}`,
    removed: false,
  });

  if (opts.archive !== undefined) {
    const archived = yield* archiveAndVerifyWorktree(worktree, {
      stateDir: opts.stateDir,
      repo: opts.repo,
      why: opts.why,
      madeAt: opts.madeAt,
      now: opts.now,
      meta: opts.meta,
      unpushed: opts.archive.unpushed,
      upstream: opts.archive.upstream,
      run: opts.run,
    });
    if (!archived.ok) {
      return kept(archived.reason);
    }
    const dropped = yield* opts.run(
      "git",
      ["worktree", "remove", "--force", "--", worktree.path],
      opts.repo,
    );
    if (dropped.code !== 0) {
      return kept(whatItSaid(dropped) || "git would not remove it");
    }
    const running = yield* endLeftovers(herdr, {
      at: worktree.path,
      leftovers: opts.leftovers,
      agents: opts.agents,
      stateDir: opts.stateDir,
      ports: opts.ports,
      registered: opts.registered,
    });
    const agents = running === 0 ? "" : ` · ${running} agent(s) left running`;
    return {
      line: `♻ removed ${opts.name} · ${opts.why} (archived to ${archived.dir})${agents}`,
      removed: true,
      archive: archived.dir,
    } satisfies Removal;
  }

  // WARNING: never --force: git's own refusal to drop a dirty or unmerged checkout is the guard.
  const removeArgs = opts.abandoned
    ? ["worktree", "remove", "--", worktree.path]
    : ["worktree", "remove", worktree.path];
  const dropped = yield* opts.run("git", removeArgs, opts.repo);
  if (dropped.code !== 0) {
    return kept(whatItSaid(dropped) || "git would not remove it");
  }

  const running = yield* endLeftovers(herdr, {
    at: worktree.path,
    leftovers: opts.leftovers,
    agents: opts.agents,
    stateDir: opts.stateDir,
    ports: opts.ports,
    registered: opts.registered,
  });

  // WARNING: the checkout is gone, so this is a removal even if its branch stays; a kept entry would be forgotten.
  const branchArgs = opts.abandoned
    ? ["branch", "-d", "--", worktree.branch]
    : ["branch", "-d", worktree.branch];
  const deleted =
    worktree.branch === ""
      ? { code: 0, stdout: "" }
      : yield* opts.run("git", branchArgs, opts.repo);
  const why =
    deleted.code === 0
      ? opts.why
      : `branch ${worktree.branch} kept: ${whatItSaid(deleted) || "git would not delete it"}`;
  const agents = running === 0 ? "" : ` · ${running} agent(s) left running`;
  return { line: `♻ removed ${opts.name} · ${why}${agents}`, removed: true } satisfies Removal;
});

// WARNING: one pruner at a time: two would decide separately and could remove one checkout twice.
export const pruneWorktrees = (opts: PruneOptions) =>
  judgeWorktrees(opts).pipe(Effect.map((round) => round.lines));

export const judgeWorktrees = (opts: PruneOptions) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const lock = path.join(opts.stateDir, `${PRUNE_FILE}.lock`);
    return yield* withLock(lock, Effect.succeed(null), sweep(opts));
  }).pipe(
    Effect.orElseSucceed(() => null),
    Effect.map((round) => round ?? { lines: [], judged: [], busy: true }),
  );

const rememberedBeforeListing = Effect.fn("worktree.rememberedBeforeListing")(function* (
  opts: PruneOptions,
  recorded: ReturnType<typeof fromRuns>,
  cwd: string,
) {
  const record = recorded.mine.get(cwd);
  if (
    opts.remembered === undefined ||
    record === undefined ||
    record.made_at === null ||
    (opts.settling ?? NOTHING_SETTLING).protect.has(cwd)
  ) {
    return undefined;
  }
  return yield* opts.remembered(cwd);
});

// WARNING: each repository is asked from its own checkout: the Home is no repository and lists nothing.
const sweep = Effect.fn("worktree.sweep")(function* (opts: PruneOptions) {
  const fs = yield* FileSystem.FileSystem;
  const checking = new Set(Arr.map(yield* runningChecks, (record) => record.run));
  const recorded = fromRuns(
    opts.runs,
    opts.registered,
    opts.settling ?? NOTHING_SETTLING,
    checking,
  );
  const lines: Array<string> = [];
  const judged: Array<Judged> = [];
  const listed = new Set<string>();
  const served = new Set<string>();
  const hostCwd = opts.hostCwd ?? opts.cwd;
  for (const cwd of new Set([opts.cwd, ...recorded.mine.keys()])) {
    const own = cwd === opts.cwd;
    if (!own && (listed.has(cwd) || !(yield* fs.exists(cwd)))) {
      continue;
    }
    const kept = yield* rememberedBeforeListing(opts, recorded, cwd);
    if (kept !== undefined) {
      served.add(cwd);
      judged.push({ path: cwd, keep: kept, removed: false });
      continue;
    }
    const found = yield* gitWorktrees(opts.run ?? shell, cwd).pipe(
      Effect.orElseSucceed(() => null),
    );
    const listing = found === null ? null : { worktrees: found.checkouts, source: found.repo };
    if (!own && (listing === null || Arr.every(listing.worktrees, (w) => listed.has(w.path)))) {
      continue;
    }
    for (const worktree of listing?.worktrees ?? []) {
      listed.add(worktree.path);
    }
    const round = yield* prune({ ...opts, cwd, hostCwd, recorded, checking, listing });
    lines.push(...round.lines);
    judged.push(...Arr.filter(round.judged, (one) => !served.has(one.path)));
  }
  return { lines, judged, busy: false };
});

// WARNING: pinned to the forge's merge request ref, not a sha: a fork's head is not on origin.
export const pinnedCheckout = Effect.fn("worktree.pinnedCheckout")(function* (opts: {
  readonly repo: string;
  readonly worktrees: string;
  readonly runId: string;
  readonly forge: "gitlab" | "github";
  readonly project: string | null;
  readonly iid: string;
  readonly head: string;
  readonly run: Runner<ChildProcessSpawner.ChildProcessSpawner>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { run } = opts;
  const listing = yield* gitWorktrees(run, opts.repo);
  if (!listing) {
    return { refused: `${opts.repo} is not a git checkout` };
  }
  const kept =
    opts.forge === "gitlab" ? `merge-requests/${opts.iid}/head` : `pull/${opts.iid}/head`;
  let remote = "origin";
  for (const candidate of ["origin", "upstream"]) {
    const urls = yield* Effect.all([
      run("git", ["remote", "get-url", candidate], listing.repo),
      run("git", ["config", "--get", `remote.${candidate}.url`], listing.repo),
    ]);
    if (
      opts.project !== null &&
      Arr.some(urls, (url) => url.code === 0 && projectFromRemote(url.stdout) === opts.project)
    ) {
      remote = candidate;
      break;
    }
  }
  const tracking = `refs/remotes/${remote}/${kept}`;
  const fetched = yield* run(
    "git",
    ["fetch", "--quiet", remote, `+refs/${kept}:${tracking}`],
    listing.repo,
  );
  if (fetched.code !== 0) {
    return { refused: `could not fetch ${kept} from ${remote}: ${whatItSaid(fetched)}` };
  }
  const at = yield* run("git", ["rev-parse", tracking], listing.repo);
  const now = Str.trim(at.stdout);
  if (at.code !== 0 || now === "") {
    return { refused: `could not read ${tracking}` };
  }
  if (now !== opts.head) {
    return { moved: now };
  }
  const where = path.join(opts.worktrees, path.basename(listing.repo), reviewingDir(opts.runId));
  const there = yield* fs.exists(where).pipe(Effect.orElseSucceed(() => false));
  const steps: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = there
    ? [
        [where, ["checkout", "--quiet", "--detach", "--force", opts.head]],
        [where, ["clean", "-fdq"]],
      ]
    : [[listing.repo, ["worktree", "add", "--quiet", "--detach", where, opts.head]]];
  for (const [cwd, args] of steps) {
    const done = yield* run("git", [...args], cwd);
    if (done.code !== 0) {
      return { refused: `could not check ${opts.head} out in ${where}: ${whatItSaid(done)}` };
    }
  }
  const worktree = {
    path: where,
    branch: "",
    managed_by: "git",
    workspace_id: null,
    created_by_collie: true,
    created_branch: false,
    created_on: null,
    made_at: yield* madeAt(where),
    root_tab_id: null,
    root_pane_id: null,
  } satisfies WorktreeRecord;
  return { cwd: where, worktree };
});
