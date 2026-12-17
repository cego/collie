import * as Num from "effect/Number";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";

import type {
  ApprovalWait,
  ChangeFile,
  ForgeChecks,
  Mergeability,
  MrUnavailable,
} from "../board-model";
import { epochMs } from "../time";

export type CommentKind = "person" | "bot" | "system";

export interface ForgeComment {
  readonly id: string;
  readonly url: string;
  readonly thread: string | null;
  readonly author: string;
  readonly kind: CommentKind;
  readonly at: string;
  readonly body: string;
  readonly file: string | null;
  readonly line: number | null;
}

export interface ReviewComment extends ForgeComment {
  readonly external: boolean;
  readonly answered: boolean;
}

export type ReviewRead =
  | {
      readonly ok: true;
      readonly login: string;
      readonly state: "open" | "merged" | "closed";
      readonly locked?: boolean;
      readonly head: string;
      readonly target?: string;
      readonly merged: { readonly sha: string; readonly by: string; readonly at: string } | null;
      readonly approved: boolean;
      readonly unapproved: string;
      readonly approvers: ReadonlyArray<string>;
      readonly changesRequested: boolean;
      readonly mergeable: Mergeability | null;
      readonly pipeline: ForgeChecks;
      readonly comments: ReadonlyArray<ReviewComment>;
      readonly approval?: ApprovalWait;
    }
  | { readonly ok: false; readonly reason: string };

// WARNING: GitHub's merge queue merges as these logins, on behalf of whoever queued the pull request.
export const QUEUE_MERGERS: ReadonlySet<string> = new Set([
  "github-merge-queue",
  "github-merge-queue[bot]",
]);

export type MergeAnswer =
  | { readonly _tag: "Merged"; readonly merged: string }
  | {
      readonly _tag: "MergedOutside";
      readonly sha: string;
      readonly by: string;
      readonly at: string;
    }
  | {
      readonly _tag: "AlreadyMerged";
      readonly merged: string;
      readonly head: string;
      readonly by: string;
      readonly at: string;
    }
  | { readonly _tag: "HeadMoved"; readonly head: string }
  | { readonly _tag: "TargetMoved"; readonly target: string }
  | { readonly _tag: "Refused"; readonly reason: string; readonly integration?: boolean }
  | { readonly _tag: "Transient"; readonly reason: string; readonly inFlight?: boolean };

export const mergeReadback: (
  expectedTarget: string | undefined,
  observed: { target: string; head: string; sha: string; by: string; at: string },
  ours: boolean,
) => MergeAnswer = (expectedTarget, { target, head, sha, by, at }, ours) => {
  if (expectedTarget !== undefined && target !== expectedTarget) {
    return { _tag: "MergedOutside", sha, by, at };
  }
  return ours
    ? { _tag: "Merged", merged: sha }
    : { _tag: "AlreadyMerged", merged: sha, head, by, at };
};

export function judgeComments(
  comments: ReadonlyArray<ForgeComment>,
  login: string,
  resolved: ReadonlySet<string>,
) {
  const timed = Arr.map(comments, (comment, at) => ({ comment, at, ms: epochMs(comment.at) }));
  const sorted = Arr.sortWith(
    timed,
    (value) => value,
    (a, b) => Num.sign(a.ms - b.ms || a.at - b.at),
  );
  const ordered = Arr.map(sorted, ({ comment }) => comment);
  const mine = Arr.flatMap(ordered, (comment, at) =>
    comment.author === login ? [{ comment, at }] : [],
  );
  return Arr.map(ordered, (comment, at) => ({
    ...comment,
    external: comment.kind === "person" && comment.author !== login,
    answered:
      (comment.thread !== null && resolved.has(comment.thread)) ||
      Arr.some(
        mine,
        (reply) =>
          (comment.thread !== null && reply.comment.thread === comment.thread && reply.at > at) ||
          links(reply.comment.body, comment.url),
      ),
  }));
}

// WARNING: Matches the whole url: `#note_1` is not linked by `#note_12`.
export function links(body: string, url: string) {
  return url !== "" && new RegExp(`${RegExp.escape(url)}(?!\\w)`).test(body);
}

export interface ForgeFile {
  readonly path: string;
  readonly oldPath: string;
  readonly status: ChangeFile["status"];
  readonly binary: boolean;
  readonly hunks: string;
  readonly omitted: string | null;
  readonly modes?: { readonly old: string | null; readonly new: string | null };
}

const counted = (hunks: string, sign: string) =>
  Arr.filter(Str.split(hunks, "\n"), (line) => pipe(line, Str.startsWith(sign))).length;

// WARNING: built as git writes it, so a reader that takes git's patches draws the rename, the new file or the binary itself.
export function changeFileOf(file: ForgeFile) {
  const before = file.status === "added" ? "/dev/null" : `a/${file.oldPath}`;
  const after = file.status === "deleted" ? "/dev/null" : `b/${file.path}`;
  const hunks = file.binary || file.omitted !== null ? "" : file.hunks;
  const lines = [`diff --git a/${file.oldPath} b/${file.path}`];
  if (file.status === "added") {
    lines.push(`new file mode ${file.modes?.new ?? "100644"}`);
  }
  if (file.status === "deleted") {
    lines.push(`deleted file mode ${file.modes?.old ?? "100644"}`);
  }
  if (file.status === "renamed") {
    lines.push(`rename from ${file.oldPath}`, `rename to ${file.path}`);
  }
  if (file.binary) {
    lines.push(`Binary files ${before} and ${after} differ`);
  } else if (hunks !== "") {
    lines.push(
      `--- ${before}`,
      `+++ ${after}`,
      pipe(hunks, Str.endsWith("\n")) ? pipe(hunks, Str.slice(0, -1)) : hunks,
    );
  }
  const unread = file.binary || file.omitted !== null;
  const returned: ChangeFile = {
    path: file.path,
    oldPath: file.oldPath,
    status: file.status,
    added: unread ? null : counted(hunks, "+"),
    removed: unread ? null : counted(hunks, "-"),
    patch: `${Arr.join(lines, "\n")}\n`,
    omitted: file.omitted,
  };
  return returned;
}

export const unavailable = (reason: string, transient?: boolean) => {
  const returned: MrUnavailable =
    transient === true
      ? { _tag: "Unavailable", reason, transient }
      : { _tag: "Unavailable", reason };
  return returned;
};

// WARNING: a revision is a commit id, at least as long as git's shortest, so no text reaches a forge's path.
export const REVISION = /^[0-9a-f]{7,40}$/;

export const shortSha = (sha: string) => pipe(sha, Str.slice(0, 7));
