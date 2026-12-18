import type { Cause } from "effect";
import {
  Clock,
  Context,
  Data,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schema,
  Semaphore,
  Schedule,
  Stream,
  Struct,
} from "effect";
import type { Types } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  Artefact,
  RegisterArtefact,
  SLOTS_PER_MS,
  isProjectOwner,
  ownerOf,
} from "./artefact-model";
import type { ArtefactMatches, ArtefactSearch } from "./artefact-model";
import { ATTACHMENT_BYTES, mediaTypeOf, sha256Hex } from "./attachments";
import { HostRefused, PART_BYTES, RequestConflict } from "./board-model";
import { AuditLine } from "./audit";
import type { RunFacts } from "./runs";
import { epochMs, isoAt, nowIso } from "./time";
import type { PlatformError } from "effect/PlatformError";
import { HeldRecords, StoreWrites } from "./store-writes";
import type { RecordTopic } from "./store-writes";
import { refreshJobs } from "./artefact-refresh";
import { narrativeReports } from "./narrative-reports";

const json = Schema.fromJsonString(Artefact);
const decodeOne = Schema.decodeEffect(json);
const encodeOne = Schema.encodeEffect(json);
const decode = (data: string) =>
  decodeOne(data).pipe(
    Effect.map((item) =>
      item.owner === undefined && item.run !== undefined ? { ...item, owner: item.run } : item,
    ),
    Effect.orDie,
  );
const encode = (item: Artefact) => encodeOne(item).pipe(Effect.orDie);
const refused = (reason: string) => new HostRefused({ reason });
type CopyFailure = HostRefused | PlatformError | Cause.TimeoutError;
const reasonOf = (error: CopyFailure) =>
  error._tag === "HostRefused" ? error.reason : error.message;
const availabilityOf = (error: CopyFailure) =>
  error._tag !== "PlatformError"
    ? "refresh-failed"
    : error.reason._tag === "NotFound"
      ? "missing"
      : error.reason._tag === "PermissionDenied"
        ? "denied"
        : "refresh-failed";
const ASKED = Schema.fromJsonString(RegisterArtefact);
const JSON_TEXT = Schema.fromJsonString(Schema.Json);
export type Owner = Pick<RunFacts, "id" | "dir">;
export const projectOwner: (stateDir: string, project: string) => Owner = (stateDir, project) => ({
  id: project,
  dir: `${stateDir}/projects/${project}`,
});
export const blob = (owner: Pick<Owner, "dir">, digest: string) =>
  `${owner.dir}/.artefacts/${digest}`;
type Collection = readonly [prefix: string, root: string, role: string];

type DiscoveryListings = Map<string, ReadonlyArray<string>>;
// WARNING: the one watch a host may hold; COLLIE_HOST_REFUSES lets only it through.
export const WatchesCollections = Context.Reference<boolean>("collie/WatchesCollections", {
  defaultValue: () => false,
});

const afterCursor = (names: ReadonlyArray<string>, prefix: string, cursor: string) => {
  let first = 0;
  let last = names.length;
  while (first < last) {
    const middle = Math.floor((first + last) / 2);
    if (`${prefix}:${names[middle]!}` <= cursor) {
      first = middle + 1;
    } else {
      last = middle;
    }
  }
  return first;
};

export class ObservationFailed extends Data.TaggedError("ObservationFailed")<{
  readonly state: "unsupported" | "auth-expired" | "denied" | "missing";
  readonly reason: string;
}> {}
export interface ProviderRead {
  readonly version: string | null;
  readonly url: string | null;
  readonly created: string | null;
  readonly updated: string | null;
}
export type ProviderReader = (resource: {
  readonly namespace: string | null;
  readonly resource: string | null;
  readonly url: string | null;
}) => Effect.Effect<ProviderRead, ObservationFailed>;
export class ProviderReaders extends Context.Service<
  ProviderReaders,
  ReadonlyMap<string, ProviderReader>
>()("collie/ProviderReaders") {}
const OBSERVATION_TIMEOUT = "4 seconds";
export const ArtefactCopyDeadline = Context.Reference<Duration.Duration>(
  "collie/ArtefactCopyDeadline",
  { defaultValue: () => Duration.seconds(4) },
);
export const ArtefactHasher = Context.Reference<(data: Uint8Array) => string>(
  "collie/ArtefactHasher",
  { defaultValue: () => sha256Hex },
);

const KIND = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const METADATA_BYTES = 16 * 1024;
const hasControl = (text: string) => Arr.some(Str.split(text, ""), (char) => char < " ");
const safeUrl = (url: string) =>
  url.length <= 8192 &&
  !/\s/.test(url) &&
  !hasControl(url) &&
  URL.canParse(url) &&
  /^https?:$/.test(new URL(url).protocol) &&
  new URL(url).hostname !== "";
const sourceDate = (at: string | undefined) =>
  at === undefined || !ISO.test(at) || Number.isNaN(epochMs(at)) ? undefined : isoAt(epochMs(at));
const invalid = (input: RegisterArtefact) => {
  const provider = input.provider;
  if (
    input.path === undefined &&
    input.url === undefined &&
    provider?.resource === undefined &&
    input.id === undefined
  ) {
    return "Registration needs a path, a URL or a provider resource";
  }
  if (input.url !== undefined && !safeUrl(input.url)) {
    return "A registered URL must be an http or https address without spaces or control characters";
  }
  if (input.kind !== undefined && !KIND.test(input.kind)) {
    return "A kind is up to 128 letters, digits and . _ : / -";
  }
  if (provider !== undefined && !KIND.test(provider.name)) {
    return "A provider name is up to 128 letters, digits and . _ : / -";
  }
  if (
    Arr.some(
      [provider?.namespace, provider?.resource, provider?.version],
      (one) => one !== undefined && (one.length > 512 || hasControl(one)),
    )
  ) {
    return "A provider namespace, resource or version is up to 512 printable characters";
  }
  if ((input.title?.length ?? 0) > 512 || (input.role?.length ?? 0) > 128) {
    return "The title or role is too long";
  }
  if ((input.description?.length ?? 0) > 4096) {
    return "The description exceeds 4 KiB";
  }
  if (
    input.metadata !== undefined &&
    new TextEncoder().encode(jsonText(input.metadata)).length > METADATA_BYTES
  ) {
    return "Extension metadata exceeds 16 KiB";
  }
  for (const at of [input.created, input.updated]) {
    if (at !== undefined && sourceDate(at) === undefined) {
      return `"${at}" is not an ISO timestamp with a time zone`;
    }
  }
  return undefined;
};
const reported = (at: string | undefined) => {
  const iso = sourceDate(at);
  return iso === undefined ? undefined : { at: iso, provenance: "caller-reported" };
};
type SourceDate = Artefact["created"];
// WARNING: a verified date stays; a report never stands in for one.
const dated = (prior: SourceDate, next: SourceDate) =>
  prior?.provenance === "provider-verified" ? prior : (next ?? prior ?? null);
