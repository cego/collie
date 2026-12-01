import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { Effect, FileSystem, Result, Schema, Semaphore } from "effect";
import type { Context } from "effect";
import { recordAudit, readAudit } from "./audit";
import { configValue, readConfig } from "./config";
import { Started, mrId, mrRefOf } from "./board-model";
import type { HostRefused } from "./board-model";
import { savedModules } from "./discovery";
import { runDir } from "./engine";
import type { HostServices, RegistryApi } from "./engine";
import type { PluginEnv } from "./env";
import type { PlatformServices } from "./platform";
import { followClaim, followingOn } from "./follow-through";
import { FORGES } from "./forge/forge";
import { shell } from "./mr";
import { append as appendNews, newsPath } from "./news";
import { repositoryCheckout } from "./projects";
import type { PeerView } from "./peers-model";
import { machineHerd } from "./steering";
import { freshTaskLabel } from "./tasknames";

export const FOLLOW_SETTING = "review.follow_through";
export const INTAKE_SETTING = "review.intake_machine";

type IntakePeer = Pick<PeerView, "installation" | "name" | "state">;

export interface IntakeAnswer {
  readonly claimed: boolean;
  readonly named: string;
  readonly host: string;
}

interface IntakeMachine {
  readonly installation: string;
  readonly host: string;
}

export interface Intake {
  readonly me: IntakeMachine;
  readonly peers: Effect.Effect<ReadonlyArray<IntakePeer>>;
  readonly ask: (peer: string, claim: string) => Effect.Effect<IntakeAnswer, HostRefused>;
}

const lower = (name: string) => Str.toLowerCase(Str.trim(name));
const shortName = (name: string) => Str.split(lower(name), ".")[0] ?? "";

export const intakeOwner = <M extends IntakeMachine>(named: string, machines: ReadonlyArray<M>) => {
  const byName = Arr.sortWith(
    machines,
    (machine) => `${lower(machine.host)} ${machine.installation}`,
    Order.String,
  );
  return (
    Arr.findFirst(byName, (machine) => lower(machine.host) === lower(named)).pipe(
      Option.orElse(() =>
        Arr.findFirst(byName, (machine) => shortName(machine.host) === shortName(named)),
      ),
      Option.getOrUndefined,
    ) ?? byName[0]!
  );
};

const IntakeRecord = Schema.fromJsonString(
  Schema.Struct({
    hosts: Schema.Record(Schema.String, Schema.String),
    owner: Schema.String,
    named: Schema.String,
    roster: Schema.Array(Schema.String),
    seen: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Boolean)),
  }),
);
type Seen = (typeof IntakeRecord.Type)["seen"];

const claimedOnly = (seen: Seen) =>
  Rec.filter(
    Rec.map(seen, (answers) => Rec.filter(answers, Boolean)),
    (answers) => !Rec.isEmptyRecord(answers),
  );

const unheld = (record: typeof IntakeRecord.Type) => ({
  ...record,
  owner: "",
  named: "",
  roster: [],
  seen: claimedOnly(record.seen),
});

const rosterOf = (peers: ReadonlyArray<IntakePeer>) =>
  Arr.sort(
    Arr.map(peers, (peer) => peer.installation),
    Order.String,
  );

const noRecord: typeof IntakeRecord.Type = {
  hosts: {},
  owner: "",
  named: "",
  roster: [],
  seen: {},
};

const intakeRecord = (env: PluginEnv) => `${env.stateDir}/review-intake.json`;

const readIntakeRecord = (env: PluginEnv) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(intakeRecord(env))),
    Effect.flatMap(Schema.decodeUnknownEffect(IntakeRecord)),
    Effect.orElseSucceed(() => noRecord),
  );

const writeIntakeRecord = (env: PluginEnv, record: typeof IntakeRecord.Type) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(intakeRecord(env), yield* Schema.encodeEffect(IntakeRecord)(record));
  }).pipe(Effect.ignore({ log: "Warn" }));

