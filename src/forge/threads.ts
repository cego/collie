import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Arr from "effect/Array";
import { DateTime, Effect, Schema, flow, Result } from "effect";
import { epochMs } from "../time";
import type { Thread } from "forges";
import { ForgeHttp, pagesAs, request, requestAs } from "./http";
import type { ForgeLogin } from "./http";
import { Issue } from "./issues";
import type { IssueQuery } from "./issues";
import { mrWords } from "../board-model";
import type { MrRef } from "../board-model";

const threadRepo = (login: ForgeLogin, project: string) => {
  const prefix = `${login.host}/`;
  const path = pipe(Str.toLowerCase(project), Str.startsWith(Str.toLowerCase(prefix)))
    ? pipe(project, Str.slice(prefix.length))
    : project;
  const slash = Option.getOrElse(pipe(path, Str.lastIndexOf("/")), () => -1);
  return {
    forge: login.forge,
    instance: login.host,
    owner: slash < 0 ? "" : pipe(path, Str.slice(0, slash)),
    name: slash < 0 ? path : pipe(path, Str.slice(slash + 1)),
  };
};

const issueOf = (thread: Thread) => {
  const assignees = Arr.filter(
    Arr.map(thread.assignees ?? [], (actor) => Str.trim(actor.login)),
    (login) => login !== "",
  );
  const issue = {
    number: Number(thread.ref.number),
    title: thread.title,
    body: thread.body ?? "",
    url: thread.url,
    ...(thread.closedAt !== undefined && { closedAt: thread.closedAt.toISOString() }),
    ...(assignees.length > 0 && { assignees }),
  };
  return flow(Schema.decodeUnknownResult(Issue), Result.getOrThrow)(issue);
};

export const viewerLogin = (login: ForgeLogin, cwd: string) =>
  Effect.gen(function* () {
    const http = yield* ForgeHttp;
    const me = yield* http.ask(login, cwd, (provider, signal) =>
      provider.users
        .me({ signal })
        .then((user) => flow(Schema.decodeResult(Schema.String), Result.getOrThrow)(user.login)),
    );
    return me.ok && Str.trim(me.value) !== "" ? me.value : null;
  });

export const listIssues = (login: ForgeLogin, project: string, cwd: string, which?: IssueQuery) =>
  Effect.gen(function* () {
    const http = yield* ForgeHttp;
    const listed = yield* http.ask(login, cwd, (provider, signal) =>
      (which !== undefined && !("closedSince" in which)
        ? Promise.all(
            Arr.map(which, (number) =>
              provider.threads.get(threadRef(login, project, String(number), "issue"), { signal }),
            ),
          )
        : Array.fromAsync(
            provider.threads.list(threadRepo(login, project), {
              kind: "issue",
              ...(which === undefined
                ? { state: "open" }
                : {
                    state: "closed",
                    since: DateTime.toDateUtc(DateTime.makeUnsafe(which.closedSince)),
                  }),
              perPage: 100,
              signal,
            }),
          ).then((threads) =>
            // WARNING: `since` is when an issue was last updated, at or after it closed.
            which === undefined
              ? threads
              : Arr.filter(
                  threads,
                  (one) =>
                    one.closedAt !== undefined &&
                    one.closedAt.getTime() >= epochMs(which.closedSince),
                ),
          )
      ).then((threads) => Arr.map(threads, issueOf)),
    );
    return listed.ok ? { ok: true as const, issues: listed.value } : listed;
  });

export const listRequests = (login: ForgeLogin, project: string, cwd: string) =>
  Effect.gen(function* () {
    const http = yield* ForgeHttp;
    const listed = yield* http.ask(login, cwd, (provider, signal) =>
      Array.fromAsync(
        provider.threads.list(threadRepo(login, project), {
          kind: "pull_request",
          state: "open",
          perPage: 100,
          signal,
        }),
      ).then((threads) => Arr.map(threads, issueOf)),
    );
    return listed.ok ? { ok: true as const, issues: listed.value } : listed;
  });

const mayHaveLanded = (
  login: ForgeLogin,
  failed: { readonly reason: string; readonly status?: number },
) => (failed.status === undefined ? failed.reason !== login.notReady : failed.status >= 500);

export const createIssue = (
  login: ForgeLogin,
  project: string,
  title: string,
  body: string,
  cwd: string,
) =>
  Effect.gen(function* () {
    const http = yield* ForgeHttp;
    const filed = yield* http.ask(login, cwd, (provider, signal) =>
      provider.threads
        .create(threadRepo(login, project), { kind: "issue", title, body }, { signal })
        .then(issueOf),
    );
    return filed.ok
      ? { ok: true as const, number: filed.value.number, url: filed.value.url }
      : {
          ok: false as const,
          reason: mayHaveLanded(login, filed)
            ? `${filed.reason}; inspect the repository's issues before retrying`
            : filed.reason,
        };
  });

