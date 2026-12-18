import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Str from "effect/String";
import { Effect, FileSystem, Result, Schema } from "effect";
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
import { catchNonInterrupt } from "./syncers/rounds";
import { freshTaskLabel } from "./tasknames";

export const FOLLOW_SETTING = "review.follow_through";
export const INTAKE_SETTING = "review.intake_machine";

type IntakePeer = Pick<PeerView, "installation" | "name" | "state">;

export interface IntakeAnswer {
  readonly claimed: boolean;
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

export const intakeNamed = (userDir: string) =>
  Effect.map(readConfig(userDir).pipe(Effect.orElseSucceed(() => ({}))), (config) => {
    const named = configValue(config, INTAKE_SETTING);
    return Schema.is(Schema.String)(named) ? named : "";
  });

export const answerIntake = (claimed: Requested["claimed"], claim: string, host: string) =>
  Effect.map(claimed(claim), (yes) => ({ claimed: yes, host }) satisfies IntakeAnswer);

export interface Requested {
  readonly claimed: (suffix: string) => Effect.Effect<boolean>;
  readonly start: (
    project: string,
    id: string,
    target: string,
    title: string,
  ) => Effect.Effect<void, never, PlatformServices>;
}

export const requestedOver: (
  claimed: Requested["claimed"],
  registry: RegistryApi,
  env: PluginEnv,
  hosted: Context.Context<HostServices>,
) => Requested = (claimed, registry, env, hosted) => ({
  claimed,
  start: (project, id, target, title) =>
    Effect.gen(function* () {
      const request = `review-requested:${mrId(target) ?? target}`;
      const generation = yield* registry.resolve({ project, id });
      const admitted = yield* registry.start({
        generation,
        request,
        project,
        input: { target },
        text: {},
        task: null,
        taskLabel: yield* freshTaskLabel(
          { ...env, cwd: project },
          { workflow: id, inputs: { target }, goal: undefined, title },
          false,
        ),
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
      catchNonInterrupt((cause) =>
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

const askLive = (intake: Intake, peers: ReadonlyArray<IntakePeer>, claim: string) =>
  Effect.forEach(
    Arr.filter(peers, (peer) => peer.state === "live"),
    (peer) =>
      intake.ask(peer.name, claim).pipe(
        Effect.map((answer) => ({ peer, answer: Option.some(answer) })),
        catchNonInterrupt((cause) =>
          Effect.as(Effect.logWarning(`could not ask ${peer.name} about review intake`, cause), {
            peer,
            answer: Option.none<IntakeAnswer>(),
          }),
        ),
      ),
    { concurrency: "unbounded" },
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

// WARNING: a peer's label is local to this Machine, so a live peer is matched by the host name it answers with.
const intakeMachine = Effect.fn("ReviewRequests.intake")(function* (
  intake: Intake,
  named: string,
  peers: ReadonlyArray<IntakePeer>,
) {
  const answered = yield* askLive(intake, peers, "");
  const hostOf = (peer: IntakePeer) =>
    Arr.findFirst(answered, (one) => one.peer.installation === peer.installation).pipe(
      Option.flatMap((one) => one.answer),
      Option.match({ onNone: () => peer.name, onSome: (answer) => answer.host }),
    );
  const owner = intakeOwner(named, [
    { ...intake.me, peer: Option.none<IntakePeer>() },
    ...Arr.map(peers, (peer) => ({
      installation: peer.installation,
      host: hostOf(peer),
      peer: Option.some(peer),
    })),
  ]);
  return owner.peer;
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
  const peers = yield* opts.intake.peers;
  const owner = yield* intakeMachine(opts.intake, yield* intakeNamed(env.userDir), peers);
  if (Option.isSome(owner)) {
    if (owner.value.state !== "live") {
      for (const { url, claim } of yield* listRequests(env, host, logins)) {
        if (!(yield* opts.requested.claimed(claim))) {
          yield* sayOnce(
            env,
            `review-requested-waits:${claim}`,
            `${url} asks you to review it, and waits: ${owner.value.name} takes your GitLab review requests and is away, so it starts there when it is back.`,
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
    const answered = yield* askLive(opts.intake, peers, claim);
    if (!Arr.every(answered, ({ answer }) => Option.isSome(answer) && !answer.value.claimed)) {
      continue;
    }
    const checkout = yield* repositoryCheckout(env, `https://${project}`);
    if (checkout === null || !("path" in checkout)) {
      const why =
        checkout === null
          ? `no checkout under the Projects root has ${project} as its remote.`
          : checkout.error;
      yield* sayOnce(
        env,
        `review-requested-unplaced:${mr}`,
        `${url} asks you to review it, and it cannot start. ${why} Its review starts on the next round once the checkout is found.`,
      );
      continue;
    }
    const following = Arr.filter(
      (yield* savedModules({ ...env, cwd: checkout.path })).entries,
      (entry) => entry.follows === FOLLOW_SETTING,
    );
    if (following.length === 1) {
      yield* opts.requested.start(checkout.path, following[0]!.id, url, title);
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