const isExternal = (item: Artefact) => item.url !== undefined || item.provider !== undefined;
type Fields<K extends keyof Artefact> = Types.Mutable<Partial<Pick<Artefact, K>>>;
const located = (url: string | undefined) => {
  const fields: Fields<"url" | "source"> = {};
  if (url !== undefined) {
    fields.url = url;
    fields.source = url;
  }
  return fields;
};
const jsonText = (value: Schema.Json | undefined) =>
  value === undefined ? "" : Option.getOrElse(Schema.encodeOption(JSON_TEXT)(value), () => "");

const statTime = (value: FileSystem.File.Info["mtime"]) => Option.getOrUndefined(value)?.getTime();
const sourceChanged = (before: FileSystem.File.Info, after: FileSystem.File.Info, length: number) =>
  length > ATTACHMENT_BYTES ||
  length !== Number(before.size) ||
  before.size !== after.size ||
  statTime(before.mtime) !== statTime(after.mtime) ||
  statTime(before.birthtime) !== statTime(after.birthtime) ||
  before.dev !== after.dev ||
  Option.getOrUndefined(before.ino) !== Option.getOrUndefined(after.ino);
const retrySourceChanged = {
  schedule: Schedule.recurs(2),
  while: (error: CopyFailure) =>
    error._tag === "HostRefused" && Str.startsWith("The source changed")(error.reason),
};

const retain = Effect.fn("Artefacts.retain")(function* (run: Owner, source: string, root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const hash = yield* ArtefactHasher;
  const [base, real] = yield* Effect.all([fs.realPath(root), fs.realPath(source)]);
  const state = yield* fs.realPath(path.resolve(run.dir, "../.."));
  const uploaded = Str.startsWith(`${path.join(state, "uploads")}${path.sep}`)(real);
  if (!Str.startsWith(`${base}${path.sep}`)(real)) {
    return yield* refused("The source leaves its source directory");
  }
  yield* fs.access(real, { readable: true });
  const before = yield* fs.stat(real);
  if (before.type !== "File") {
    return yield* refused("The source is not a regular file");
  }
  if (Number(before.size) > ATTACHMENT_BYTES) {
    return yield* refused("The source exceeds the 100 MiB file limit");
  }
  const bytes = yield* fs.readFile(real);
  const after = yield* fs.stat(real);
  if (sourceChanged(before, after, bytes.length)) {
    return yield* refused("The source changed while copying; refresh to retry");
  }
  const digest = hash(bytes);
  const target = blob(run, digest);
  if (!(yield* fs.exists(target))) {
    yield* fs.makeDirectory(`${run.dir}/.artefacts`, { recursive: true });
    const temp = `${target}.${yield* random.uuidV4()}.tmp`;
    yield* fs.writeFile(temp, bytes);
    yield* fs.rename(temp, target);
  }
  return {
    digest,
    size: bytes.length,
    created:
      !uploaded && Option.isSome(before.birthtime) && before.birthtime.value.getTime() > 0
        ? { at: before.birthtime.value.toISOString(), provenance: "filesystem-birthtime" }
        : null,
    updated:
      !uploaded && Option.isSome(before.mtime)
        ? { at: before.mtime.value.toISOString(), provenance: "filesystem-mtime" }
        : null,
  };
});

