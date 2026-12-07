// WARNING: a Project's handover is kept on the Project's own host, so every chat and harness reads the same one.
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Context, Effect, Layer, Option, Result, Schema, flow } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { epochMs } from "./time";
import type { TaskPost } from "./task-context";

export const CommitmentSchema = Schema.Struct({
  project: Schema.String,
  seq: Schema.Finite,
  id: Schema.String,
  text: Schema.String,
  task: Schema.NullOr(Schema.String),
  source: Schema.NullOr(Schema.String),
  awaiting: Schema.NullOr(Schema.String),
  opened: Schema.Struct({ at: Schema.String, by: Schema.String }),
  checked_at: Schema.String,
  replies: Schema.Array(
    Schema.Struct({
      at: Schema.String,
      by: Schema.String,
      text: Schema.String,
      post: Schema.optionalKey(Schema.String),
    }),
  ),
  closed: Schema.NullOr(
    Schema.Struct({
      at: Schema.String,
      by: Schema.String,
      outcome: Schema.Literals(["fulfilled", "cancelled"]),
      text: Schema.String,
    }),
  ),
});
export type Commitment = typeof CommitmentSchema.Type;

const CommitmentJson = Schema.fromJsonString(CommitmentSchema);
const encode = flow(Schema.encodeResult(CommitmentJson), Result.getOrThrow);
const decode = Schema.decodeOption(CommitmentJson);

export const COMMITMENTS = "collie/commitments";

export interface CommitmentsApi {
  readonly of: (project: string) => Effect.Effect<ReadonlyArray<Commitment>>;
  readonly put: (commitment: Commitment) => Effect.Effect<Commitment>;
}

export class Commitments extends Context.Service<Commitments, CommitmentsApi>()(
  "collie/Commitments",
) {}

export const commitmentsLayer = Layer.effect(Commitments)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = yield* Reactivity.Reactivity;
    return {
      of: (project) =>
        sql<{ readonly record: string }>`
          SELECT record FROM collie_commitments WHERE project = ${project} ORDER BY seq
        `.pipe(
          Effect.map((rows) => Arr.flatMap(rows, (row) => Option.toArray(decode(row.record)))),
          Effect.orDie,
        ),
      put: (commitment) =>
        sql`
          INSERT INTO collie_commitments (project, seq, record)
          VALUES (${commitment.project}, ${commitment.seq}, ${encode(commitment)})
          ON CONFLICT (project, seq) DO UPDATE SET record = excluded.record
        `.pipe(
          Effect.andThen(reactivity.invalidate([COMMITMENTS])),
          Effect.as(commitment),
          Effect.orDie,
        ),
    } satisfies CommitmentsApi;
  }),
);

export const commitmentsOf = (project: string) =>
  Commitments.use((commitments) => commitments.of(project));
export const writeCommitment = (commitment: Commitment) =>
  Commitments.use((commitments) => commitments.put(commitment));

// WARNING: staleness only asks for a recheck; age never closes a commitment.
export const STALE_AFTER_MS = 2 * 60 * 60 * 1000;
export const TURN_COMMITMENTS = 8;
const PAGE = 20;
const MOST = 50;

const ago = (ms: number) => {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  return minutes < 60
    ? `${minutes} min`
    : minutes < 48 * 60
      ? `${Math.round(minutes / 60)} h`
      : `${Math.round(minutes / (24 * 60))} days`;
};

const wordsOf = (text: string) =>
  new Set(
    Arr.filter(Str.split(Str.toLowerCase(text), /[^\p{L}\p{N}_-]+/u), (word) => word.length >= 4),
  );

const FOLLOW_UPS = 3;

// WARNING: what reached its Task since the last check and is not yet recorded on it: the follow-ups still to take in.
export const followUpsOf = (commitment: Commitment, posts: ReadonlyArray<TaskPost>) => {
  if (commitment.closed !== null) {
    return [];
  }
  const recorded = new Set(
    Arr.flatMap(commitment.replies, (one) => (one.post === undefined ? [] : [one.post])),
  );
  return Arr.filter(
    posts,
    (post) =>
      post.task === commitment.task &&
      post.kind !== "commitment" &&
      post.at > commitment.checked_at &&
      !recorded.has(post.id),
  );
};

const relevance = (commitment: Commitment, about: string) => {
  const asked = Str.toLowerCase(about);
  const named = Arr.some(
    [commitment.id, commitment.task, commitment.source],
    (ref) => ref !== null && pipe(asked, Str.includes(Str.toLowerCase(ref))),
  );
  const words = wordsOf(about);
  const shared = Arr.filter(
    [...wordsOf(`${commitment.text} ${commitment.awaiting ?? ""}`)],
    (word) => words.has(word),
  ).length;
  return (named ? 100 : 0) + shared;
};

