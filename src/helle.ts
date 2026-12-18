// WARNING: The wait runs in the runner before any agent starts, so a queue of hours costs no model tokens.
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { Data, Effect, Exit, FileSystem, Schema } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { HELLE_URL } from "./helle-url";

const reason = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export class HelleError extends Data.TaggedError("HelleError")<{
  readonly message: string;
}> {}

export const isHelleConnectionFailure = (message: string) =>
  /^helle credentials:|answered (?:401|403)\b/i.test(message);

const failed = (message: string) => new HelleError({ message });

const REQUEST_MS = 15_000;
const POLL_MS = 30_000;

export interface HelleCredentials {
  url: string;
  token: string;
}

export interface HelleClaim {
  slug: string;
  claim: "mine" | "adopted";
}

export const HelleClaimSchema = Schema.Struct({
  slug: Schema.String,
  claim: Schema.Literals(["mine", "adopted"]),
});

const Me = Schema.Struct({ user_id: Schema.String });
const Member = Schema.Struct({
  user_id: Schema.String,
  display_name: Schema.optionalKey(Schema.String),
});
const Project = Schema.Struct({
  slug: Schema.String,
  group: Schema.optionalKey(Schema.NullOr(Schema.String)),
  shorthand: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  holder: Schema.optionalKey(Schema.NullOr(Member)),
  queue: Schema.optionalKey(Schema.NullOr(Schema.Array(Member))),
});
const Projects = Schema.Array(Project);
const Claimed = Schema.Struct({ position: Schema.Finite, already_queued: Schema.Boolean });

export interface HelleProject extends Schema.Schema.Type<typeof Project> {}