const copied = Effect.fn("Artefacts.copied")(function* (run: Owner, source: string) {
  const path = yield* Path.Path;
  const deadline = yield* ArtefactCopyDeadline;
  return yield* retain(run, source, path.dirname(source)).pipe(
    Effect.retry(retrySourceChanged),
    Effect.timeout(deadline),
  );
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const permits = new Map<string, Semaphore.Semaphore>();
  const reconciling = (run: string) => {
    const known = permits.get(run);
    if (known !== undefined) {
      return known;
    }
    const made = Semaphore.makeUnsafe(1);
    permits.set(run, made);
    return made;
  };
  const refreshing = refreshJobs();
  const catalogueWrites = yield* Reactivity.make;
  const writes = Option.getOrUndefined(yield* Effect.serviceOption(StoreWrites));
  const held = Option.getOrUndefined(yield* Effect.serviceOption(HeldRecords));
  const keptLists = held?.kept<{ gen: number; items: ReadonlyArray<Artefact> }>(sql, "artefacts");
  const listGen = new Map<string, number>();
  const bumpList = (run: string) => {
    listGen.set(run, (listGen.get(run) ?? 0) + 1);
  };
  const readList = (run: string) =>
    sql<{
      data: string;
    }>`SELECT data FROM collie_artefacts WHERE run = ${run} ORDER BY origin`.pipe(
      Effect.orDie,
      Effect.flatMap((rows) => Effect.forEach(rows, (row) => decode(row.data))),
    );
  const list = (run: string) => {
    if (keptLists === undefined) {
      return readList(run);
    }
    return Effect.suspend(() => {
      if (!held!.keeps(run)) {
        return readList(run);
      }
      const g = listGen.get(run) ?? 0;
      return Effect.flatMap(
        keptLists(
          run,
          "",
          Effect.map(readList(run), (items) => ({ gen: g, items })),
        ),
        (entry) => {
          if (entry.gen === (listGen.get(run) ?? 0)) {
            return Effect.succeed(entry.items);
          }
          const latest = listGen.get(run) ?? 0;
          return Effect.map(readList(run), (items) => {
            if ((listGen.get(run) ?? 0) === latest) {
              entry.gen = latest;
              entry.items = items;
            }
            return items;
          });
        },
      );
    });
  };
  const getOne = (run: string, id: string) =>
    Effect.suspend(() => {
      if (held?.keeps(run)) {
        return Effect.map(list(run), (items) =>
          Option.getOrUndefined(Arr.findFirst(items, (one) => one.id === id)),
        );
      }
      return sql<{
        data: string;
      }>`SELECT data FROM collie_artefacts WHERE run = ${run} AND id = ${id}`.pipe(
        Effect.orDie,
        Effect.flatMap((rows) => (rows.length === 0 ? Effect.undefined : decode(rows[0]!.data))),
      );
    });
  const hasTypedCols = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('collie_artefacts')
  `.pipe(
    Effect.map((cols) => Arr.some(cols, (col) => col.name === "tracking")),
    Effect.orElseSucceed(() => false),
  );
  const readTracked = (run: string) =>
    hasTypedCols
      ? sql<{
          data: string;
        }>`SELECT data FROM collie_artefacts WHERE run = ${run} AND (tracking = 'local' OR provider IS NOT NULL) ORDER BY observed_at`.pipe(
          Effect.orDie,
          Effect.flatMap((rows) => Effect.forEach(rows, (row) => decode(row.data))),
        )
      : Effect.map(readList(run), trackedOf);
  const metaOf = (item: Artefact) => ({
    tracking: item.tracking ?? null,
    provider: item.provider?.name ?? null,
    observedAt: item.observedAt,
    availability: item.sourceAvailability,
    installation: item.installation ?? null,
    removedAt: item.removed?.at ?? null,
  });
  const put = (item: Artefact) =>
    Effect.gen(function* () {
      const owner = ownerOf(item);
      bumpList(owner);
      const data = yield* encode(item);
      if (hasTypedCols) {
        const meta = metaOf(item);
        yield* sql`
          UPDATE collie_artefacts
          SET data = ${data}, tracking = ${meta.tracking}, provider = ${meta.provider},
              observed_at = ${meta.observedAt}, availability = ${meta.availability},
              installation = ${meta.installation}, removed_at = ${meta.removedAt}
          WHERE run = ${owner} AND id = ${item.id}
        `;
      } else {
        yield* sql`UPDATE collie_artefacts SET data = ${data} WHERE run = ${owner} AND id = ${item.id}`;
      }
      bumpList(owner);
    }).pipe(Effect.tap(() => remember(item)));
  const notify = (run: string, topic: RecordTopic = "artefacts") =>
    Effect.sync(() => {
      catalogueWrites.invalidateUnsafe([run]);
      writes?.([run], topic);
    });
  const tracked = new Map<string, ReadonlyArray<Artefact>>();
  const trackedOf = (items: ReadonlyArray<Artefact>) =>
    Arr.filter(items, (item) => item.tracking === "local" || item.provider !== undefined);
  const remember = (item: Artefact) =>
    Effect.sync(() => {
      const items = tracked.get(ownerOf(item));
      if (items !== undefined) {
        tracked.set(ownerOf(item), [
          ...Arr.filter(items, (one) => one.id !== item.id),
          ...trackedOf([item]),
        ]);
      }
    });
  const save = (item: Artefact) => {
    const owner = ownerOf(item);
    return Effect.sync(() => bumpList(owner)).pipe(
      Effect.andThen(
        sql.withTransaction(
          Effect.gen(function* () {
            const data = yield* encode(item);
            if (hasTypedCols) {
              const meta = metaOf(item);
              yield* sql`
                INSERT INTO collie_artefacts (run, id, origin, data, tracking, provider, observed_at, availability, installation, removed_at)
                VALUES (${owner}, ${item.id}, ${item.ref}, ${data}, ${meta.tracking}, ${meta.provider}, ${meta.observedAt}, ${meta.availability}, ${meta.installation}, ${meta.removedAt})
                ON CONFLICT(run, id) DO UPDATE SET
                  origin = excluded.origin, data = excluded.data,
                  tracking = excluded.tracking, provider = excluded.provider,
                  observed_at = excluded.observed_at, availability = excluded.availability,
                  installation = excluded.installation, removed_at = excluded.removed_at
              `;
            } else {
              yield* sql`
                INSERT INTO collie_artefacts (run, id, origin, data)
                VALUES (${owner}, ${item.id}, ${item.ref}, ${data})
                ON CONFLICT(run, id) DO UPDATE SET origin = excluded.origin, data = excluded.data
              `;
            }
            if (item.digest !== "") {
              yield* sql`INSERT OR IGNORE INTO collie_artefact_revisions (run, id, revision, digest, size) VALUES (${owner}, ${item.id}, ${item.revision}, ${item.digest}, ${item.size})`;
            }
          }),
        ),
      ),
      Effect.orDie,
      Effect.tap(() =>
        Effect.sync(() => {
          bumpList(owner);
        }).pipe(Effect.andThen(remember(item))),
      ),
    );
  };
  // WARNING: an external entry whose export fails leaves its hosted source's state alone.
  const failed = (prior: Artefact, error: CopyFailure) =>
    Effect.gen(function* () {
      const reason = reasonOf(error);
      const availability = availabilityOf(error);
      const item =
        prior.export === undefined
          ? { ...prior, observedAt: yield* nowIso, sourceAvailability: availability, reason }
          : { ...prior, export: { ...prior.export, availability }, reason };
      yield* put(item).pipe(Effect.orDie);
      if (
        (prior.export?.availability ?? prior.sourceAvailability) !== availability ||
        prior.reason !== reason
      ) {
        yield* notify(ownerOf(prior));
      }
      return item;
    });
  const refreshCopy = Effect.fn("Artefacts.refreshCopy")(function* (
    run: RunFacts,
    prior: Artefact,
  ) {
    if (prior.tracking !== "local") {
      return prior;
    }
    const result = yield* copied(run, prior.export?.source ?? prior.source).pipe(Effect.result);
    if (result._tag === "Failure") {
      return yield* failed(prior, result.failure);
    }
    const at = yield* nowIso;
    const changed = result.success.digest !== prior.digest;
    const retained = Struct.omit(result.success, ["created", "updated"]);
    const item =
      prior.export === undefined
        ? {
            ...prior,
            ...result.success,
            observedAt: at,
            sourceAvailability: "available",
            reason: null,
          }
        : { ...prior, ...retained, export: { ...prior.export, availability: "available" } };
    const next = {
      ...item,
      revision: prior.revision + (changed ? 1 : 0),
      detectedAt: changed ? at : prior.detectedAt,
    };
    yield* save(next);
    if (changed || (prior.export?.availability ?? prior.sourceAvailability) !== "available") {
      yield* notify(run.id);
    }
    return next;
  });
  const observe = Effect.fn("Artefacts.observe")(function* (prior: Artefact) {
    const provider = prior.provider;
    const reader =
      provider === undefined
        ? undefined
        : Option.getOrUndefined(yield* Effect.serviceOption(ProviderReaders))?.get(provider.name);
    if (provider === undefined || reader === undefined) {
      return prior;
    }
    const answer = yield* reader({
      namespace: provider.namespace,
      resource: provider.resource,
      url: prior.url ?? null,
    }).pipe(Effect.timeout(OBSERVATION_TIMEOUT), Effect.result);
    const at = yield* nowIso;
    if (answer._tag === "Failure") {
      const failure = answer.failure;
      const item = {
        ...prior,
        observedAt: at,
        ...(failure._tag === "ObservationFailed"
          ? { sourceAvailability: failure.state, reason: failure.reason }
          : {
              sourceAvailability: "timeout",
              reason: `The provider did not answer within ${OBSERVATION_TIMEOUT}`,
            }),
      };
      yield* put(item).pipe(Effect.orDie);
      if (item.sourceAvailability !== prior.sourceAvailability) {
        yield* notify(ownerOf(prior));
      }
      return item;
    }
    const read = answer.success;
    const url = read.url !== null && safeUrl(read.url) ? read.url : prior.url;
    const verified = (value: string | null) => {
      const iso = sourceDate(value ?? undefined);
      return iso === undefined ? undefined : { at: iso, provenance: "provider-verified" };
    };
    const changed = url !== prior.url || read.version !== provider.version;
    const item: Artefact = {
      ...prior,
      ...located(url),
      provider: {
        ...provider,
        version: read.version,
        provenance: "provider-verified",
        observedAt: at,
      },
      created: verified(read.created) ?? prior.created ?? null,
      updated: verified(read.updated) ?? prior.updated ?? null,
      observedAt: at,
      sourceAvailability: "available",
      reason: null,
      revision: prior.revision + (changed ? 1 : 0),
      detectedAt: changed ? at : prior.detectedAt,
    };
    yield* save(item);
    if (changed || prior.sourceAvailability !== "available") {
      yield* notify(ownerOf(prior));
    }
    return item;
  });
  const refreshRegistered = (run: RunFacts, prior: Artefact) =>
    refreshCopy(run, prior).pipe(Effect.flatMap(observe));
  const register = Effect.fn("Artefacts.register")(function* (
    run: Owner,
    installation: string,
    input: RegisterArtefact,
    request: string,
    actor: AuditLine["actor"],
  ) {
    const path = yield* Path.Path;
    const wrong = invalid(input);
    if (wrong !== undefined) {
      return yield* refused(wrong);
    }
    if (
      input.path !== undefined &&
      (!path.isAbsolute(input.path) ||
        input.path.length > 8192 ||
        Arr.contains(Str.split(input.path, /[\\/]/), "..") ||
        hasControl(input.path))
    ) {
      return yield* refused(
        "Registration needs an absolute file path without traversal or control characters",
      );
    }
    const asked = yield* Schema.encodeEffect(ASKED)(input).pipe(Effect.orDie);
    const receipt = (yield* sql<{
      asked: string;
      data: string;
    }>`SELECT asked, data FROM collie_artefact_registrations WHERE run = ${run.id} AND request = ${request}`.pipe(
      Effect.orDie,
    ))[0];
    if (receipt !== undefined) {
      if (receipt.asked !== asked) {
        return yield* new RequestConflict({
          request,
          reason: "This request registered different material",
        });
      }
      return { item: yield* decode(receipt.data), fresh: false };
    }
    const items = yield* list(run.id);
    const named = Option.getOrUndefined(Arr.findFirst(items, (one) => one.id === input.id));
    if (input.id !== undefined && named === undefined) {
      return yield* refused("No such artefact");
    }
    const given = input.path ?? named?.export?.source;
    const file = given ?? (named === undefined || isExternal(named) ? undefined : named.source);
    const source = file === undefined ? undefined : path.normalize(file);
    const url = input.url ?? named?.url;
    const at = yield* nowIso;
    const provider =
      input.provider === undefined
        ? named?.provider
        : {
            name: input.provider.name,
            namespace: input.provider.namespace ?? null,
            resource: input.provider.resource ?? null,
            version: input.provider.version ?? null,
            provenance: "caller-reported",
            observedAt: at,
          };
    const external = url !== undefined || provider !== undefined;
    const ref =
      named !== undefined &&
      source === (named.export?.source ?? named.source) &&
      url === named.url &&
      provider === named.provider
        ? named.ref
        : provider?.resource != null
          ? `provider:${Arr.join(
              Arr.map(
                [provider.name, provider.namespace ?? "", provider.resource],
                encodeURIComponent,
              ),
              ":",
            )}`
          : url !== undefined
            ? `url:${url}`
            : `registered:${source}`;
    const prior = named ?? Option.getOrUndefined(Arr.findFirst(items, (one) => one.ref === ref));
    if (Arr.some(items, (one) => one.ref === ref && prior !== undefined && one.id !== prior.id)) {
      return yield* refused("This source already belongs to another artefact");
    }
    const observed =
      source === undefined
        ? undefined
        : prior !== undefined && input.path === undefined
          ? {
              digest: prior.digest,
              size: prior.size,
              created: prior.created ?? null,
              updated: prior.updated ?? null,
            }
          : yield* copied(run, source).pipe(
              Effect.tapError((error) =>
                prior === undefined ? Effect.void : failed(prior, error),
              ),
              Effect.mapError((error) => refused(reasonOf(error))),
            );
    const metadata = input.metadata ?? prior?.metadata;
    const unchanged =
      prior !== undefined &&
      prior.ref === ref &&
      prior.digest === (observed?.digest ?? "") &&
      (prior.export?.source ?? (isExternal(prior) ? undefined : prior.source)) === source &&
      prior.url === url &&
      prior.provider?.version === provider?.version &&
      jsonText(prior.metadata) === jsonText(metadata);
    const revision = prior === undefined ? 1 : prior.revision + (unchanged ? 0 : 1);
    const description = input.description ?? prior?.description;
    const project = isProjectOwner(run.id);
    // WARNING: nothing follows a Project's sources; a new revision is registered on purpose.
    const tracking = project
      ? "snapshot"
      : input.snapshot === undefined
        ? (prior?.tracking ?? "local")
        : input.snapshot
          ? "snapshot"
          : "local";
    const shared = {
      installation,
      id: prior?.id ?? (yield* (yield* SecureRandom.SecureRandom).uuidV4()),
      owner: run.id,
      ref,
      role: input.role ?? prior?.role ?? "deliverable",
      revision,
      registeredAt: prior?.registeredAt ?? at,
      observedAt: at,
      detectedAt: prior?.revision === revision ? prior.detectedAt : at,
      seen: prior?.seen ?? null,
      reason: input.path === undefined ? (prior?.reason ?? null) : null,
      registeredBy: prior?.registeredBy ?? actor,
    };
    const common = project ? shared : { ...shared, run: run.id };
    const described: Fields<"description" | "metadata"> = {};
    if (description !== undefined) {
      described.description = description;
    }
    if (metadata !== undefined) {
      described.metadata = metadata;
    }
    const hosted: Fields<"url" | "provider" | "export" | "tracking"> = {};
    if (url !== undefined) {
      hosted.url = url;
    }
    if (provider !== undefined) {
      hosted.provider = provider;
    }
    if (source !== undefined) {
      hosted.export =
        input.path === undefined && prior?.export !== undefined
          ? prior.export
          : { source, availability: "available" };
      hosted.tracking = tracking;
    }
    const item: Artefact = external
      ? {
          ...common,
          ...described,
          ...hosted,
          kind: input.kind ?? prior?.kind ?? "link",
          title:
            input.title ??
            prior?.title ??
            url ??
            Str.trim(`${provider?.name} ${provider?.resource ?? ""}`),
          source: url ?? `${provider?.name}/${provider?.resource ?? ""}`,
          mediaType: source === undefined ? "" : mediaTypeOf(source),
          size: observed?.size ?? 0,
          digest: observed?.digest ?? "",
          created: dated(prior?.created, reported(input.created)),
          updated: dated(prior?.updated, reported(input.updated)),
          sourceAvailability:
            input.url === undefined && input.provider === undefined
              ? (prior?.sourceAvailability ?? "untracked")
              : "untracked",
          retainedAvailability: observed === undefined ? "none" : "available",
        }
      : {
          ...common,
          ...described,
          ...observed!,
          created: observed!.created ?? reported(input.created) ?? null,
          updated: observed!.updated ?? reported(input.updated) ?? null,
          source: source!,
          kind: input.kind ?? prior?.kind ?? "file",
          title: input.title ?? prior?.title ?? path.basename(source!),
          mediaType: mediaTypeOf(source!),
          sourceAvailability:
            input.path === undefined ? (prior?.sourceAvailability ?? "available") : "available",
          retainedAvailability: "available",
          tracking,
        };
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* save(item);
          const data = yield* encode(item);
          yield* sql`INSERT INTO collie_artefact_registrations (run, request, asked, data) VALUES (${run.id}, ${request}, ${asked}, ${data})`;
        }),
      )
      .pipe(Effect.orDie);
    yield* notify(run.id);
    return { item, fresh: true };
  });
  const narratives = yield* narrativeReports(
    (run, installation, input, request, actor, original) =>
      register(run, installation, input, request, actor).pipe(
        Effect.flatMap((receipt) =>
          Effect.gen(function* () {
            const item = {
              ...receipt.item,
              created: original === null ? null : { at: original, provenance: "source-event" },
              updated: null,
            };
            yield* save(item);
            return { ...receipt, item };
          }),
        ),
      ),
    (run) => notify(run, "narratives"),
  );
  const observeFile = Effect.fn("Artefacts.observeFile")(function* (
    run: RunFacts,
    [prefix, root, role]: Collection,
    name: string,
    prior: Artefact | undefined,
    observedAt: string,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const hash = yield* ArtefactHasher;
    const ref = `${prefix}:${name}`;
    let read = false;
    if (prior?.tracking === "snapshot") {
      return { moved: false, read };
    }
    if (
      Arr.some(
        Str.split(name, /[\\/]/),
        (part) =>
          Str.startsWith(".")(part) || /^(?:credentials?|secrets?|settings)(?:\.|$)/i.test(part),
      )
    ) {
      return { moved: false, read };
    }
    if (
      prefix === "evidence" &&
      /(?:^|\/)(?:approved\.json|(?:verifications|metrics|measurements)\.jsonl)$/.test(name)
    ) {
      return { moved: false, read };
    }
    const source = path.join(root, name);
    const observed = yield* Effect.gen(function* () {
      const [base, real] = yield* Effect.all([fs.realPath(root), fs.realPath(source)]);
      const inRun = path.relative(run.dir, root);
      if (
        (!Str.startsWith("..")(inRun) && base !== path.join(yield* fs.realPath(run.dir), inRun)) ||
        !Str.startsWith(`${base}${path.sep}`)(real)
      ) {
        return yield* refused("The source leaves its Run collection");
      }
      const before = yield* fs.stat(real);
      if (before.type !== "File") {
        return null;
      }
      read = true;
      if (Number(before.size) > ATTACHMENT_BYTES) {
        return yield* refused("The source exceeds the 100 MiB file limit");
      }
      const bytes = yield* fs.readFile(real);
      const after = yield* fs.stat(real);
      if (sourceChanged(before, after, bytes.length)) {
        return yield* refused("The source changed while reading; refresh to retry");
      }
      const digest = hash(bytes);
      const target = blob(run, digest);
      if (!(yield* fs.exists(target))) {
        yield* fs.makeDirectory(`${run.dir}/.artefacts`, { recursive: true });
        const temp = `${target}.${yield* random.uuidV4()}.tmp`;
        yield* fs.writeFile(temp, bytes);
        yield* fs.rename(temp, target);
      }
      return {
        digest,
        size: bytes.length,
        updated: Option.isSome(before.mtime)
          ? { at: before.mtime.value.toISOString(), provenance: "filesystem-mtime" }
          : null,
      };
    }).pipe(Effect.retry(retrySourceChanged), Effect.result);
    if (observed._tag === "Failure") {
      const failure = observed.failure;
      const availability =
        failure._tag === "PlatformError" && failure.reason._tag === "NotFound"
          ? "missing"
          : failure._tag === "PlatformError" && failure.reason._tag === "PermissionDenied"
            ? "denied"
            : "refresh-failed";
      const reason = reasonOf(failure);
      if (
        prior === undefined ||
        (prior.sourceAvailability === availability && prior.reason === reason)
      ) {
        return { moved: false, read };
      }
      yield* put({ ...prior, observedAt, sourceAvailability: availability, reason }).pipe(
        Effect.orDie,
      );
      yield* notify(run.id);
      return { moved: true, read };
    }
    if (observed.success === null) {
      const reason = "The source is no longer a regular file";
      if (
        prior === undefined ||
        (prior.sourceAvailability === "unsupported" && prior.reason === reason)
      ) {
        return { moved: false, read };
      }
      yield* put({ ...prior, observedAt, sourceAvailability: "unsupported", reason }).pipe(
        Effect.orDie,
      );
      yield* notify(run.id);
      return { moved: true, read };
    }
    const { digest, size, updated } = observed.success;
    const revision = prior === undefined ? 1 : prior.revision + (prior.digest === digest ? 0 : 1);
    const item: Artefact = {
      ...prior,
      id: prior?.id ?? (yield* random.uuidV4()),
      run: run.id,
      owner: run.id,
      kind: prior?.kind ?? "file",
      role: prior?.role ?? role,
      title: prior?.title ?? name,
      ref,
      source,
      mediaType: mediaTypeOf(name),
      size,
      revision,
      digest,
      created: null,
      updated,
      registeredAt: prior?.registeredAt ?? observedAt,
      observedAt,
      detectedAt: prior === undefined || prior.digest !== digest ? observedAt : prior.detectedAt,
      seen: prior?.seen ?? null,
      sourceAvailability: "available",
      retainedAvailability: "available",
      reason: null,
    };
    if (
      prior !== undefined &&
      (yield* encode({ ...item, observedAt: prior.observedAt })) === (yield* encode(prior))
    ) {
      return { moved: false, read, item };
    }
    bumpList(run.id);
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const data = yield* encode(item);
          if (hasTypedCols) {
            const meta = metaOf(item);
            yield* sql`
              INSERT INTO collie_artefacts (run, id, origin, data, tracking, provider, observed_at, availability, installation, removed_at)
              VALUES (${run.id}, ${item.id}, ${ref}, ${data}, ${meta.tracking}, ${meta.provider}, ${meta.observedAt}, ${meta.availability}, ${meta.installation}, ${meta.removedAt})
              ON CONFLICT(run, origin) DO UPDATE SET
                data = excluded.data, tracking = excluded.tracking, provider = excluded.provider,
                observed_at = excluded.observed_at, availability = excluded.availability,
                installation = excluded.installation, removed_at = excluded.removed_at
            `;
          } else {
            yield* sql`
              INSERT INTO collie_artefacts (run, id, origin, data)
              VALUES (${run.id}, ${item.id}, ${ref}, ${data})
              ON CONFLICT(run, origin) DO UPDATE SET data = excluded.data
            `;
          }
          yield* sql`INSERT OR IGNORE INTO collie_artefact_revisions (run, id, revision, digest, size) VALUES (${run.id}, ${item.id}, ${revision}, ${digest}, ${size})`;
        }),
      )
      .pipe(Effect.orDie);
    bumpList(run.id);
    if (
      prior === undefined ||
      prior.digest !== digest ||
      prior.sourceAvailability !== "available"
    ) {
      yield* notify(run.id);
    }
    return { moved: true, read, item };
  });
  const observePlan = Effect.fn("Artefacts.observePlan")(function* (run: RunFacts) {
    const fs = yield* FileSystem.FileSystem;
    const root = `${run.dir}/plan`;
    const listing = yield* fs.readDirectory(root, { recursive: true }).pipe(Effect.result);
    if (listing._tag === "Failure" && listing.failure.reason._tag !== "NotFound") {
      return yield* listing.failure;
    }
    const observedAt = yield* nowIso;
    const origins = new Map(Arr.map(yield* list(run.id), (item) => [item.ref, item]));
    const kept: Array<Artefact> = [];
    for (const name of listing._tag === "Success" ? [...listing.success].sort() : []) {
      const seen = yield* observeFile(
        run,
        ["plan", root, "plan"],
        name,
        origins.get(`plan:${name}`),
        observedAt,
      );
      if (seen.item !== undefined) {
        kept.push(seen.item);
      } else if (seen.read) {
        return yield* refused(`The plan file ${name} could not be kept`);
      }
    }
    return kept;
  });
  const refreshedThrough = new Map<string, string>();
  const reconcile = Effect.fn("Artefacts.reconcile")(function* (
    run: RunFacts,
    background = false,
    listings?: DiscoveryListings,
  ) {
    yield* narratives.reconcile(run, 8);
    const fs = yield* FileSystem.FileSystem;
    const observedAt = yield* nowIso;
    const existing = yield* list(run.id);
    const origins = new Map(Arr.map(existing, (item) => [item.ref, item]));
    if (!background) {
      const through = refreshedThrough.get(run.id) ?? "";
      const tracked = Arr.filter(
        existing,
        (item) => item.tracking === "local" || item.provider !== undefined,
      ).sort((a, b) => Str.localeCompare(b.id)(a.id));
      const round = Arr.take(
        [
          ...Arr.filter(tracked, (item) => item.id > through),
          ...Arr.filter(tracked, (item) => item.id <= through),
        ],
        8,
      );
      for (const item of round) {
        yield* refreshRegistered(run, item);
        refreshedThrough.set(run.id, item.id);
      }
    }
    let remaining = 8;
    const index = (yield* sql<{
      cursor: string;
      done: number;
    }>`SELECT cursor, done FROM collie_artefact_index WHERE run = ${run.id}`.pipe(Effect.orDie))[0];
    const cursor = index?.cursor ?? "";
    let reached = cursor;
    let saved = cursor;
    const keep = (ref: string) =>
      sql`INSERT INTO collie_artefact_index (run, cursor, done) VALUES (${run.id}, ${ref}, 0) ON CONFLICT(run) DO UPDATE SET cursor = excluded.cursor`.pipe(
        Effect.orDie,
        Effect.andThen(
          Effect.sync(() => {
            saved = ref;
          }),
        ),
      );
    const walked = yield* Effect.gen(function* () {
      for (const [prefix, root, role] of [
        // WARNING: sorted by prefix, since the cursor compares whole refs.
        ["attachment", `${run.dir}/attachments`, "input"],
        ["evidence", run.evidence, "evidence"],
        ["handoff", `${run.dir}/handoffs`, "handoff"],
        ["plan", `${run.dir}/plan`, "plan"],
      ] as const) {
        let names = listings?.get(prefix);
        if (names === undefined) {
          const listing = yield* fs.readDirectory(root, { recursive: true }).pipe(Effect.result);
          if (listing._tag === "Failure" && listing.failure.reason._tag !== "NotFound") {
            return "unavailable" as const;
          }
          const found = listing._tag === "Success" ? listing.success : [];
          const known = Arr.map(
            Arr.filter(existing, (item) => Str.startsWith(`${prefix}:`)(item.ref)),
            (item) => Str.slice(prefix.length + 1)(item.ref),
          );
          names = [...new Set([...found, ...known])].sort();
          listings?.set(prefix, names);
        }
        for (let at = afterCursor(names, prefix, cursor); at < names.length; at++) {
          const name = names[at]!;
          const ref = `${prefix}:${name}`;
          if (remaining <= 0) {
            if (reached !== saved) {
              yield* keep(reached);
            }
            return "more" as const;
          }
          const seen = yield* observeFile(
            run,
            [prefix, root, role],
            name,
            origins.get(ref),
            observedAt,
          );
          if (seen.read) {
            remaining -= 1;
          }
          const moved = seen.moved;
          reached = ref;
          if (moved) {
            yield* keep(ref);
          }
        }
      }
      return "complete" as const;
    }).pipe(
      // WARNING: unchanged entries do not checkpoint, so a timeout saves how far it got.
      Effect.onInterrupt(() => (reached === saved ? Effect.void : keep(reached))),
    );
    if (walked === "complete" && (saved !== "" || index?.done !== 1)) {
      yield* sql`INSERT INTO collie_artefact_index (run, cursor, done) VALUES (${run.id}, '', 1) ON CONFLICT(run) DO UPDATE SET cursor = '', done = 1`.pipe(
        Effect.orDie,
      );
    }
    return { items: yield* list(run.id), more: walked === "more" };
  });
  const source = (run: string, item: Artefact) => ({
    key: `${run}:${item.id}`,
    observed: epochMs(item.observedAt),
  });
  const job = (run: RunFacts, item: Artefact) => ({
    ...source(run.id, item),
    check: reconciling(run.id).withPermit(
      Effect.gen(function* () {
        const current = yield* getOne(run.id, item.id);
        if (current === undefined) {
          return true;
        }
        const next = yield* refreshRegistered(run, current);
        return (next.export?.availability ?? next.sourceAvailability) === "available";
      }),
    ),
  });
  const cached = (run: Pick<RunFacts, "id">) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      return {
        items: Arr.map(yield* list(run.id), (item) =>
          item.tracking === "local"
            ? { ...item, ...refreshing.status(source(run.id, item), now) }
            : item,
        ),
      };
    });
  const heldListings = new Map<string, DiscoveryListings>();
  const listingsOf = (run: string) => {
    const known = heldListings.get(run);
    if (known !== undefined) {
      return known;
    }
    const made: DiscoveryListings = new Map();
    heldListings.set(run, made);
    return made;
  };
  const release = (run: string, listings?: DiscoveryListings) => {
    listings?.clear();
    if (listings !== undefined && heldListings.get(run) === listings) {
      heldListings.delete(run);
    }
  };
  const stale = new Set<string>();
  const discoveryJob = (run: RunFacts, listings?: DiscoveryListings) => ({
    key: `${run.id}:~discovery`,
    observed: 0,
    check: reconciling(run.id)
      .withPermit(
        Effect.gen(function* () {
          if (stale.has(run.id)) {
            const index = yield* sql<{
              cursor: string;
            }>`SELECT cursor FROM collie_artefact_index WHERE run = ${run.id}`.pipe(Effect.orDie);
            if ((index[0]?.cursor ?? "") === "") {
              stale.delete(run.id);
              listings?.clear();
            }
          }
          const { items, more } = yield* reconcile(run, true, listings);
          tracked.set(run.id, trackedOf(items));
          if (more) {
            return "more" as const;
          }
          release(run.id, listings);
          return true;
        }),
      )
      .pipe(Effect.onInterrupt(() => Effect.sync(() => release(run.id, listings)))),
  });
  const heard = new Set<string>();
  const rediscovering = new Set<string>();
  const rediscover = (run: RunFacts) =>
    Effect.gen(function* () {
      rediscovering.add(run.id);
      heard.delete(run.id);
      stale.add(run.id);
      const job = discoveryJob(run, listingsOf(run.id));
      let result = yield* refreshing.refresh(job);
      while (result !== true || stale.has(run.id)) {
        result = yield* refreshing.refresh(job);
      }
    }).pipe(Effect.ensuring(Effect.sync(() => rediscovering.delete(run.id))));
  const discovery = (run: string) => ({
    idle:
      !heard.has(run) &&
      !rediscovering.has(run) &&
      !refreshing.status({ key: `${run}:~discovery`, observed: 0 }, 0).pending,
    listing: heldListings.has(run),
  });
  const follow = (runs: ReadonlyArray<RunFacts>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const present = (at: string) => fs.exists(at).pipe(Effect.orElseSucceed(() => false));
      const live = (at: string, recursive: boolean, hear = () => {}) =>
        Stream.unwrap(
          Effect.map(Deferred.make<void>(), (ready) =>
            Stream.merge(
              fs
                .watch(at, {
                  recursive,
                  onReady: () => {
                    hear();
                    Deferred.doneUnsafe(ready, Effect.void);
                  },
                })
                .pipe(
                  Stream.tap(() => Effect.sync(hear)),
                  Stream.map((event) => event.path),
                  Stream.ignore,
                  // WARNING: a path removed between watch's stat and its registration dies with ENOENT.
                  Stream.catchDefect((defect) =>
                    Predicate.hasProperty(defect, "code") && defect.code === "ENOENT"
                      ? Stream.empty
                      : Stream.die(defect),
                  ),
                ),
              Stream.fromEffect(Effect.as(Deferred.await(ready), "")),
              { haltStrategy: "left" },
            ),
          ),
        );
      const arrived: (root: string) => Stream.Stream<never> = (root) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const parent = path.dirname(root);
            if ((yield* present(root)) || parent === root) {
              return Stream.empty;
            }
            const name = path.basename(root);
            return arrived(parent).pipe(
              Stream.concat(
                live(parent, false).pipe(
                  Stream.filter((changed) => changed === name || changed === ""),
                  Stream.filterEffect(() => present(root)),
                  Stream.take(1),
                  Stream.drain,
                ),
              ),
              Stream.concat(
                Stream.unwrap(
                  Effect.map(Effect.all([present(root), present(parent)]), ([here, above]) =>
                    here ? Stream.empty : above ? Stream.never : arrived(root),
                  ),
                ),
              ),
            );
          }),
        );
      const watched: (root: string, hear: () => void) => Stream.Stream<string> = (root, hear) =>
        Stream.unwrap(
          Effect.map(Deferred.make<void>(), (moved) => {
            const name = path.basename(root);
            const move = Stream.fromEffect(Deferred.succeed(moved, undefined)).pipe(Stream.drain);
            return arrived(root).pipe(
              Stream.concat(
                live(path.dirname(root), false).pipe(
                  Stream.filter((changed) => changed === name || changed === ""),
                  Stream.flatMap(
                    (changed) =>
                      changed === name
                        ? move
                        : Stream.unwrap(
                            Effect.map(present(root), (here) =>
                              here ? live(root, true, hear) : move,
                            ),
                          ),
                    { concurrency: "unbounded" },
                  ),
                  Stream.interruptWhen(Deferred.await(moved)),
                ),
              ),
              Stream.concat(
                Stream.unwrap(
                  Effect.map(Effect.all([Deferred.isDone(moved), present(root)]), ([gone, here]) =>
                    gone || !here
                      ? Stream.concat(Stream.succeed(""), watched(root, hear))
                      : live(root, true, hear),
                  ),
                ),
              ),
            );
          }),
        );
      yield* Effect.forEach(
        runs,
        (run) =>
          Stream.mergeAll(
            Arr.map(
              [`${run.dir}/attachments`, run.evidence, `${run.dir}/handoffs`, `${run.dir}/plan`],
              (root) => watched(root, () => heard.add(run.id)),
            ),
            { concurrency: "unbounded" },
          ).pipe(
            Stream.debounce("100 millis"),
            Stream.runForEach(() => rediscover(run)),
          ),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.provideService(WatchesCollections, true));
  const jobsFor = (runs: ReadonlyArray<RunFacts>, listing: "due" | "always") =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const jobs = [];
      for (const run of runs) {
        const discovery = discoveryJob(run);
        let items = tracked.get(run.id);
        if (
          items === undefined ||
          listing === "always" ||
          refreshing.due(discovery, now) ||
          Arr.some(items, (item) => refreshing.due(job(run, item), now))
        ) {
          items = yield* readTracked(run.id);
          tracked.set(run.id, items);
        }
        jobs.push(discovery, ...Arr.map(items, (item) => job(run, item)));
      }
      return jobs;
    });
  const pass = (runs: ReadonlyArray<RunFacts>) => {
    const body = Effect.gen(function* () {
      const ids = new Set(Arr.map(runs, (run) => run.id));
      for (const id of tracked.keys()) {
        if (!ids.has(id)) {
          tracked.delete(id);
        }
      }
      yield* refreshing.pass(yield* jobsFor(runs, "due"));
    });
    return held?.batch === undefined ? body : held.batch(sql, body);
  };
  const schedule = (run: RunFacts) =>
    jobsFor([run], "always").pipe(Effect.flatMap(refreshing.schedule));
  const search = Effect.fn("Artefacts.search")(function* (asked: ArtefactSearch) {
    const limit = Math.min(Math.max(asked.limit ?? 50, 1), 200);
    const query = asked.query === undefined ? "" : Str.trim(asked.query);
    const facet = (letter: string, value: string) =>
      `facets : ${letter}${Buffer.from(value).toString("hex")}`;
    const matched = Arr.join(
      [
        "facets : all",
        ...(query === ""
          ? []
          : [
              `{title description url source export_source} : "${Str.replaceAll('"', '""')(query)}" *`,
            ]),
        ...(asked.run === undefined ? [] : [facet("r", asked.run)]),
        ...(asked.project === undefined ? [] : [facet("r", asked.project)]),
        ...(asked.kind === undefined ? [] : [facet("k", asked.kind)]),
        ...(asked.role === undefined ? [] : [facet("o", asked.role)]),
        ...(asked.unseen === true ? ["facets : unseen"] : []),
      ],
      " AND ",
    );
    // WARNING: an older Desktop decodes run on every item, so a Project's own are sent only when asked for.
    const match =
      asked.project !== undefined || asked.projects === true
        ? matched
        : `(${matched}) NOT facets : r${Buffer.from("project-").toString("hex")}*`;
    const after = asked.after;
    const detected = after === undefined ? 0 : epochMs(after.detectedAt) || 0;
    const ms = sql`collie_artefact_words.rowid / ${SLOTS_PER_MS}`;
    const older =
      after === undefined
        ? sql`1`
        : asked.written !== true
          ? sql`collie_artefact_words.rowid < ${(detected + 1) * SLOTS_PER_MS} AND (collie_artefact_words.rowid < ${detected} * ${SLOTS_PER_MS} OR (${ms} = ${detected} AND (collie_artefact_slots.run, collie_artefact_slots.id) > (${after.run}, ${after.id})))`
          : sql`collie_artefact_words.rowid < coalesce((SELECT slot FROM collie_artefact_slots WHERE run = ${after.run} AND id = ${after.id} AND slot / ${SLOTS_PER_MS} = ${detected}), (${detected} + 1) * ${SLOTS_PER_MS})`;
    const kept =
      asked.project !== undefined || asked.projects === true
        ? sql`NOT EXISTS (SELECT 1 FROM collie_artefacts AS gone WHERE gone.run = collie_artefact_slots.run AND gone.id = collie_artefact_slots.id AND gone.removed_at IS NOT NULL)`
        : sql`1`;
    const hits = sql`collie_artefact_words JOIN collie_artefact_slots ON collie_artefact_slots.slot = collie_artefact_words.rowid WHERE collie_artefact_words MATCH ${match} AND ${older} AND ${kept}`;
    const rows = yield* (
      asked.written === true
        ? sql<{
            data: string;
          }>`SELECT data FROM collie_artefact_words JOIN collie_artefact_slots ON collie_artefact_slots.slot = collie_artefact_words.rowid JOIN collie_artefacts USING (run, id) WHERE collie_artefact_words MATCH ${match} AND ${older} AND ${kept} ORDER BY collie_artefact_words.rowid DESC LIMIT ${limit + 1}`
        : sql<{
            data: string;
          }>`WITH edge AS (SELECT ${ms} AS ms FROM ${hits} ORDER BY collie_artefact_words.rowid DESC LIMIT 1 OFFSET ${limit}), page AS (SELECT ${ms} AS ms, run, id FROM ${hits} AND collie_artefact_words.rowid >= coalesce((SELECT ms FROM edge), 0) * ${SLOTS_PER_MS} ORDER BY ms DESC, run, id LIMIT ${limit + 1}) SELECT data FROM page JOIN collie_artefacts USING (run, id) ORDER BY page.ms DESC, page.run, page.id`
    ).pipe(Effect.orDie);
    const held =
      asked.run === undefined
        ? 0
        : (yield* sql<{
            held: number;
          }>`SELECT EXISTS (SELECT 1 FROM collie_runs WHERE run = ${asked.run}) AS held`.pipe(
            Effect.orDie,
          ))[0]!.held;
    const now = yield* Clock.currentTimeMillis;
    const found = yield* Effect.forEach(Arr.take(rows, limit), (row) =>
      decode(row.data).pipe(
        Effect.map((item) =>
          item.tracking === "local"
            ? {
                ...item,
                ...refreshing.status(
                  { key: `${ownerOf(item)}:${item.id}`, observed: epochMs(item.observedAt) },
                  now,
                ),
              }
            : item,
        ),
      ),
    );
    return {
      items: found,
      more: rows.length > limit,
      coverage: { runs: held, indexed: held },
    } satisfies ArtefactMatches;
  });
  const read = Effect.fn("Artefacts.read")(function* (
    run: Owner,
    id: string,
    revision: number,
    offset: number,
  ) {
    const fs = yield* FileSystem.FileSystem;
    if (
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    ) {
      return yield* refused("Invalid artefact revision or offset");
    }
    const rows = yield* sql<{
      digest: string;
      size: number;
    }>`SELECT digest, size FROM collie_artefact_revisions WHERE run = ${run.id} AND id = ${id} AND revision = ${revision}`.pipe(
      Effect.orDie,
    );
    const row = rows[0];
    if (row === undefined) {
      return yield* refused("No retained artefact at that revision");
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs.open(blob(run, row.digest), { flag: "r" });
        yield* file.seek(BigInt(offset), "start");
        const part = yield* file.readAlloc(Math.max(0, Math.min(PART_BYTES, row.size - offset)));
        return {
          ref: `artefact:${id}:${revision}`,
          encoding: "base64" as const,
          content: Buffer.from(Option.getOrElse(part, () => new Uint8Array())).toString("base64"),
          size: row.size,
        };
      }),
    ).pipe(Effect.mapError((cause) => refused(String(cause))));
  });
  const seen = Effect.fn("Artefacts.seen")(function* (
    run: string,
    id: string,
    revision: number | null,
    request: string,
    actor: AuditLine["actor"],
  ) {
    const answer = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const asked = yield* Schema.encodeEffect(
            Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.NullOr(Schema.Int)])),
          )([id, revision]).pipe(Effect.orDie);
          const receipts = yield* sql<{
            asked: string;
            data: string;
          }>`SELECT asked, data FROM collie_artefact_receipts WHERE run = ${run} AND request = ${request}`;
          const receipt = receipts[0];
          if (receipt !== undefined) {
            if (receipt.asked !== asked) {
              return yield* new RequestConflict({
                request,
                reason: "This request already acknowledged a different artefact or revision",
              });
            }
            return { item: yield* decode(receipt.data), fresh: false };
          }
          const item = yield* getOne(run, id);
          if (item === undefined) {
            return yield* refused("No such artefact");
          }
          if (
            revision !== null &&
            (!Number.isSafeInteger(revision) || revision < 1 || revision > item.revision)
          ) {
            return yield* refused("No such artefact revision");
          }
          const at = yield* nowIso;
          const next = {
            ...item,
            seen:
              revision === null
                ? null
                : item.seen !== null && item.seen.revision >= revision
                  ? item.seen
                  : { revision, at },
          };
          yield* put(next);
          const data = yield* encode(next);
          const by = yield* Schema.encodeEffect(Schema.fromJsonString(AuditLine.fields.actor))(
            actor,
          ).pipe(Effect.orDie);
          yield* sql`INSERT INTO collie_artefact_receipts (run, request, asked, data, actor, at) VALUES (${run}, ${request}, ${asked}, ${data}, ${by}, ${at})`;
          return { item: next, fresh: true };
        }),
      )
      .pipe(Effect.catchTag("SqlError", Effect.die));
    if (answer.fresh) {
      yield* notify(run);
    }
    return answer;
  });
  const mark = Effect.fn("Artefacts.mark")(function* (
    owner: string,
    id: string,
    removed: Artefact["removed"],
  ) {
    const item = yield* getOne(owner, id);
    if (item === undefined) {
      return yield* refused(`No artefact ${id} in ${owner}`);
    }
    const { removed: _, ...kept } = item;
    const next: Artefact = removed === undefined ? kept : { ...kept, removed };
    yield* put(next).pipe(Effect.orDie);
    yield* notify(owner);
    return next;
  });
  return {
    reports: narratives.reports,
    mark: (...args: Parameters<typeof mark>) => reconciling(args[0]).withPermit(mark(...args)),
    prepareReports: (run: RunFacts) => reconciling(run.id).withPermit(narratives.reconcile(run, 8)),
    list,
    cached,
    changed: (runs: ReadonlyArray<string>) => catalogueWrites.stream(runs, Effect.void),
    schedule,
    scheduleDiscovery: (runs: ReadonlyArray<RunFacts>) =>
      Effect.suspend(() =>
        refreshing.drain(Arr.map(runs, (run) => discoveryJob(run, listingsOf(run.id)))),
      ),
    pass,
    follow,
    discovery,
    search,
    reconcile: (run: RunFacts) =>
      reconciling(run.id)
        .withPermit(reconcile(run))
        .pipe(
          Effect.timeoutOption("5 seconds"),
          Effect.flatMap(
            Option.match({
              onNone: () => cached(run),
              onSome: ({ items }) => Effect.succeed({ items }),
            }),
          ),
        ),
    read,
    observePlan: (run: RunFacts) => reconciling(run.id).withPermit(observePlan(run)),
    seen: (...args: Parameters<typeof seen>) => reconciling(args[0]).withPermit(seen(...args)),
    register: (...args: Parameters<typeof register>) =>
      reconciling(args[0].id).withPermit(register(...args)),
  };
});

export class Artefacts extends Context.Service<Artefacts, Effect.Success<typeof make>>()(
  "collie/Artefacts",
) {}
export const artefactsLayer = Layer.effect(Artefacts)(make);
