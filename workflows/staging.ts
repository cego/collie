import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import {
  Children,
  ClaimedSchema,
  FindingSchema,
  Host,
  RollbackReadSchema,
  StageReadSchema,
  WorkflowError,
  ask,
  mrSet,
} from "collie";
import type { ActionFacts, ChildAsk, JobLink, ShipGrant } from "collie";
import { Effect, Schema, Option } from "effect";
import * as Activity from "effect/workflow/Activity";

export const short = (sha: string) => pipe_(sha, Str.slice(0, 8));

export const nth = (name: string, n: number) => (n === 1 ? name : `${name}-${n}`);

export const quoted = (jobs: ReadonlyArray<string>) =>
  Arr.join(
    Arr.map(jobs, (job) => `\`${job}\``),
    ", ",
  );

export const plays = (jobs: ReadonlyArray<JobLink>) =>
  Arr.join(
    Arr.map(jobs, (job) => `\`${job.name}\` at ${job.url}`),
    ", ",
  );

const CLEARANCE_CHARS = 400;

export const fitting = (...forms: Arr.NonEmptyReadonlyArray<ReadonlyArray<string>>) =>
  Option.getOrElse(
    Arr.findFirst(
      forms,
      (form) => Arr.fromIterable(Arr.join(form, "; ")).length <= CLEARANCE_CHARS,
    ),
    () => Arr.lastNonEmpty(forms),
  );

const verdict = {
  verdict: Schema.Literals(["clean", "findings"]),
  findings: Schema.optionalKey(Schema.Array(FindingSchema)),
};

export const Assessed = Schema.Struct({
  ...verdict,
  is_package: Schema.Boolean.annotate({
    description: "true where this repository publishes from its tag pipeline and deploys nowhere",
  }),
  kind_evidence: Schema.optionalKey(Schema.String).annotate({
    description: "what said it is a package or an application",
  }),
  stage_jobs: Schema.optionalKey(
    Schema.Struct({
      merge_request: Schema.Array(Schema.String),
      tag: Schema.Array(Schema.String),
    }),
  ).annotate({
    description: "an application's stage deploy jobs, of a merge request's pipeline and a tag's",
  }),
  applications: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "every application this release deploys, by the name its deploy jobs give it (spilnu for stage:spilnu); empty for a package",
  }),
});

export const StagedMergeRequest = Schema.Struct({
  ...verdict,
  stage_jobs: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "the stage deploy and stage check jobs of the merge request's pipeline you played or checked",
  }),
});

export const RolledBack = Schema.Struct({
  ...verdict,
  stage: Schema.optionalKey(Schema.String).annotate({ description: "the release stage runs now" }),
});

const ADOPTING = "the claim is already the operator's own";

export interface ClaimWords {
  readonly adopt: string;
  readonly unclaimed: (why: string, retaining: boolean) => string;
  readonly again: string;
  readonly without: string;
  readonly finish: string;
  readonly went: (why: string, retaining: boolean) => string;
  // WARNING: which answers are the human's say, under which grant, so no Manager gives them on its own.
  readonly humansSay?: { readonly grant: ShipGrant; readonly on: "all" | "without" };
}

export interface Deploys {
  readonly applications: ReadonlyArray<string>;
  readonly jobs: ReadonlyArray<string>;
}