const threadRef = (
  login: ForgeLogin,
  project: string,
  number: string,
  kind: "issue" | "pull_request",
) => ({
  forge: login.forge,
  instance: login.host,
  repo: threadRepo(login, project),
  kind,
  number,
});

// WARNING: A previous head the forge no longer has does not count as an ancestor.
export const descendsFrom = (
  login: ForgeLogin,
  project: string,
  previous: string,
  head: string,
  cwd: string,
) =>
  Effect.gen(function* () {
    const repo = threadRepo(login, project);
    const path = `${repo.owner}/${repo.name}`;
    if (login.forge === "gitlab") {
      const base = yield* requestAs(
        Schema.Struct({ id: Schema.String }),
        login,
        cwd,
        `/projects/${encodeURIComponent(path)}/repository/merge_base?refs[]=${encodeURIComponent(previous)}&refs[]=${encodeURIComponent(head)}`,
      );
      if (!base.ok) {
        return base.status === 404 ? { ok: true as const, value: false } : base;
      }
      return { ok: true as const, value: base.value.id === previous };
    }
    const compared = yield* requestAs(
      Schema.Struct({ status: Schema.String }),
      login,
      cwd,
      `/repos/${path}/compare/${encodeURIComponent(previous)}...${encodeURIComponent(head)}`,
    );
    if (!compared.ok) {
      return compared.status === 404 ? { ok: true as const, value: false } : compared;
    }
    return {
      ok: true as const,
      value: compared.value.status === "ahead" || compared.value.status === "identical",
    };
  });

export const approvedAt = (
  login: ForgeLogin,
  project: string,
  ref: MrRef,
  me: string,
  head: string,
  cwd: string,
) =>
  Effect.gen(function* () {
    const repo = threadRepo(login, project);
    const path = `${repo.owner}/${repo.name}`;
    if (login.forge === "gitlab") {
      const route = `/projects/${encodeURIComponent(path)}/merge_requests/${ref.iid}`;
      const mr = yield* requestAs(Schema.Struct({ sha: Schema.String }), login, cwd, route);
      if (!mr.ok) {
        return mr;
      }
      const approvals = yield* requestAs(
        Schema.Struct({
          approved_by: Schema.NullOr(
            Schema.Array(Schema.Struct({ user: Schema.Struct({ username: Schema.String }) })),
          ),
        }),
        login,
        cwd,
        `${route}/approvals`,
      );
      if (!approvals.ok) {
        return approvals;
      }
      return {
        ok: true as const,
        value:
          mr.value.sha === head &&
          Arr.some(approvals.value.approved_by ?? [], (one) => one.user.username === me),
      };
    }
    const pull = `/repos/${path}/pulls/${ref.iid}`;
    const current = yield* requestAs(
      Schema.Struct({ head: Schema.Struct({ sha: Schema.String }) }),
      login,
      cwd,
      pull,
    );
    if (!current.ok) {
      return current;
    }
    const reviews = yield* pagesAs(
      Schema.Struct({
        user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
        state: Schema.String,
      }),
      login,
      cwd,
      `${pull}/reviews`,
    );
    if (!reviews.ok) {
      return reviews;
    }
    const latest = Arr.last(
      Arr.filter(
        reviews.value,
        (one) => one.user?.login === me && one.state !== "COMMENTED" && one.state !== "PENDING",
      ),
    );
    return {
      ok: true as const,
      value:
        current.value.head.sha === head &&
        latest._tag === "Some" &&
        latest.value.state === "APPROVED",
    };
  });