export const envFileValues = (text: string) => {
  const values = new Map<string, string>();
  for (const line of Str.split(text, "\n")) {
    const entry = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (entry) {
      values.set(entry[1]!, pipe(entry[2]!, Str.replaceAll(/^["']|["']$/g, "")));
    }
  }
  return values;
};

// WARNING: A missing file or token is a refusal, never 'no Helle project': Helle could not be asked.
export const credentials = Effect.fn("Helle.credentials")(function* (where: {
  home: string;
  envFile?: string | null;
  url?: string | null;
}) {
  const file = where.envFile ?? `${where.home}/.config/helle/env`;
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs
    .readFileString(file)
    .pipe(Effect.mapError(() => failed(`helle credentials: cannot read ${file}`)));
  const token = envFileValues(text).get("HELLE_API_TOKEN");
  if (!token) {
    return yield* failed(`helle credentials: no HELLE_API_TOKEN in ${file}`);
  }
  return { url: where.url ?? HELLE_URL, token } satisfies HelleCredentials;
});

// WARNING: Every non-2xx fails, so a Helle that cannot answer stops the Run rather than skipping the gate.
const call = Effect.fn("Helle.call")(function* <S extends Schema.Top>(
  creds: HelleCredentials,
  method: "GET" | "POST",
  path: string,
  schema: S,
) {
  const what = `helle ${method} ${path}`;
  const url = `${creds.url}/api/v1${path}`;
  const request = (
    method === "POST"
      ? HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe({}))
      : HttpClientRequest.get(url)
  ).pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${creds.token}`));
  const response = yield* HttpClient.execute(request).pipe(
    Effect.timeout(REQUEST_MS),
    Effect.mapError((cause) =>
      cause._tag === "TimeoutError"
        ? failed(`${what} was not answered within ${REQUEST_MS}ms`)
        : failed(`${what}: ${reason(cause)}`),
    ),
  );
  if (response.status < 200 || response.status >= 300) {
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    return yield* failed(`${what} answered ${response.status}: ${pipe(body, Str.slice(0, 200))}`);
  }
  const body = yield* response.json.pipe(Effect.mapError((c) => failed(`${what}: ${reason(c)}`)));
  return yield* Schema.decodeEffect(schema)(body).pipe(
    Effect.mapError((c) => failed(`${what}: ${String(c)}`)),
  );
}, Effect.provide(FetchHttpClient.layer));

export const helleMe = (creds: HelleCredentials) => call(creds, "GET", "/me", Me);

export const helleProjects = (creds: HelleCredentials) => call(creds, "GET", "/projects", Projects);

export const helleProject = (creds: HelleCredentials, slug: string) =>
  call(creds, "GET", `/projects/${slug}`, Project);

export const claimProject = (creds: HelleCredentials, slug: string) =>
  call(creds, "POST", `/projects/${slug}/claim`, Claimed);

export const releaseClaim = (creds: HelleCredentials, slug: string) =>
  call(creds, "POST", `/projects/${slug}/release`, Schema.Unknown);

export type Resolution =
  | { _tag: "Project"; slug: string }
  | { _tag: "None" }
  | { _tag: "Ambiguous"; slugs: Array<string> };

const answersTo = (project: HelleProject, name: string) =>
  Arr.some(
    [project.slug, ...(project.shorthand ?? [])],
    (one) => Str.toLowerCase(one) === Str.toLowerCase(name),
  );

// WARNING: Group case is Helle's own typing and never decides a match.
export function resolveProject(
  projects: ReadonlyArray<HelleProject>,
  repositoryPath: string | null,
  repoName: string,
) {
  const path =
    Option.getOrUndefined(
      Option.map(Option.fromNullishOr(repositoryPath), (present_) => Str.toLowerCase(present_)),
    ) ?? "";
  // WARNING: The remote names the repository, not the checkout's clone, which a roaming Run names by a hash.
  const name =
    Option.getOrUndefined(
      Option.map(Option.fromNullishOr(repositoryPath), (present__) =>
        Str.split(present__, "/").pop(),
      ),
    ) || repoName;
  const byGroup = Arr.filter(projects, (p) =>
    Boolean(
      p.group &&
      answersTo(p, name) &&
      pipe(path, Str.endsWith(`/${Str.toLowerCase(p.group)}/${Str.toLowerCase(name)}`)),
    ),
  );
  const matched = byGroup.length > 0 ? byGroup : Arr.filter(projects, (p) => answersTo(p, name));
  if (matched.length === 1) {
    const returned: Resolution = { _tag: "Project", slug: matched[0]!.slug };
    return returned;
  }
  if (matched.length === 0) {
    const returned: Resolution = { _tag: "None" };
    return returned;
  }
  const returned: Resolution = { _tag: "Ambiguous", slugs: Arr.map(matched, (p) => p.slug) };
  return returned;
}

export type Needed =
  | { _tag: "Projects"; slugs: Array<string> }
  | { _tag: "None"; why: string }
  | { _tag: "Unresolved"; why: string };

export interface Deploys {
  repositoryPath: string | null;
  repoName: string;
  applications: ReadonlyArray<string>;
  jobs: ReadonlyArray<string>;
  declared: ReadonlyArray<string> | null;
}

// WARNING: The first path segment is the forge's host, which no Helle group names.
const groupOf = (repositoryPath: string | null) =>
  Option.getOrUndefined(
    Option.map(Option.fromNullishOr(repositoryPath), (present) =>
      Arr.join(Str.split(Str.toLowerCase(present), "/").slice(1, -1), "/"),
    ),
  ) ?? null;

const inGroupOf = (projects: ReadonlyArray<HelleProject>, repositoryPath: string | null) => {
  const group = groupOf(repositoryPath);
  return (name: string) =>
    Arr.filter(
      projects,
      (p) =>
        group !== null &&
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(p.group), (present___) => Str.toLowerCase(present___)),
        ) === group &&
        answersTo(p, name),
    );
};

const partsOf = (job: string) => Str.split(job, /[:/\s]+/);

const twice = (name: string, found: ReadonlyArray<HelleProject>) =>
  `${name} names ${found.length} Helle projects: ${Arr.join(
    Arr.map(found, (p) => p.slug),
    ", ",
  )}`;

// WARNING: Anything it cannot settle is Unresolved, never an empty set.
export function resolveProjects(projects: ReadonlyArray<HelleProject>, release: Deploys) {
  if (release.declared !== null) {
    const slugs = new Set<string>();
    const unknown: Array<string> = [];
    for (const entry of release.declared) {
      const found = Arr.filter(projects, (p) => answersTo(p, entry));
      if (found.length > 1) {
        const returned: Needed = {
          _tag: "Unresolved",
          why: `.collie/helle.json's ${twice(entry, found)}`,
        };
        return returned;
      }
      if (found.length === 0) {
        unknown.push(entry);
      } else {
        slugs.add(found[0]!.slug);
      }
    }
    const returned: Needed =
      unknown.length > 0
        ? {
            _tag: "Unresolved",
            why: `.collie/helle.json names ${Arr.join(unknown, ", ")}, which Helle does not know`,
          }
        : { _tag: "Projects", slugs: [...slugs].sort() };
    return returned;
  }
  const own = resolveProject(projects, release.repositoryPath, release.repoName);
  if (own._tag === "Ambiguous") {
    const returned: Needed = {
      _tag: "Unresolved",
      why: `helle has ${own.slugs.length} projects matching ${release.repoName}: ${Arr.join(own.slugs, ", ")}`,
    };
    return returned;
  }
  if (own._tag === "Project") {
    const returned: Needed = { _tag: "Projects", slugs: [own.slug] };
    return returned;
  }
  const group = groupOf(release.repositoryPath);
  const inGroup = inGroupOf(projects, release.repositoryPath);
  const slugs = new Set<string>();
  for (const application of release.applications) {
    const found = inGroup(application);
    if (found.length > 1) {
      const returned: Needed = {
        _tag: "Unresolved",
        why: `the application ${twice(application, found)}`,
      };
      return returned;
    }
    if (found.length === 0) {
      const returned: Needed = {
        _tag: "Unresolved",
        why: `no Helle project in ${group ?? release.repoName}'s group for the application ${application}`,
      };
      return returned;
    }
    slugs.add(found[0]!.slug);
  }
  for (const job of release.jobs) {
    for (const part of partsOf(job)) {
      const found = inGroup(part);
      if (found.length > 1) {
        const returned: Needed = {
          _tag: "Unresolved",
          why: `the deploy job ${job}'s ${twice(part, found)}`,
        };
        return returned;
      }
      if (found.length === 1) {
        slugs.add(found[0]!.slug);
      }
    }
  }
  if (slugs.size === 0) {
    const returned: Needed = {
      _tag: "None",
      why: `no Helle project for ${release.repoName}, its applications or its deploy jobs`,
    };
    return returned;
  }
  const returned: Needed = { _tag: "Projects", slugs: [...slugs].sort() };
  return returned;
}