export const claiming =
  <R>(options: {
    readonly runId: string;
    readonly cwd: string;
    readonly deploys: Deploys;
    readonly words: ClaimWords;
    readonly park: (reason: string) => Effect.Effect<never, never, R>;
  }) =>
  (
    name: string,
    how: { readonly deploys?: Deploys; readonly free?: boolean; readonly retaining?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      const host = yield* Host;
      const { runId, cwd, words } = options;
      const deploys = how.deploys ?? options.deploys;
      // WARNING: a claim given back mid-Run must not be taken again on replay, so it is journaled.
      const attempt = (at: string, n: number) =>
        Effect.gen(function* () {
          const take = (step: string, adopting: Effect.Effect<boolean, WorkflowError>) =>
            Activity.make({
              name: step,
              success: ClaimedSchema,
              error: WorkflowError,
              execute: host.claim({
                runId,
                cwd,
                adopting,
                deploys,
                free: how.free ?? false,
                say: (line) => host.record(runId, line),
              }),
            });
          const first = yield* take(at, Effect.fail(new WorkflowError({ reason: ADOPTING }))).pipe(
            Effect.result,
          );
          if (first._tag === "Success") {
            return first.success;
          }
          if (first.failure.reason !== ADOPTING) {
            return { unresolved: first.failure.reason };
          }
          const adopt = yield* ask({
            name: nth("adopt-claim", n),
            ...(words.humansSay?.on === "all" && { humansSay: words.humansSay.grant }),
            prompt: words.adopt,
            options: [
              "yes",
              { id: "no", detail: "Leaves the other holder's work untouched.", recommended: true },
            ],
          });
          return yield* take(`${at}.adopt`, Effect.succeed(adopt === "yes")).pipe(
            Effect.catch((failed) => Effect.succeed({ unresolved: failed.reason })),
          );
        });
      for (let n = 1; ; n++) {
        const at = nth(name, n);
        const held = yield* attempt(at, n);
        if ("slugs" in held) {
          return held;
        }
        if ("none" in held) {
          yield* Activity.make({
            name: `${at}.none`,
            execute: host.record(runId, `no Helle claim to take: ${held.none}`),
          });
          return { slugs: [] };
        }
        const answer = yield* ask({
          name: `${at}.unclaimed`,
          prompt: words.unclaimed(held.unresolved, how.retaining ?? false),
          ...(words.humansSay?.on === "all" && { humansSay: words.humansSay.grant }),
          options: [
            { id: words.again, recommended: true },
            words.humansSay === undefined
              ? words.without
              : { id: words.without, humansSay: words.humansSay.grant },
            words.finish,
          ],
        });
        if (answer === words.again) {
          continue;
        }
        if (how.retaining !== true) {
          yield* Activity.make({
            name: `${at}.give-back`,
            execute: Effect.flatMap(host.release(runId), (kept) =>
              kept.length === 0
                ? Effect.void
                : options.park(
                    `Helle would not take back ${Arr.join(kept, ", ")}, which this Run still holds, so it neither finishes nor goes on without its claims`,
                  ),
            ),
          });
        }
        if (answer === words.finish) {
          return null;
        }
        yield* Activity.make({
          name: `${at}.went`,
          execute: host.record(runId, words.went(held.unresolved, how.retaining ?? false)),
        });
        return { slugs: [] };
      }
    });

export const staging = <R1, R2>(options: {
  readonly runId: string;
  readonly cwd: string;
  readonly jobs: ReadonlyArray<string>;
  readonly links?: boolean;
  readonly stage: (
    name: string,
    head: string,
    jobs: ReadonlyArray<string>,
  ) => Effect.Effect<typeof StagedMergeRequest.Type, WorkflowError, R1>;
  readonly unstage: (
    name: string,
    head: string,
    failure: string,
    jobs: ReadonlyArray<string>,
  ) => Effect.Effect<unknown, WorkflowError, R2>;
}) => {
  const { runId, cwd } = options;
  let reached: ReadonlyArray<string> = [];
  let undiscovered = false;
  const heads: Array<string> = [];
  const played = new Set<string>();
  return {
    put: (name: string, head: string, only: ReadonlyArray<string> = options.jobs) =>
      Effect.gen(function* () {
        const host = yield* Host;
        const staged = yield* options.stage(name, head, only);
        heads.push(head);
        for (const job of only) {
          played.add(job);
        }
        const jobs = [...new Set([...only, ...(staged.stage_jobs ?? [])])];
        const read = yield* Activity.make({
          name: `${name}.read`,
          success: StageReadSchema,
          execute: host.readStage({ runId, cwd, head, jobs, links: options.links ?? false }),
        });
        const named = read.environments;
        if (named === undefined) {
          undiscovered = true;
        } else {
          reached = [...new Set([...reached, ...named])];
        }
        return { read, jobs };
      }),
    off: (name: string, failure: string, failing: string) =>
      Effect.gen(function* () {
        const host = yield* Host;
        yield* options.unstage(name, heads.at(-1) ?? "", failure, [...played]);
        if (undiscovered) {
          return yield* new WorkflowError({
            reason: `${failing}. Its rollback is not shown: stage environments could not be discovered`,
          });
        }
        const back = yield* Activity.make({
          name: `${name}.read`,
          success: RollbackReadSchema,
          execute: host.readRollback({ runId, cwd, off: [...heads], environments: reached }),
        });
        if (back._tag === "Unshown") {
          return yield* new WorkflowError({
            reason: `${failing}. Its rollback is not shown: ${back.why}`,
          });
        }
      }),
  };
};