export const reviewChanges = (
  login: ForgeLogin,
  project: string,
  ref: MrRef,
  previous: string,
  head: string,
  cwd: string,
) =>
  Effect.gen(function* () {
    const repo = threadRepo(login, project);
    const path = `${repo.owner}/${repo.name}`;
    let changes: string | null = null;
    if (login.forge === "gitlab") {
      const route = `/projects/${encodeURIComponent(path)}/repository`;
      const base = yield* requestAs(
        Schema.Struct({ id: Schema.String }),
        login,
        cwd,
        `${route}/merge_base?refs[]=${encodeURIComponent(previous)}&refs[]=${encodeURIComponent(head)}`,
      );
      if (!base.ok && base.status !== 404) {
        return base;
      }
      if (base.ok && base.value.id === previous) {
        const compared = yield* requestAs(
          Schema.Struct({
            diffs: Schema.Array(
              Schema.Struct({
                new_path: Schema.String,
                diff: Schema.String,
                collapsed: Schema.optionalKey(Schema.Boolean),
                too_large: Schema.optionalKey(Schema.Boolean),
              }),
            ),
            compare_timeout: Schema.optionalKey(Schema.Boolean),
          }),
          login,
          cwd,
          `${route}/compare?from=${encodeURIComponent(previous)}&to=${encodeURIComponent(head)}&straight=true`,
        );
        if (!compared.ok) {
          return compared;
        }
        const omitted = Arr.filter(
          compared.value.diffs,
          (one) => one.collapsed === true || one.too_large === true,
        );
        if (omitted.length > 0) {
          return {
            ok: false as const,
            reason: `GitLab interdiff is incomplete: omitted content for ${Arr.join(
              Arr.map(omitted, (one) => one.new_path),
              ", ",
            )}; supply the missing diffs before reviewing`,
          };
        }
        if (!compared.value.compare_timeout) {
          changes = Arr.join(
            Arr.map(compared.value.diffs, (one) => `${one.new_path}\n${one.diff}`),
            "\n\n",
          );
        }
      }
    } else {
      const compared = yield* requestAs(
        Schema.Struct({
          status: Schema.String,
          files: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({ filename: Schema.String, patch: Schema.optionalKey(Schema.String) }),
            ),
          ),
        }),
        login,
        cwd,
        `/repos/${path}/compare/${encodeURIComponent(previous)}...${encodeURIComponent(head)}`,
      );
      if (!compared.ok && compared.status !== 404) {
        return compared;
      }
      if (
        compared.ok &&
        (compared.value.status === "ahead" || compared.value.status === "identical") &&
        compared.value.files !== undefined &&
        compared.value.files.length < 300
      ) {
        changes = Arr.join(
          Arr.map(
            compared.value.files,
            (one) =>
              `${one.filename}\n${one.patch ?? "No textual patch supplied; inspect this file at the reviewed head."}`,
          ),
          "\n\n",
        );
      }
    }
    if (changes !== null) {
      return { ok: true as const, value: `Interdiff ${previous}..${head}:\n\n${changes}` };
    }
    const http = yield* ForgeHttp;
    const files = yield* http.ask(login, cwd, (provider, signal) =>
      Array.fromAsync(
        provider.threads.files(threadRef(login, project, ref.iid, "pull_request"), {
          perPage: 100,
          signal,
        }),
      ),
    );
    if (!files.ok) {
      return files;
    }
    return {
      ok: true as const,
      value: `Full diff at ${head} (the earlier head is not an ancestor or the interdiff is incomplete):\n\n${Arr.join(
        Arr.map(
          files.value,
          (one) =>
            `${one.path}\n${one.patch ?? "No textual patch supplied; inspect this file at the reviewed head."}`,
        ),
        "\n\n",
      )}`,
    };
  });

export const commentIssue = (
  login: ForgeLogin,
  project: string,
  number: number,
  body: string,
  cwd: string,
) =>
  Effect.gen(function* () {
    const http = yield* ForgeHttp;
    const noted = yield* http.ask(login, cwd, (provider, signal) =>
      provider.threads.createComment(threadRef(login, project, String(number), "issue"), body, {
        signal,
      }),
    );
    return noted.ok
      ? { ok: true, reason: "" }
      : {
          ok: false,
          reason: mayHaveLanded(login, noted)
            ? `${noted.reason}; inspect the issue before retrying`
            : noted.reason,
        };
  });

export const postReview = (
  login: ForgeLogin,
  project: string,
  ref: MrRef,
  body: string,
  cwd: string,
) =>
  Effect.gen(function* () {
    const http = yield* ForgeHttp;
    const thread = threadRef(login, project, ref.iid, "pull_request");
    const where = login.forge === "gitlab" ? `${ref.project ?? ""}!${ref.iid}` : mrWords(ref).label;
    const noted = yield* http.ask(login, cwd, (provider, signal) =>
      provider.threads.createComment(thread, body, { signal }),
    );
    if (!noted.ok) {
      return {
        ok: false,
        message: `could not post the review to ${where}: ${noted.reason}; inspect the merge request before retrying`,
      };
    }
    return { ok: true, message: `posted the review to ${where}` };
  });

