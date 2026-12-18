import { Clock, Effect } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { PluginEnv } from "./env";
import { clearConnectionProbeCache } from "./connections";
import { glabLoginOn } from "./forge/gitlab-checks";
import { shell } from "./mr";
import type { Runner } from "./mr";
import type { SlackOAuth } from "./slack";
import { renewSlackGrant } from "./slack-grant";
import { CONNECTION_REFRESH_EVERY, everyOnConnections } from "./syncers/connections";

export const GITLAB_OAUTH_RENEW_BEFORE_MS = 30 * 60_000;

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
}

export const connectionRefresh = (env: PluginEnv, options: ConnectionRefreshOptions = {}) => {
  const run = options.run ?? shell;
  const round = Effect.gen(function* () {
    yield* renewSlackGrant(env, {
      oauth: options.oauth,
      renewBeforeMs: options.renewBeforeMs,
    }).pipe(Effect.catch((reason) => Effect.logWarning(`Slack token refresh failed: ${reason}`)));
    yield* refreshGitlabOAuthOnce(env, run).pipe(
      Effect.catchCause((cause) => Effect.logWarning("GitLab OAuth2 refresh failed", cause)),
    );
  });
  return everyOnConnections(CONNECTION_REFRESH_EVERY, round);
};
