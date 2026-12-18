import { Clock, Effect } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { PluginEnv } from "./env";
import { clearConnectionProbeCache } from "./connections";
import { isTransientConnectionError } from "./connection-health";
import type { ConnectionHealthService } from "./connection-health";
import { glabLoginOn } from "./forge/gitlab-checks";
import { shell } from "./mr";
import type { Runner } from "./mr";
import type { SlackOAuth } from "./slack";
import { SLACK_FIX } from "./slack-credentials";
import {
  SLACK_FALLBACK_RENEW_BEFORE_MS,
  SLACK_RENEW_BEFORE_MS,
  isSlackRenewalLeader,
  renewSlackGrant,
} from "./slack-grant";
import type { SlackGrantRecord } from "./slack-grant";
import { CONNECTION_REFRESH_EVERY, everyOnConnections } from "./syncers/connections";

export const GITLAB_OAUTH_RENEW_BEFORE_MS = 30 * 60_000;

export interface SlackPeerSync {
  readonly installation: string;
  readonly livePeerInstallations: Effect.Effect<ReadonlyArray<string>>;
  readonly queryPeers: Effect.Effect<ReadonlyArray<SlackGrantRecord>>;
  readonly pushToPeers: (record: SlackGrantRecord) => Effect.Effect<void>;
}

export const refreshGitlabOAuthOnce = (
  env: PluginEnv,
  run: Runner<ChildProcessSpawner.ChildProcessSpawner> = shell,
) =>
  Effect.gen(function* () {
    if (env.raw.GITLAB_TOKEN || env.raw.GITLAB_ACCESS_TOKEN || env.raw.OAUTH_TOKEN) {
      return { refreshed: false as const };
    }
    const login = yield* glabLoginOn(env);
    const expiry = yield* login.expiry(run, env.cwd);
    if (expiry === null) {
      return { refreshed: false as const };
    }
    const now = yield* Clock.currentTimeMillis;
    if (expiry - now > GITLAB_OAUTH_RENEW_BEFORE_MS) {
      return { refreshed: false as const };
    }
    const ok = yield* login.refresh(run, env.cwd);
    clearConnectionProbeCache();
    return { refreshed: true as const, ok };
  });

export interface ConnectionRefreshOptions {
  readonly run?: Runner<ChildProcessSpawner.ChildProcessSpawner>;
  readonly oauth?: SlackOAuth;
  readonly renewBeforeMs?: number;
  readonly slackPeers?: SlackPeerSync;
  readonly connectionHealth?: ConnectionHealthService;
}

export const connectionRefresh = (env: PluginEnv, options: ConnectionRefreshOptions = {}) => {
  const run = options.run ?? shell;
  const round = Effect.gen(function* () {
    let renewBeforeMs = options.renewBeforeMs;
    if (renewBeforeMs === undefined && options.slackPeers !== undefined) {
      const live = yield* options.slackPeers.livePeerInstallations.pipe(
        Effect.orElseSucceed(() => []),
      );
      renewBeforeMs = isSlackRenewalLeader(options.slackPeers.installation, live)
        ? SLACK_RENEW_BEFORE_MS
        : SLACK_FALLBACK_RENEW_BEFORE_MS;
    }
    const refreshed = yield* renewSlackGrant(env, {
      oauth: options.oauth,
      renewBeforeMs,
      queryPeers: options.slackPeers?.queryPeers,
      pushToPeers: options.slackPeers?.pushToPeers,
    }).pipe(
      Effect.catch((reason) =>
        Effect.gen(function* () {
          yield* Effect.logWarning(`Slack token refresh failed: ${reason}`);
          if (options.connectionHealth !== undefined && !isTransientConnectionError(reason)) {
            yield* options.connectionHealth
              .observe(
                "slack",
                { state: "broken", detail: reason, fix: SLACK_FIX },
                { source: "caller" },
              )
              .pipe(Effect.ignore);
          }
          return null;
        }),
      ),
    );
    if (refreshed !== null && (refreshed.renewed || refreshed.adopted)) {
      clearConnectionProbeCache();
    }
    yield* refreshGitlabOAuthOnce(env, run).pipe(
      Effect.catchCause((cause) => Effect.logWarning("GitLab OAuth2 refresh failed", cause)),
    );
  });
  return everyOnConnections(CONNECTION_REFRESH_EVERY, round);
};
