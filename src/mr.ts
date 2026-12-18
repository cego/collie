import * as Str from "effect/String";
import * as Arr from "effect/Array";
import { pipe as pipe_ } from "effect/Function";
import type { FileSystem, Path, Redacted } from "effect";
import { Effect, Option, Stream } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { YamlValue } from "./yaml";
import { isString } from "./schema";
import { targetKind, workSourceOf } from "./strategies";
import type { Settled } from "./strategies";
import { mrId, mrPath, mrTarget, parseMrTarget, readMrRef } from "./board-model";
import type { MrForge, MrRef } from "./board-model";
import { FORGES, forgeOf, forgeOfHost } from "./forge/forge";
import type { Forge, ProductionWaitRead } from "./forge/forge";
import type { ForgeHttp } from "./forge/http";
import type { MrReady, Posted } from "./sdk";
import { waitingForIO } from "./foreground";
import type { ParkCause } from "./park-cause";

export type RunnerEnv = Record<string, string | Redacted.Redacted<string>>;

export type Runner<R = never> = (
  cmd: string,
  args: Array<string>,
  cwd: string,
  env?: RunnerEnv,
) => Effect.Effect<Ran, never, R>;

export interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr?: string;
}

export const fetchedBranchRef = (branch: string) =>
  `refs/collie/targets/${new Bun.CryptoHasher("sha256").update(branch).digest("hex")}`;

export const fetchOriginBranch = <R>(run: Runner<R>, cwd: string, branch: string) =>
  Effect.gen(function* () {
    const source = `refs/heads/${branch}`;
    const ref = fetchedBranchRef(branch);
    const legal = yield* run("git", ["check-ref-format", source], cwd);
    if (legal.code !== 0) {
      return { ref, code: legal.code, stdout: "", stderr: `${branch} is not a branch name` };
    }
    const fetch = (...options: Array<string>) =>
      run(
        "git",
        [
          "fetch",
          "--quiet",
          "--atomic",
          "--no-write-fetch-head",
          ...options,
          "origin",
          `+${source}:${ref}`,
        ],
        cwd,
      );
    const tracked = yield* fetch();
    // WARNING: a stale origin/feature can block origin/feature/x, so retry without the configured refmap.
    const fetched = tracked.code === 0 ? tracked : yield* fetch("--refmap=");
    return { ...fetched, ref };
  });

// WARNING: only a start may fall back to the last fetch; Integration needs origin's current head.
export const fetchStartBranch = <R>(run: Runner<R>, cwd: string, branch: string) =>
  Effect.gen(function* () {
    const fetched = yield* fetchOriginBranch(run, cwd, branch);
    if (fetched.code === 0) {
      return fetched;
    }
    const last = `refs/remotes/origin/${branch}`;
    const kept = yield* run("git", ["rev-parse", "--verify", "--quiet", `${last}^{commit}`], cwd);
    return kept.code === 0 ? { ...fetched, code: 0, ref: last } : fetched;
  });

export function whatItSaid(result: Ran) {
  return Arr.join(
    Arr.filter(
      [
        Str.trim(result.stdout),
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(result.stderr), (present) => Str.trim(present)),
        ) ?? "",
      ],
      Boolean,
    ),
    "\n",
  );
}

// WARNING: the empty helper entry first drops any helper git read from a wider config; setting it again changes nothing.
export const keepCredentialHelper = Effect.fn("mr.keepCredentialHelper")(function* <R>(
  checkout: string,
  host: string,
  helper: string,
  run: Runner<R>,
) {
  const key = `credential.https://${host}.helper`;
  yield* run("git", ["config", "--local", "--unset-all", key], checkout);
  for (const value of ["", helper]) {
    const set = yield* run("git", ["config", "--local", "--add", key, value], checkout);
    if (set.code !== 0) {
      return { ok: false, reason: whatItSaid(set) || `git could not set ${key}` };
    }
  }
  return { ok: true, reason: "" };
});

const LINEAR_ID = /\b([A-Z][A-Z0-9]+-\d+)\b/g;

// WARNING: null for a target that is not a branch, empty for one naming none: callers must tell them apart.
export function branchTargetHead(target: string) {
  if (!pipe_(target, Str.startsWith("branch:"))) {
    const returned: string | null = null;
    return returned;
  }
  const returned: string | null =
    Option.getOrUndefined(
      Option.map(
        Option.fromNullishOr(Str.split(pipe_(target, Str.slice("branch:".length)), "...").at(-1)),
        (present_) => Str.trim(present_),
      ),
    ) ?? "";
  return returned;
}