function positionOf(project: HelleProject, user: string) {
  if (project.holder?.user_id === user) {
    return 0;
  }
  const at = Option.getOrElse(
    Arr.findFirstIndex(project.queue ?? [], (member) => member.user_id === user),
    () => -1,
  );
  return at < 0 ? null : at + 1;
}

function holderOf(project: HelleProject, user: string) {
  if (project.holder?.user_id === user) {
    return null;
  }
  const other = Option.getOrUndefined(
    Arr.findFirst(
      [project.holder, ...(project.queue ?? [])],
      (member) => member != null && member.user_id !== user,
    ),
  );
  return other ? (other.display_name ?? other.user_id) : null;
}

export interface HelleWhere {
  home: string;
  envFile?: string | null;
  url?: string | null;
  repositoryPath: string | null;
  repoName: string;
  deploys: Pick<Deploys, "applications" | "jobs"> | null;
  declared: ReadonlyArray<string> | null;
}

const neededOf = Effect.fn("Helle.neededOf")(function* (
  projects: ReadonlyArray<HelleProject>,
  where: HelleWhere,
) {
  if (where.deploys !== null || where.declared !== null) {
    return resolveProjects(projects, {
      repositoryPath: where.repositoryPath,
      repoName: where.repoName,
      applications: where.deploys?.applications ?? [],
      jobs: where.deploys?.jobs ?? [],
      declared: where.declared,
    });
  }
  const resolved = resolveProject(projects, where.repositoryPath, where.repoName);
  if (resolved._tag === "Ambiguous") {
    return yield* failed(
      `helle has ${resolved.slugs.length} projects matching ${where.repoName}: ${Arr.join(resolved.slugs, ", ")} — say which`,
    );
  }
  return resolved._tag === "Project"
    ? ({ _tag: "Projects", slugs: [resolved.slug] } satisfies Needed)
    : ({ _tag: "None", why: `no Helle project for ${where.repoName}` } satisfies Needed);
});