export const intakeNamed = (userDir: string) =>
  Effect.map(readConfig(userDir).pipe(Effect.orElseSucceed(() => ({}))), (config) => {
    const named = configValue(config, INTAKE_SETTING);
    return Schema.is(Schema.String)(named) ? named : "";
  });

const locks = new Map<string, Semaphore.Semaphore>();
// WARNING: a Machine answers its peers and admits a review under one lock, so no answer misses an admission.
const exclusive = (env: PluginEnv) => {
  const lock = locks.get(env.stateDir) ?? Semaphore.makeUnsafe(1);
  locks.set(env.stateDir, lock);
  return lock.withPermits(1);
};

export const answerIntake = (
  env: PluginEnv,
  claimed: Requested["claimed"],
  claim: string,
  host: string,
) =>
  exclusive(env)(
    Effect.gen(function* () {
      const named = yield* intakeNamed(env.userDir);
      const record = yield* readIntakeRecord(env);
      if (record.owner !== "" && record.named !== named) {
        yield* writeIntakeRecord(env, unheld(record));
      }
      const answer: IntakeAnswer = { claimed: yield* claimed(claim), named, host };
      return answer;
    }),
  );

export interface Requested {
  readonly claimed: (suffix: string) => Effect.Effect<boolean>;
  readonly start: (
    project: string,
    id: string,
    target: string,
    title: string,
    admits: Effect.Effect<boolean, never, PlatformServices>,
  ) => Effect.Effect<void, never, PlatformServices>;
}

export const requestedOver: (
  claimed: Requested["claimed"],
  registry: RegistryApi,
  env: PluginEnv,
  hosted: Context.Context<HostServices>,
) => Requested = (claimed, registry, env, hosted) => ({
  claimed,
  start: (project, id, target, title, admits) =>
    Effect.gen(function* () {
      const request = `review-requested:${mrId(target) ?? target}`;
      const generation = yield* registry.resolve({ project, id });
      const taskLabel = yield* freshTaskLabel(
        { ...env, cwd: project },
        { workflow: id, inputs: { target }, goal: undefined, title },
        false,
      );
      if (!(yield* admits)) {
        return;
      }
      const admitted = yield* registry.start({
        generation,
        request,
        project,
        input: { target },
        text: {},
        task: null,
        taskLabel,
      });
      const trail = runDir(env.stateDir, admitted.runId);
      if (!Arr.some(yield* readAudit(trail), (line) => line.request === request)) {
        yield* recordAudit(trail, {
          operation: "start",
          request,
          origin: "host",
          result: Started,
          value: admitted,
        });
      }
    }).pipe(
      Effect.provideContext(hosted),
      Effect.catchCause((cause) =>
        Effect.logWarning(`could not start a review of ${target}`, cause),
      ),
    ),
});

// WARNING: News keeps only its latest lines, so the keys of what was said are kept beside it.
const sayOnce = (env: PluginEnv, key: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* newsPath(env.stateDir, yield* machineHerd(env));
    const said = `${file}.said`;
    const keys = (yield* fs.exists(said)) ? Str.split(yield* fs.readFileString(said), "\n") : [];
    if (!Arr.contains(keys, key)) {
      yield* appendNews(file, { key, run: "", text });
      yield* fs.writeFileString(said, `${key}\n`, { flag: "a" });
    }
  }).pipe(Effect.ignore({ log: "Warn" }));

const askLive = <R = never>(
  intake: Intake,
  peers: ReadonlyArray<IntakePeer>,
  claim: string,
  heard: (one: Answered[number]) => Effect.Effect<void, never, R> = () => Effect.void,
) =>
  Effect.forEach(
    Arr.filter(peers, (peer) => peer.state === "live"),
    (peer) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.tap(restore(intake.ask(peer.name, claim)), (answer) => heard({ peer, answer })),
      ).pipe(
        Effect.map((answer) => [{ peer, answer }]),
        Effect.catchCause((cause) =>
          Effect.as(Effect.logWarning(`could not ask ${peer.name} about review intake`, cause), []),
        ),
      ),
  ).pipe(Effect.map(Arr.flatten));