// WARNING: an unreadable merge request answers no: staying quiet on someone else's change is the costlier mistake.
export function assignedTo<R>(mr: MrRef, who: string, cwd: string, run: Runner<R>) {
  const returned: Effect.Effect<boolean, never, R | ForgeHttp> = Effect.gen(function* () {
    const panel = yield* forgeOf(mr).details(mr, cwd, run);
    return panel._tag === "Details" && panel.assignees.includes(who);
  });
  return returned;
}

export function postNote<R>(
  options: {
    readonly target: string;
    readonly cwd: string;
    readonly body: string;
    readonly review?: { readonly runId: string; readonly head: string; readonly round: number };
    // WARNING: this host is GitLab whatever its name, so the forge is never read from the host name.
    readonly gitlabHost?: string;
  },
  run: Runner<R>,
) {
  const returned: Effect.Effect<Posted, never, R | ForgeHttp> = Effect.gen(function* () {
    const mr = parseMrTarget(options.target);
    if (!mr) {
      return {
        ok: false,
        message: `${options.target || "this run"} is not a merge request`,
        refusal: "permanent",
      };
    }
    const here =
      mr.project === null
        ? yield* forgeHere(options.cwd, run, options.gitlabHost)
        : { ok: true as const, forge: forgeOf(mr) };
    if (!here.ok) {
      return { ok: false, message: here.reason, refusal: "transient" };
    }
    if (here.forge.name !== forgeOf(mr).name) {
      return {
        ok: false,
        message: `${options.target} is a GitLab target, but this checkout is on GitHub`,
        refusal: "permanent",
      };
    }
    const forge = here.forge;
    const ready = yield* forge.ready(mr.project, options.cwd, run);
    if (!ready.ok) {
      return { ok: false, message: ready.reason, refusal: "transient" };
    }
    const me = yield* forge.login(options.cwd, run, mr.project);
    if (me !== null && (yield* assignedTo(mr, me, options.cwd, run))) {
      return {
        ok: false,
        message: `${options.target} is assigned to you, so its findings are yours to fix rather than to post`,
        refusal: "permanent",
      };
    }
    let body = options.body;
    if (options.review !== undefined) {
      const { runId, head, round } = options.review;
      if (me === null || head === "") {
        return {
          ok: false,
          message: `could not sign the review: the forge did not report the login and reviewed head`,
          refusal: "transient",
        };
      }
      const signature = `<!-- collie:${runId} round ${round} at ${head} by ${me} -->`;
      const found = yield* forge.findNote(mr, signature, options.cwd, run);
      if (!found.ok) {
        return {
          ok: false,
          message: `could not read the review before posting: ${found.reason}`,
          refusal: "transient",
        };
      }
      if (found.value) {
        return { ok: true, message: `posted the review to ${options.target}`, signature };
      }
      const current = yield* forge.details(mr, options.cwd, run);
      if (current._tag !== "Details") {
        return {
          ok: false,
          message: `could not read ${options.target} before posting: ${current.reason}`,
          refusal: "transient",
        };
      }
      const moved = ["open", "opened", "draft"].includes(current.state) && current.head !== head;
      if (moved || !["open", "opened", "draft"].includes(current.state)) {
        const message = `${options.target} is no longer open at ${head}; no review posted`;
        return moved
          ? { ok: false, message, superseded: current.head, refusal: "superseded" }
          : { ok: false, message, refusal: "permanent" };
      }
      body = `Review at ${head}\n\n${Str.trimEnd(body)}\n\n${signature}`;
      const posted = yield* forge.post(mr, body, options.cwd, run);
      return posted.ok
        ? { ...posted, signature }
        : { ...posted, refusal: posted.refusal ?? "transient" };
    }
    const posted = yield* forge.post(mr, body, options.cwd, run);
    return posted.ok ? posted : { ...posted, refusal: posted.refusal ?? "transient" };
  });
  return returned;
}

export { mrTarget, targetKind };

export function projectFromRemote(url: string) {
  const text = Str.trim(url);
  const remote = /^(?:https?|ssh):\/\//i.test(text) ? URL.parse(text) : null;
  const scp = remote === null ? /^(?:[^@:/\s]+@)?([^@:/\s]+)[:/](.+)$/.exec(text) : null;
  const host = remote?.hostname ?? scp?.[1] ?? "";
  const path = pipe_(
    remote?.pathname ?? scp?.[2] ?? "",
    Str.replaceAll(/^\/+|\/+$/g, ""),
    Str.replace(/\.git$/, ""),
  );
  const returned: string | null =
    pipe_(host, Str.includes(".")) && path !== "" ? `${host}/${path}` : null;
  return returned;
}