export const approveReview = (
  login: ForgeLogin,
  project: string,
  ref: MrRef,
  head: string,
  cwd: string,
) =>
  Effect.gen(function* () {
    const where = mrWords(ref).label;
    if (head === "") {
      return { ok: false, message: `did not approve ${where}: no reviewed head` };
    }
    const http = yield* ForgeHttp;
    const me = yield* http.ask(login, cwd, (provider, signal) => provider.users.me({ signal }));
    if (!me.ok) {
      return { ok: false, message: me.reason, retryable: me.transient === true };
    }
    const existing = yield* approvedAt(login, project, ref, me.value.login, head, cwd);
    if (!existing.ok) {
      return { ok: false, message: existing.reason, retryable: existing.transient === true };
    }
    if (existing.value) {
      return { ok: true, message: `approved ${where} at ${head}` };
    }
    const repo = threadRepo(login, project);
    const path = `${repo.owner}/${repo.name}`;
    const pull = `repos/${path}/pulls/${ref.iid}`;
    const current = () =>
      requestAs(Schema.Struct({ head: Schema.Struct({ sha: Schema.String }) }), login, cwd, pull);
    // WARNING: GitHub has no atomic head guard, so these checks race; replace them if it gains one.
    if (login.forge === "github") {
      const before = yield* current();
      if (!before.ok || before.value.head.sha !== head) {
        return {
          ok: false,
          message: `did not approve ${where} at ${head}: ${before.ok ? "SHA does not match HEAD" : before.reason}`,
          retryable: !before.ok && before.transient === true,
        };
      }
    }
    const approved = yield* login.forge === "gitlab"
      ? request(
          login,
          cwd,
          "POST",
          `projects/${encodeURIComponent(path)}/merge_requests/${ref.iid}/approve`,
          { sha: head },
        )
      : request(login, cwd, "POST", `${pull}/reviews`, {
          event: "APPROVE",
          commit_id: head,
        });
    if (approved.ok && login.forge === "github") {
      const after = yield* current();
      if (!after.ok || after.value.head.sha !== head) {
        const review = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.Finite }))(
          approved.value,
        );
        const withdrawn = Option.isSome(review)
          ? yield* request(login, cwd, "PUT", `${pull}/reviews/${review.value.id}/dismissals`, {
              message: `Reviewed ${head}; the PR head changed or could not be verified.`,
            })
          : { ok: false, reason: "GitHub did not return the approval id" };
        return {
          ok: false,
          message: `could not confirm approval of ${where} at ${head}: ${after.ok ? "SHA does not match HEAD" : after.reason}; ${withdrawn.ok ? "approval withdrawn" : `could not withdraw approval: ${withdrawn.reason}; approval may still be active; dismiss ${Option.isSome(review) ? `review ${review.value.id}` : "the review"} on GitHub`}`,
        };
      }
    }
    return approved.ok
      ? { ok: true, message: `approved ${where} at ${head}` }
      : {
          ok: false,
          message: `did not approve ${where} at ${head}: ${approved.reason}`,
          retryable: approved.transient === true,
        };
  });

export const findReviewNote = (
  login: ForgeLogin,
  project: string,
  ref: MrRef,
  signature: string,
  cwd: string,
) =>
  Effect.gen(function* () {
    const repo = threadRepo(login, project);
    const path = `${repo.owner}/${repo.name}`;
    const notes = yield* pagesAs(
      Schema.Struct({ body: Schema.String }),
      login,
      cwd,
      login.forge === "gitlab"
        ? `projects/${encodeURIComponent(path)}/merge_requests/${ref.iid}/notes`
        : `repos/${path}/issues/${ref.iid}/comments`,
    );
    return notes.ok
      ? {
          ok: true as const,
          value: Arr.some(
            notes.value,
            (note) => Str.split(Str.trimEnd(note.body), "\n").at(-1) === signature,
          ),
        }
      : notes;
  });

export const myMergeRequests = (login: ForgeLogin, project: string, cwd: string) =>
  Effect.gen(function* () {
    const me = yield* viewerLogin(login, cwd);
    if (me === null) {
      return [];
    }
    const http = yield* ForgeHttp;
    const seen = new Map<string, string>();
    for (const who of ["assignee", "author"] as const) {
      const listed = yield* http.ask(login, cwd, (provider, signal) =>
        Array.fromAsync(
          provider.threads.list(threadRepo(login, project), {
            kind: "pull_request",
            state: "open",
            [who]: me,
            perPage: 100,
            signal,
          }),
        ),
      );
      if (listed.ok) {
        for (const one of listed.value) {
          if (one.ref.number !== undefined && !seen.has(one.ref.number)) {
            seen.set(one.ref.number, one.title ?? "");
          }
        }
      }
    }
    return Arr.map([...seen], ([iid, title]) => ({ iid, title }));
  });