export interface SetMember {
  readonly id: string;
  readonly target: string;
  readonly url: string;
  readonly checkout?: string;
}

const PRIMES: Array<number> = [];
for (let n = 2; PRIMES.length < 64; n++) {
  if (Arr.every(PRIMES, (prime) => n % prime !== 0)) {
    PRIMES.push(n);
  }
}
const fraction32 = (x: number) => ((x - Math.floor(x)) * 2 ** 32) >>> 0;
const ROUND = Arr.map(PRIMES, (prime) => fraction32(Math.cbrt(prime)));
const START = Arr.map(Arr.take(PRIMES, 8), (prime) => fraction32(Math.sqrt(prime)));
const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

const sha256 = (text: string) => {
  const bytes: Array<number> = [];
  for (let at = 0; at < text.length; at++) {
    const unit = Option.getOrElse(Str.charCodeAt(text, at), () => 0);
    bytes.push(unit >>> 8, unit & 0xff);
  }
  const bits = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) {
    bytes.push(0);
  }
  for (let shift = 56; shift >= 0; shift -= 8) {
    bytes.push(Math.floor(bits / 2 ** shift) & 0xff);
  }
  const hash = [...START];
  for (let block = 0; block < bytes.length; block += 64) {
    const w: Array<number> = [];
    for (let i = 0; i < 64; i++) {
      const word = (k: number) => w[i - k]!;
      w.push(
        i < 16
          ? (bytes[block + 4 * i]! << 24) |
              (bytes[block + 4 * i + 1]! << 16) |
              (bytes[block + 4 * i + 2]! << 8) |
              bytes[block + 4 * i + 3]!
          : (word(16) +
              (rotr(word(15), 7) ^ rotr(word(15), 18) ^ (word(15) >>> 3)) +
              word(7) +
              (rotr(word(2), 17) ^ rotr(word(2), 19) ^ (word(2) >>> 10))) |
              0,
      );
    }
    const v = [...hash];
    for (let i = 0; i < 64; i++) {
      const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0] = v;
      const t1 =
        (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + ROUND[i]! + w[i]!) |
        0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      v.splice(0, 8, (t1 + t2) | 0, a, b, c, (d + t1) | 0, e, f, g);
    }
    for (let i = 0; i < 8; i++) {
      hash[i] = (hash[i]! + v[i]!) | 0;
    }
  }
  return Arr.join(
    Arr.map(hash, (word) => pipe_((word >>> 0).toString(16), Str.padStart(8, "0"))),
    "",
  );
};

// WARNING: the id's SHA-256 keeps two merge request ids apart; the capped slug alone would not.
export const invocationFor = (workflow: "release" | "stage" | "tag", member: SetMember) =>
  workflow === "tag"
    ? `tag-${sha256(member.id)}`
    : `${workflow}-${pipe_(member.id, Str.replaceAll(/[^a-z0-9]+/g, "-"), Str.slice(0, 40))}-${sha256(member.id)}`;

export const startedWithOne = (facts: ActionFacts) => {
  const set = mrSet(facts.diffTarget ?? "");
  return set === null || ("mrs" in set && set.mrs.length === 1);
};

export const runOn = (
  workflow: "release" | "stage",
  member: SetMember,
  phase?: "merge" | "tag",
  together?: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const children = yield* Children;
    const input: ChildAsk["input"] =
      phase === "merge"
        ? { mr: member.target, merge_only: true }
        : together === undefined
          ? { mr: member.target }
          : { mr: member.target, together };
    const ask = {
      invocation: invocationFor(phase === "tag" ? "tag" : workflow, member),
      workflow: "self",
      input,
    };
    const child = yield* children
      .start(
        member.checkout === undefined ? ask : { ...ask, options: { workspace: member.checkout } },
      )
      .pipe(Effect.result);
    if (child._tag === "Failure") {
      return { ok: false, said: `not started: ${child.failure.reason}` };
    }
    return yield* children.result(child.success).pipe(
      Effect.match({
        onSuccess: (value) => ({ ok: true, said: String(value) }),
        onFailure: (failure) => ({ ok: false, said: failure.reason }),
      }),
    );
  });