export const HoldersSchema = Schema.Union([
  Schema.TaggedStruct("Read", {
    projects: Schema.Array(
      Schema.Struct({ slug: Schema.String, holder: Schema.NullOr(Schema.String) }),
    ),
    applications: Schema.Array(
      Schema.Struct({ name: Schema.String, needs: Schema.Array(Schema.String) }),
    ),
    jobs: Schema.Array(
      Schema.Struct({ name: Schema.String, applications: Schema.Array(Schema.String) }),
    ),
  }),
  Schema.TaggedStruct("Unresolved", { why: Schema.String }),
]);
export type Holders = typeof HoldersSchema.Type;

export const helleHolders = Effect.fn("Helle.holders")(function* (where: HelleWhere) {
  const creds = yield* credentials(where);
  const projects = yield* helleProjects(creds);
  const needed = yield* neededOf(projects, where);
  if (needed._tag !== "Projects") {
    const returned: Holders = { _tag: "Unresolved", why: needed.why };
    return returned;
  }
  const me = yield* helleMe(creds);
  const read: Array<{ slug: string; holder: string | null }> = [];
  for (const slug of needed.slugs) {
    read.push({ slug, holder: holderOf(yield* helleProject(creds, slug), me.user_id) });
  }
  const applications = where.deploys?.applications ?? [];
  const inGroup = inGroupOf(projects, where.repositoryPath);
  const names = (application: string, part: string) =>
    Str.toLowerCase(part) === Str.toLowerCase(application) ||
    Arr.some(inGroup(application), (own) => answersTo(own, part));
  const returned: Holders = {
    _tag: "Read",
    projects: read,
    applications: Arr.map(applications, (name) => {
      const needs = resolveProjects(projects, {
        repositoryPath: where.repositoryPath,
        repoName: where.repoName,
        applications: [name],
        jobs: [],
        declared: where.declared,
      });
      return { name, needs: needs._tag === "Projects" ? needs.slugs : [] };
    }),
    jobs: Arr.map(where.deploys?.jobs ?? [], (name) => ({
      name,
      applications: Arr.filter(applications, (application) =>
        Arr.some(partsOf(name), (part) => names(application, part)),
      ),
    })),
  };
  return returned;
});

export interface HelleGate<E, R> extends HelleWhere {
  free?: boolean;
  claimed: ReadonlyArray<HelleClaim>;
  record: (claim: HelleClaim) => Effect.Effect<void, E, R>;
  forget: (slug: string) => Effect.Effect<void, E, R>;
  out: (line: string) => Effect.Effect<void, E, R>;
  ask: (question: string) => Effect.Effect<string | null, E, R>;
  queued?: (slug: string, position: number) => Effect.Effect<void, E, R>;
  ended?: () => Effect.Effect<void, E, R>;
  pollMs?: number;
}

export type Held =
  | { _tag: "Held"; slugs: Array<string>; left?: Array<{ slug: string; holder: string }> }
  | { _tag: "None"; why: string }
  | { _tag: "Unresolved"; why: string };

const AFFIRMATIVE = /^(y|yes)$/i;

// WARNING: Projects are held in a fixed order and never waited for while a later one is held, so overlapping Runs cannot deadlock.
export const waitForHelle = <E, R>(gate: HelleGate<E, R>) =>
  gateOf(gate).pipe(
    Effect.onExit((exit) =>
      gate.ended === undefined || Exit.hasInterrupts(exit) ? Effect.void : gate.ended(),
    ),
  );