const lineOf = (
  commitment: Commitment,
  now: number,
  posts: ReadonlyArray<TaskPost>,
  elsewhere: ReadonlyMap<string, string>,
) => {
  const filed = commitment.closed === null ? elsewhere.get(commitment.task ?? "") : undefined;
  const facts = [
    commitment.task === null ? null : `task ${commitment.task}`,
    commitment.source === null ? null : `from ${commitment.source}`,
    commitment.awaiting === null ? null : `awaiting ${commitment.awaiting}`,
    `opened ${pipe(commitment.opened.at, Str.slice(0, 10))} by ${commitment.opened.by}`,
  ];
  const since = now - epochMs(commitment.checked_at);
  const state =
    commitment.closed !== null
      ? `${commitment.closed.outcome} ${pipe(commitment.closed.at, Str.slice(0, 10))} by ${commitment.closed.by}: ${commitment.closed.text}`
      : since > STALE_AFTER_MS
        ? `last checked ${ago(since)} ago, stale: recheck its source`
        : `last checked ${ago(since)} ago`;
  return Arr.join(
    [
      `- ${commitment.id} · ${Arr.join(
        Arr.filter(facts, (one) => one !== null),
        " · ",
      )} · ${state}`,
      `  ${commitment.text}`,
      ...Arr.map(
        commitment.replies,
        (reply) =>
          `  reply ${reply.at} ${reply.by}${reply.post === undefined ? "" : ` (${reply.post})`}: ${reply.text}`,
      ),
      ...followUpLines(followUpsOf(commitment, posts)),
      ...(filed === undefined
        ? []
        : [`  its Task is filed in Project ${filed} now; read what reached it there`]),
    ],
    "\n",
  );
};

const followUpLines = (fresh: ReadonlyArray<TaskPost>) => [
  ...Arr.map(
    fresh.slice(-FOLLOW_UPS),
    (post) =>
      `  new on its Task: ${post.id} ${post.kind} by ${post.actor.by}${post.source?.run ? ` from ${post.source.run}` : ""}: ${post.text}`,
  ),
  ...(fresh.length > FOLLOW_UPS
    ? [`  (${fresh.length - FOLLOW_UPS} earlier new posts on its Task)`]
    : []),
  ...(fresh.length > 0 ? ["  record each with commitment_check and its post, once"] : []),
];

export interface HandoverAsked {
  readonly now: number;
  readonly about?: string | undefined;
  readonly task?: string | undefined;
  readonly source?: string | undefined;
  readonly closed?: boolean | undefined;
  readonly after?: number | undefined;
  readonly limit?: number | undefined;
  // WARNING: only the Tasks this host keeps; another Machine's Task is read there.
  readonly posts?: ReadonlyArray<TaskPost> | undefined;
  // WARNING: Task id to the Project it is filed in now, for open commitments whose Task left this one.
  readonly elsewhere?: ReadonlyMap<string, string> | undefined;
}

export const handoverText = (all: ReadonlyArray<Commitment>, asked: HandoverAsked) => {
  const posts = asked.posts ?? [];
  const waiting = (one: Commitment) => (followUpsOf(one, posts).length > 0 ? 50 : 0);
  const limit = Math.min(MOST, Math.max(1, asked.limit ?? PAGE));
  const matching = Arr.filter(
    all,
    (one) =>
      (asked.closed === true || one.closed === null) &&
      (asked.task === undefined || one.task === asked.task) &&
      (asked.source === undefined || pipe(one.source ?? "", Str.includes(asked.source))),
  );
  const about = asked.about;
  const ordered =
    about === undefined
      ? Arr.filter(matching, (one) => one.seq > (asked.after ?? 0))
      : [...matching].sort(
          (a, b) =>
            relevance(b, about) + waiting(b) - relevance(a, about) - waiting(a) ||
            epochMs(a.checked_at) - epochMs(b.checked_at) ||
            a.seq - b.seq,
        );
  const shown = ordered.slice(0, limit);
  const left = ordered.length - shown.length;
  const open = Arr.filter(all, (one) => one.closed === null).length;
  const head = `${open} open commitment(s)${about === undefined ? "" : ", most relevant first"}.`;
  const tail =
    left === 0
      ? "- complete: true"
      : about === undefined
        ? `- (${left} more) complete: false, next: ${shown.at(-1)?.seq ?? 0}; give it as "after"`
        : `- (${left} more not shown; collie_handover lists them all)`;
  return Arr.join(
    [
      head,
      ...Arr.map(shown, (one) => lineOf(one, asked.now, posts, asked.elsewhere ?? new Map())),
      tail,
    ],
    "\n",
  );
};
