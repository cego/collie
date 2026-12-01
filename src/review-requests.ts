import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Str from "effect/String";
import { Effect, FileSystem, Schema } from "effect";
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

type IntakePeer = Pick<PeerView, "installation" | "name" | "state" | "since">;

export interface IntakeAnswer {
  readonly claimed: boolean;
  readonly named: string;
}

export interface Intake {
  readonly me: { readonly installation: string; readonly host: string };
  readonly peers: Effect.Effect<ReadonlyArray<IntakePeer>>;
  readonly ask: (peer: string, claim: string) => Effect.Effect<IntakeAnswer, HostRefused>;
}

const shortName = (name: string) => Str.toLowerCase(Str.split(Str.trim(name), ".")[0] ?? "");

export const intakeOwner = <P extends IntakePeer>(
  named: string,
  me: Intake["me"],
  peers: ReadonlyArray<P>,
) => {
  const wanted = shortName(named);
  if (wanted !== "") {
    return shortName(me.host) === wanted
      ? { here: true as const }
      : {
          here: false as const,
          owner: Option.getOrUndefined(
            Arr.findFirst(peers, (peer) => shortName(peer.name) === wanted),
          ),
        };
  }
  const first = Arr.head(Arr.sortWith(peers, (peer) => peer.installation, Order.String));
  return Option.isSome(first) && first.value.installation < me.installation
    ? { here: false as const, owner: first.value }
    : { here: true as const };
};

export const intakeNamed = (userDir: string) =>
  Effect.map(readConfig(userDir).pipe(Effect.orElseSucceed(() => ({}))), (config) => {
    const named = configValue(config, INTAKE_SETTING);
    return Schema.is(Schema.String)(named) ? named : "";
  });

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
      Effect.catchCause((cause) =>
        Effect.logWarning(`could not start a review of ${target}`, cause),
      ),
    ),
});

// WARNING: News keeps only its latest lines, so what was said is kept beside it; one line per notice, never trimmed.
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

const unclaimedElsewhere = (
  intake: Intake,
  peers: ReadonlyArray<IntakePeer>,
  named: string,
  claim: string,
) =>
  Effect.forEach(
    Arr.filter(peers, (peer) => peer.state === "live"),
    (peer) =>
      intake.ask(peer.name, claim).pipe(
        Effect.map((answer) => !answer.claimed && answer.named === named),
        Effect.catchCause((cause) =>
          Effect.as(Effect.logWarning(`could not ask ${peer.name} about ${claim}`, cause), false),
        ),
      ),
  ).pipe(Effect.map(Arr.every(Boolean)));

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
  const owner = intakeOwner(named, opts.intake.me, peers);
  if (!owner.here) {
    if (owner.owner === undefined) {
      yield* sayOnce(
        env,
        `review-requested-named:${named}`,
        `${INTAKE_SETTING} names ${named}: GitLab review requests start only on the Machine whose host name is ${named}, and none is paired here by that name.`,
      );
    } else if (owner.owner.state !== "live") {
      yield* sayOnce(
        env,
        `review-requested-away:${owner.owner.installation}:${owner.owner.since ?? ""}`,
        `${owner.owner.name} takes your GitLab review requests and is away: they start there when it is back.`,
      );
    }
    return;
  }
  const gitlab = FORGES.gitlab;
  const login = logins.get(host) ?? (yield* gitlab.login(env.cwd, shell, host));
  if (login === null) {
    return;
  }
  logins.set(host, login);
  const listed = yield* gitlab.reviewRequests(host, login, env.cwd, shell);
  if (!listed.ok) {
    if (listed.status === 401 || listed.status === 403) {
      logins.delete(host);
    }
    return;
  }
  if (listed.value.length === 0) {
    logins.delete(host);
  }
  for (const { url, title, author } of listed.value) {
    const mr = mrId(url);
    const ref = mrRefOf(url);
    if (author === login || mr === null || ref?.project == null) {
      continue;
    }
    if (yield* opts.requested.claimed(followClaim(mr, login))) {
      continue;
    }
    if (!(yield* unclaimedElsewhere(opts.intake, peers, named, followClaim(mr, login)))) {
      continue;
    }
    const checkout = yield* repositoryCheckout(env, `https://${ref.project}`);
    if (checkout === null || !("path" in checkout)) {
      yield* sayOnce(
        env,
        `review-requested-unplaced:${mr}`,
        `${url} asks you to review it, and no checkout under the Projects root has ${ref.project} as its remote: clone it there and it starts on the next round.`,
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