const gateOf = Effect.fn("Helle.waitForHelle")(function* <E, R>(gate: HelleGate<E, R>) {
  const creds = yield* credentials(gate);
  const projects = yield* helleProjects(creds);
  const needed = yield* neededOf(projects, gate);
  if (needed._tag !== "Projects") {
    const returned: Held = needed;
    return returned;
  }
  const me = yield* helleMe(creds);
  const recorded = new Set(Arr.map(gate.claimed, (one) => one.slug));
  let adopting: boolean | null = null;

  const takeOver = Effect.fn("Helle.takeOver")(function* (slug: string) {
    adopting ??= AFFIRMATIVE.test(
      Option.getOrUndefined(
        Option.map(
          Option.fromNullishOr(
            yield* gate.ask(
              `You already hold or are queued for the Helle project ${slug}. Take that claim over, and release it when the Run is done? [y/N]`,
            ),
          ),
          (present____) => Str.trim(present____),
        ),
      ) ?? "",
    );
    if (!adopting) {
      return yield* failed(`the Helle claim on ${slug} was already yours and was not taken over`);
    }
    yield* gate.record({ slug, claim: "adopted" });
    recorded.add(slug);
  });

  if (gate.free) {
    const slugs: Array<string> = [];
    const left: Array<{ slug: string; holder: string }> = [];
    for (const slug of needed.slugs) {
      const holder = holderOf(yield* helleProject(creds, slug), me.user_id);
      if (holder !== null) {
        left.push({ slug, holder });
        continue;
      }
      const claimed = yield* claimProject(creds, slug);
      if (claimed.already_queued && !recorded.has(slug)) {
        yield* takeOver(slug);
      } else if (!recorded.has(slug)) {
        yield* gate.record({ slug, claim: "mine" });
      }
      recorded.add(slug);
      if (claimed.position === 0) {
        yield* gate.out(`✓ this Run holds ${slug}`);
        slugs.push(slug);
        continue;
      }
      const taker = holderOf(yield* helleProject(creds, slug), me.user_id);
      yield* releaseClaim(creds, slug);
      yield* gate.forget(slug);
      recorded.delete(slug);
      left.push({ slug, holder: taker ?? "someone" });
    }
    const returned: Held = { _tag: "Held", slugs, left };
    return returned;
  }

  const hold = Effect.fn("Helle.hold")(function* (slug: string) {
    // WARNING: Claimed on every entry, resume included: the Run may have fallen out of a queue while not running.
    const claimed = yield* claimProject(creds, slug);
    if (claimed.already_queued && !recorded.has(slug)) {
      yield* takeOver(slug);
    } else if (!recorded.has(slug)) {
      yield* gate.record({ slug, claim: "mine" });
    }
    recorded.add(slug);

    let said: number | null = null;
    let position = claimed.position;
    while (true) {
      if (position !== said) {
        yield* gate.out(
          position === 0
            ? `✓ this Run holds ${slug}`
            : `⏳ waiting for ${slug} — position ${position}`,
        );
        said = position;
      }
      if (position === 0) {
        return;
      }
      if (gate.queued !== undefined) {
        yield* gate.queued(slug, position);
      }
      yield* Effect.sleep(gate.pollMs ?? POLL_MS);
      // WARNING: Not in the queue any more: keep the last known position rather than a place it does not have.
      position = positionOf(yield* helleProject(creds, slug), me.user_id) ?? position;
    }
  });

  // WARNING: Give back a claim on a later project before waiting for an earlier one.
  while (true) {
    const positions: Array<number | null> = [];
    for (const slug of needed.slugs) {
      positions.push(positionOf(yield* helleProject(creds, slug), me.user_id));
    }
    const from = Option.getOrElse(
      Arr.findFirstIndex(needed.slugs, (slug, i) => !recorded.has(slug) || positions[i] !== 0),
      () => -1,
    );
    if (from < 0) {
      break;
    }
    const later = Arr.filter(needed.slugs, (_, i) => i > from && positions[i] !== null);
    for (const slug of later) {
      if (!recorded.has(slug)) {
        yield* takeOver(slug);
      }
    }
    if (later.length > 0) {
      yield* gate.out(
        `⚠ this Run does not hold ${needed.slugs[from]}, so it gives back ${Arr.join(later, ", ")} to take them again in order`,
      );
    }
    for (const slug of later) {
      yield* releaseClaim(creds, slug);
      yield* gate.forget(slug);
      recorded.delete(slug);
    }
    for (const slug of needed.slugs.slice(from)) {
      yield* hold(slug);
    }
  }
  const returned: Held = { _tag: "Held", slugs: needed.slugs };
  return returned;
});