// WARNING: a command that cannot start exits 127 with why on stderr; it never throws, so no glab is an answer.
export function shell(cmd: string, args: Array<string>, cwd?: string, env?: RunnerEnv) {
  const returned: Effect.Effect<Ran, never, ChildProcessSpawner.ChildProcessSpawner> = Effect.gen(
    function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const command = ChildProcess.make(cmd, args, {
        cwd,
        // WARNING: optional locks off, so a status does not hold index.lock and refuse a commit an agent makes meanwhile.
        env: cmd === "git" ? { GIT_OPTIONAL_LOCKS: "0", ...env } : env,
        stdout: "pipe",
        stderr: "pipe",
        // WARNING: extendEnv keeps this process's environment, which git and glab need to find their config and credentials.
        extendEnv: true,
      });
      const handle = yield* spawner.spawn(command);
      const text = (stream: typeof handle.stdout) =>
        stream.pipe(
          Stream.decodeText(),
          Stream.runFold(
            () => "",
            (out, chunk) => out + chunk,
          ),
        );
      const [stdout, stderr, code] = yield* Effect.all(
        [text(handle.stdout), text(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return { code: Number(code), stdout, stderr };
    },
  ).pipe(
    Effect.scoped,
    waitingForIO,
    Effect.catch((cause) => Effect.succeed({ code: 127, stdout: "", stderr: String(cause) })),
  );
  return returned;
}

export function projectHere<R>(cwd: string, run: Runner<R>) {
  const returned: Effect.Effect<string | null, never, R> = Effect.gen(function* () {
    for (const remote of ["origin", "upstream"]) {
      const url = yield* run("git", ["remote", "get-url", remote], cwd);
      if (url.code !== 0) {
        continue;
      }
      const project = projectFromRemote(url.stdout);
      if (project) {
        return project;
      }
    }
    return null;
  });
  return returned;
}
export function mrIdIn<R>(mr: string, cwd: string, run: Runner<R>) {
  const returned: Effect.Effect<string | null, never, R> = Effect.gen(function* () {
    if (!needsProject(mr)) {
      return mrId(mr);
    }
    const known = checkouts.get(cwd);
    const project = known ?? (yield* projectHere(cwd, run));
    if (project !== null) {
      checkouts.set(cwd, project);
    }
    return mrId(mr, { project });
  });
  return returned;
}

export const needsProject = (mr: string) => {
  if (mrId(mr) !== null) {
    return false;
  }
  const said = Str.trim(mr);
  return readMrRef(said, { project: null }) !== null || readMrRef(`mr:${said}`) !== null;
};

export const mrIdWith = (mr: string, project: string | null) =>
  needsProject(mr) ? mrId(mr, { project }) : mrId(mr);

// WARNING: a checkout's project is kept for the process's life, read only for legacy references.
const checkouts = new Map<string, string>();

export type ForgeHere =
  | { readonly ok: true; readonly forge: Forge; readonly project: string }
  | { readonly ok: false; readonly reason: string };

export function forgeHere<R>(cwd: string, run: Runner<R>, gitlabHost?: string) {
  const answer: Effect.Effect<ForgeHere, never, R> = Effect.map(projectHere(cwd, run), (project) =>
    forgeOfProject(project, gitlabHost),
  );
  return answer;
}

export const forgeOfProject: (project: string | null, gitlabHost?: string) => ForgeHere = (
  project,
  gitlabHost,
) => {
  if (project === null) {
    return { ok: false, reason: "this repo has no remote" };
  }
  const host = Str.split(project, "/")[0];
  const name = forgeOfHost(host, gitlabHost);
  return name === null
    ? { ok: false, reason: `${host} is neither GitHub nor GitLab` }
    : { ok: true, forge: FORGES[name], project };
};

export function productionCarries<R>(
  cwd: string,
  sha: string,
  run: Runner<R>,
  gitlabHost?: string,
) {
  const returned: Effect.Effect<ProductionWaitRead, never, R | ForgeHttp> = Effect.gen(
    function* () {
      const here = yield* forgeHere(cwd, run, gitlabHost);
      if (!here.ok) {
        return "unread";
      }
      const ref = { project: here.project, iid: "" };
      return yield* here.forge.productionWait(ref, sha, cwd, run);
    },
  );
  return returned;
}

const checkoutBranch = <R>(cwd: string, run: Runner<R>) =>
  Effect.map(run("git", ["symbolic-ref", "-q", "HEAD"], cwd), (read) => {
    const ref = Str.trim(read.stdout);
    return pipe_(ref, Str.startsWith("refs/heads/"))
      ? pipe_(ref, Str.slice("refs/heads/".length))
      : "";
  });

// WARNING: a forge that cannot be read fails rather than answering none, since a push is safe only once it has said no.
export function autoMergingHere<R>(cwd: string, run: Runner<R>, gitlabHost?: string) {
  const returned: Effect.Effect<string | null, string, R | ForgeHttp> = Effect.gen(function* () {
    const here = yield* forgeHere(cwd, run, gitlabHost);
    if (!here.ok) {
      return null;
    }
    const branch = yield* checkoutBranch(cwd, run);
    if (branch === "") {
      return null;
    }
    const found = yield* here.forge.forBranch(here.project, branch, cwd, run);
    if (!found.ok) {
      return yield* Effect.fail(found.reason);
    }
    return found.open?.autoMerge === true ? found.open.url : null;
  });
  return returned;
}

export function resolveAssignee<R>(
  cwd: string,
  configured: YamlValue | undefined,
  forge: Forge,
  run: Runner<R>,
  project: string | null = null,
) {
  const returned: Effect.Effect<string | null, never, R | ForgeHttp> = Effect.gen(function* () {
    if (configured !== undefined && isString(configured) && Str.trim(configured) !== "") {
      return Str.trim(configured);
    }
    return yield* forge.login(cwd, run, project);
  });
  return returned;
}

export function linearIssues<R>(opts: { cwd: string } & Settled, run: Runner<R>) {
  const returned: Effect.Effect<Array<string>, never, R> = Effect.gen(function* () {
    const found: Array<string> = [];
    const add = (id: string) => {
      const up = Str.toUpperCase(id);
      if (!found.includes(up)) {
        found.push(up);
      }
    };

    const work = workSourceOf(opts);
    if (work?.kind === "linear") {
      for (const id of matchAll(work.value)) {
        add(id);
      }
    }

    const branch = yield* run("git", ["rev-parse", "--abbrev-ref", "HEAD"], opts.cwd);
    for (const id of matchAll(branch.stdout)) {
      add(id);
    }
    return found;
  });
  return returned;
}

function matchAll(text: string) {
  const returned: Array<string> = Arr.map([...pipe_(text, Str.matchAll(LINEAR_ID))], (m) => m[1]!);
  return returned;
}

export function prepareMergeRequest<R>(
  opts: {
    readonly cwd: string;
    readonly target?: string;
    readonly source?: { readonly value: string; readonly kind: string };
    readonly onto?: string | undefined;
    readonly branch?: string | undefined;
    readonly assignees?: Partial<Record<MrForge, YamlValue>>;
    // WARNING: this host is GitLab whatever its name, so the forge is never read from the host name.
    readonly gitlabHost?: string;
    readonly here?: ForgeHere;
    readonly describing?: boolean;
  },
  run: Runner<R>,
) {
  const answer: Effect.Effect<
    MrReady,
    PlatformError,
    FileSystem.FileSystem | Path.Path | R | ForgeHttp
  > = Effect.gen(function* () {
    const unavailable = (reason: string, cause?: ParkCause) => {
      const result = { ok: false, reason, assignee: "", template: "", issues: [] };
      {
        const returned: MrReady = cause === undefined ? result : { ...result, cause };
        return returned;
      }
    };
    const ref = opts.target === undefined ? null : parseMrTarget(opts.target);
    const here =
      ref?.project != null
        ? { ok: true as const, forge: forgeOf(ref), project: ref.project }
        : (opts.here ?? (yield* forgeHere(opts.cwd, run, opts.gitlabHost)));
    if (!here.ok) {
      return unavailable(here.reason);
    }
    if (ref !== null && here.forge.name !== forgeOf(ref).name) {
      return unavailable(`${opts.target} is a GitLab target, but this checkout is on GitHub`);
    }
    const { forge, project } = here;
    const ready = yield* forge.ready(project, opts.cwd, run);
    if (!ready.ok) {
      return unavailable(ready.reason, ready.cause);
    }
    const assignee = yield* resolveAssignee(
      opts.cwd,
      opts.assignees?.[forge.name],
      forge,
      run,
      project,
    );
    if (assignee === null && forge.name === "github") {
      return unavailable("gh did not report a GitHub login", "forge-unavailable");
    }
    const branch = opts.branch ?? (yield* checkoutBranch(opts.cwd, run));
    // WARNING: a detached checkout is on no branch, so it has no merge request.
    const found =
      branch === ""
        ? { ok: true as const, open: null }
        : yield* forge.forBranch(project, branch, opts.cwd, run);
    if (!found.ok) {
      return unavailable(found.reason, "forge-unavailable");
    }
    const work = {
      cwd: opts.cwd,
      inputs: { source: opts.source?.value ?? "", source_kind: opts.source?.kind ?? "" },
      strategies: { source: "work-source" },
    };
    return {
      ok: true,
      reason: "",
      provider: forge.name,
      repository: mrPath({ project, iid: "" }),
      assignee: assignee ?? "",
      template: opts.describing === false ? "" : ((yield* forge.template(opts.cwd)) ?? ""),
      issues: opts.describing === false ? [] : yield* linearIssues(work, run),
      forge: forge.display,
      noun: forge.noun,
      url: forge.webUrl(project),
      branch,
      existing: found.open?.url ?? "",
      autoMerge: found.open?.autoMerge ?? false,
    };
  });
  return answer;
}