type Answered = ReadonlyArray<{ readonly peer: IntakePeer; readonly answer: IntakeAnswer }>;

const remember = (env: PluginEnv, claim: string, { peer, answer }: Answered[number]) =>
  Effect.gen(function* () {
    const record = yield* readIntakeRecord(env);
    const seen = record.seen[claim] ?? {};
    const started = answer.claimed || seen[peer.installation] === true;
    yield* writeIntakeRecord(env, {
      ...record,
      seen: { ...record.seen, [claim]: { ...seen, [peer.installation]: started } },
    });
  });

const admissible = (env: PluginEnv, intake: Intake, claim: string, answered: Answered) =>
  Effect.gen(function* () {
    const named = yield* intakeNamed(env.userDir);
    const record = yield* readIntakeRecord(env);
    const peers = yield* intake.peers;
    if (
      record.owner !== intake.me.installation ||
      record.named !== named ||
      Arr.join(record.roster, " ") !== Arr.join(rosterOf(peers), " ") ||
      !Arr.every(answered, ({ answer }) => answer.named === named)
    ) {
      return false;
    }
    const seen: Readonly<Record<string, boolean>> = record.seen[claim] ?? {};
    return (
      Arr.every(peers, (peer) => seen[peer.installation] === false) &&
      !Arr.some(Rec.values(seen), Boolean)
    );
  });

const names = (peers: ReadonlyArray<IntakePeer>) =>
  Arr.join(
    Arr.map(peers, (peer) => peer.name),
    ", ",
  );

const listRequests = Effect.fn("ReviewRequests.list")(function* (
  env: PluginEnv,
  host: string,
  logins: Map<string, string>,
) {
  const gitlab = FORGES.gitlab;
  const login = logins.get(host) ?? (yield* gitlab.login(env.cwd, shell, host));
  if (login === null) {
    return [];
  }
  logins.set(host, login);
  const listed = yield* gitlab.reviewRequests(host, login, env.cwd, shell);
  if (!listed.ok) {
    if (listed.status === 401 || listed.status === 403) {
      logins.delete(host);
    }
    return [];
  }
  if (listed.value.length === 0) {
    logins.delete(host);
  }
  return Arr.filterMap(listed.value, ({ url, title, author }) => {
    const mr = mrId(url);
    const project = mrRefOf(url)?.project;
    return author === login || mr === null || project == null
      ? Result.failVoid
      : Result.succeed({ url, title, project, claim: followClaim(mr, login), mr });
  });
});

const intakeHere = Effect.fn("ReviewRequests.intake")(function* (
  env: PluginEnv,
  intake: Intake,
  named: string,
  peers: ReadonlyArray<IntakePeer>,
) {
  const answered = yield* askLive(intake, peers, "");
  return yield* exclusive(env)(intakeDecided(env, intake, named, peers, answered));
});

const intakeDecided = (
  env: PluginEnv,
  intake: Intake,
  named: string,
  peers: ReadonlyArray<IntakePeer>,
  answered: Answered,
) =>
  Effect.gen(function* () {
    const record = yield* readIntakeRecord(env);
    const hosts = {
      ...record.hosts,
      ...Rec.fromEntries(Arr.map(answered, ({ peer, answer }) => [peer.installation, answer.host])),
    };
    const unknown = Arr.filter(peers, (peer) => hosts[peer.installation] === undefined);
    if (unknown.length > 0) {
      yield* writeIntakeRecord(env, { ...record, hosts });
      return {
        here: false as const,
        waits: `Collie cannot tell which Machine takes your GitLab review requests until ${names(unknown)} has been up once`,
      };
    }
    const owner = intakeOwner(named, [
      intake.me,
      ...Arr.map(peers, (peer) => ({
        installation: peer.installation,
        host: hosts[peer.installation]!,
      })),
    ]);
    const roster = rosterOf(peers);
    const held =
      record.owner === owner.installation &&
      record.named === named &&
      Arr.join(record.roster, " ") === Arr.join(roster, " ");
    const agreeing = Arr.filter(answered, ({ answer }) => answer.named === named);
    const confirmed = held || agreeing.length === peers.length;
    yield* writeIntakeRecord(
      env,
      confirmed
        ? {
            hosts,
            owner: owner.installation,
            named,
            roster,
            seen: held ? record.seen : claimedOnly(record.seen),
          }
        : unheld({ ...record, hosts }),
    );
    if (owner.installation !== intake.me.installation) {
      const away = Arr.findFirst(
        peers,
        (peer) => peer.installation === owner.installation && peer.state !== "live",
      );
      return {
        here: false as const,
        waits: Option.isSome(away)
          ? `${away.value.name} takes your GitLab review requests and is away: it starts there when it is back`
          : undefined,
      };
    }
    if (!confirmed) {
      const behind = Arr.filter(
        peers,
        (peer) => !Arr.some(agreeing, (one) => one.peer.installation === peer.installation),
      );
      return {
        here: false as const,
        waits: `this Machine takes your GitLab review requests now, and starts none until ${names(behind)} has been up and names it too, so none starts twice`,
      };
    }
    return { here: true as const };
  });

export const startRequested = Effect.fn("ReviewRequests.start")(function* (opts: {
  readonly env: PluginEnv;
  readonly gitlabHost: string;
  readonly logins: Map<string, string>;
  readonly requested: Requested;
  readonly intake: Intake;
}) {
  const { env, gitlabHost: host, logins } = opts;
  if (!(yield* followingOn(env.userDir, FOLLOW_SETTING))) {
    return;
  }
  const named = yield* intakeNamed(env.userDir);
  const peers = yield* opts.intake.peers;
  const intake = yield* intakeHere(env, opts.intake, named, peers);
  if (!intake.here) {
    if (intake.waits !== undefined) {
      for (const { url, claim } of yield* listRequests(env, host, logins)) {
        if (!(yield* opts.requested.claimed(claim))) {
          yield* sayOnce(
            env,
            `review-requested-waits:${claim}`,
            `${url} asks you to review it, and waits: ${intake.waits}.`,
          );
        }
      }
    }
    return;
  }
  for (const { url, title, project, claim, mr } of yield* listRequests(env, host, logins)) {
    if (yield* opts.requested.claimed(claim)) {
      continue;
    }
    const answered = yield* askLive(opts.intake, peers, claim, (one) =>
      exclusive(env)(remember(env, claim, one)),
    );
    const checkout = yield* repositoryCheckout(env, `https://${project}`);
    if (checkout === null || !("path" in checkout)) {
      yield* sayOnce(
        env,
        `review-requested-unplaced:${mr}`,
        `${url} asks you to review it, and no checkout under the Projects root has ${project} as its remote: clone it there and it starts on the next round.`,
      );
      continue;
    }
    const following = Arr.filter(
      (yield* savedModules({ ...env, cwd: checkout.path })).entries,
      (entry) => entry.follows === FOLLOW_SETTING,
    );
    if (following.length === 1) {
      const admits = Effect.gen(function* () {
        return (
          !(yield* opts.requested.claimed(claim)) &&
          (yield* admissible(env, opts.intake, claim, answered))
        );
      });
      yield* exclusive(env)(
        Effect.gen(function* () {
          if (yield* admits) {
            yield* opts.requested.start(checkout.path, following[0]!.id, url, title, admits);
          }
        }),
      );
    } else if (following.length > 1) {
      yield* sayOnce(
        env,
        `review-requested-ambiguous:${mr}`,
        `${url} asks you to review it, and ${Arr.join(
          Arr.map(following, (entry) => entry.id),
          ", ",
        )} all follow ${FOLLOW_SETTING} in ${checkout.path}: start the one you want by hand.`,
      );
    }
  }
});
