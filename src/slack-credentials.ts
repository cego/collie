import * as Str from "effect/String";
import * as Arr from "effect/Array";
import { Clock, Effect, FileSystem, Result } from "effect";
import type { PluginEnv } from "./env";
import type { ConnectionReading } from "./connection-model";
import { slackApi, slackOAuth, missingSlackScopes } from "./slack";
import type { SlackOAuth } from "./slack";
import { isString } from "./schema";
import {
  collieConfigDir,
  readSlackGrantRecord,
  redactSlackTokens,
  renewSlackGrant,
  slackUserEnvFile,
} from "./slack-grant";
import type { RenewSlackOptions } from "./slack-grant";

export type SlackPeerLookup = Pick<RenewSlackOptions, "queryPeers" | "pushToPeers">;

const slackBotEnvPath = (env: Pick<PluginEnv, "home" | "raw">) =>
  `${collieConfigDir(env)}/slack.env`;
export const slackUserEnvPath = slackUserEnvFile;

export const SLACK_FIX = "Sign in again to Slack in Desktop Settings › Connections";
const SIGN_IN = "Sign in to Slack in Desktop Settings › Connections";
export const SLACK_BOT_RETIRED = "Collie no longer posts with a Slack bot token: sign in to Slack";

const SLACK_AUTH_FAILURE_RE =
  /token_expired|invalid_auth|not_authed|account_inactive|token_revoked|missing_scope|invalid_refresh_token|ekm_access_denied|org_login_required|HTTP 401|HTTP 403|Not signed in to Slack|no longer posts with a Slack bot token|Slack's sign-in file could not be read|lacks the token, user or team|token is a bot's|token belongs to|token is for team|Slack needs /i;

export const isSlackAuthFailure = (reason: string) => SLACK_AUTH_FAILURE_RE.test(reason);

const isTokenExpired = (reason: string) => Str.includes("token_expired")(reason);

const verifyOwner = (
  api: typeof slackApi,
  token: string,
  user: string,
  team: string,
  secrets: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const owner = yield* api(token)
      .tokenOwner()
      .pipe(Effect.mapError((reason) => redactSlackTokens(reason, secrets)));
    if (owner.bot_id !== undefined) {
      return yield* Effect.fail("token is a bot's");
    }
    if (owner.user_id !== user) {
      return yield* Effect.fail(`token belongs to ${owner.user_id}, not ${user}`);
    }
    if (owner.team_id !== team) {
      return yield* Effect.fail(`token is for team ${owner.team_id}, not ${team}`);
    }
    return owner;
  });

const signedInFromGrant = (
  env: Pick<PluginEnv, "home" | "raw">,
  api: typeof slackApi,
  oauth: SlackOAuth,
  record: NonNullable<Effect.Success<ReturnType<typeof readSlackGrantRecord>>>,
  peers: SlackPeerLookup = {},
) =>
  Effect.gen(function* () {
    if (record.kind === "signed_out") {
      return yield* Effect.fail<ConnectionReading>({
        state: "absent",
        detail: "Not signed in to Slack on this Machine",
        fix: SIGN_IN,
      });
    }
    let grant = record;
    let renewedOnce = false;
    const now = yield* Clock.currentTimeMillis;
    if (grant.expiresAt <= now) {
      const renewed = yield* renewSlackGrant(env, {
        force: true,
        expectedRefreshToken: grant.refreshToken,
        oauth,
        ...peers,
      });
      if (renewed === null) {
        return yield* Effect.fail<ConnectionReading>({
          state: "absent",
          detail: "Not signed in to Slack on this Machine",
          fix: SIGN_IN,
        });
      }
      grant = renewed.grant;
      renewedOnce = true;
    }
    const secrets = [
      record.accessToken,
      record.refreshToken,
      grant.accessToken,
      grant.refreshToken,
    ];
    const first = yield* verifyOwner(
      api,
      grant.accessToken,
      grant.userId,
      grant.teamId,
      secrets,
    ).pipe(Effect.result);
    if (Result.isSuccess(first)) {
      return { token: grant.accessToken, owner: first.success, scopes: grant.scopes };
    }
    if (renewedOnce || !isTokenExpired(first.failure)) {
      return yield* Effect.fail(first.failure);
    }
    const renewed = yield* renewSlackGrant(env, {
      force: true,
      expectedRefreshToken: grant.refreshToken,
      oauth,
      ...peers,
    });
    if (renewed === null) {
      return yield* Effect.fail<ConnectionReading>({
        state: "absent",
        detail: "Not signed in to Slack on this Machine",
        fix: SIGN_IN,
      });
    }
    const next = renewed.grant;
    const owner = yield* verifyOwner(api, next.accessToken, next.userId, next.teamId, [
      ...secrets,
      next.accessToken,
      next.refreshToken,
    ]);
    return { token: next.accessToken, owner, scopes: next.scopes };
  });

const signedInAs = (
  env: Pick<PluginEnv, "home" | "raw">,
  api: typeof slackApi,
  oauth: SlackOAuth,
  peers: SlackPeerLookup = {},
) =>
  Effect.gen(function* () {
    const record = yield* readSlackGrantRecord(env);
    if (record !== null) {
      return yield* signedInFromGrant(env, api, oauth, record, peers);
    }
    const fs = yield* FileSystem.FileSystem;
    const file = slackUserEnvPath(env);
    const unreadable = () => "Slack's sign-in file could not be read";
    if (!(yield* fs.exists(file).pipe(Effect.mapError(unreadable)))) {
      const bot =
        env.raw.SLACK_BOT_TOKEN !== undefined ||
        (yield* fs.exists(slackBotEnvPath(env)).pipe(Effect.mapError(unreadable)));
      return yield* Effect.fail<ConnectionReading>({
        state: "absent",
        detail: bot ? SLACK_BOT_RETIRED : "Not signed in to Slack on this Machine",
        fix: SIGN_IN,
      });
    }
    const broken = (detail: string) =>
      Effect.fail<ConnectionReading>({ state: "broken", detail, fix: SLACK_FIX });
    const text = yield* fs.readFileString(file).pipe(Effect.mapError(unreadable));
    const field = (name: string) =>
      Str.trim(new RegExp(`^${name}=(.+)$`, "m").exec(text)?.[1] ?? "");
    const [token, user, team] = [
      field("SLACK_USER_TOKEN"),
      field("SLACK_USER_ID"),
      field("SLACK_TEAM_ID"),
    ];
    if (!token || !user || !team) {
      return yield* broken(`${file} lacks the token, user or team`);
    }
    const owner = yield* verifyOwner(api, token, user, team, [token]);
    return { token, owner, scopes: field("SLACK_USER_SCOPES") };
  }).pipe(
    Effect.mapError((reason) => {
      const returned: ConnectionReading = isString(reason)
        ? { state: "broken", detail: reason, fix: SLACK_FIX }
        : reason;
      return returned;
    }),
  );

const defaultOAuth: SlackOAuth = (parameters) => slackOAuth(parameters);

export const probeSlack = (
  env: Pick<PluginEnv, "home" | "raw">,
  api = slackApi,
  oauth: SlackOAuth = defaultOAuth,
  peers: SlackPeerLookup = {},
) =>
  signedInAs(env, api, oauth, peers).pipe(
    Effect.map(({ owner, scopes }) => {
      const returned: ConnectionReading =
        missingSlackScopes(scopes).length > 0
          ? {
              state: "broken",
              detail: `Slack needs ${Arr.join(missingSlackScopes(scopes), ", ")}`,
              fix: "Sign in again to Slack in Desktop Settings › Connections",
            }
          : { state: "ok", account: owner.team, detail: `Posts as ${owner.user} in ${owner.team}` };
      return returned;
    }),
    Effect.catch(Effect.succeed),
  );

export const slackUserToken = (
  env: Pick<PluginEnv, "home" | "raw">,
  api = slackApi,
  oauth: SlackOAuth = defaultOAuth,
  peers: SlackPeerLookup = {},
) =>
  signedInAs(env, api, oauth, peers).pipe(
    Effect.map(({ token }) => token),
    Effect.mapError((reading) => reading.detail),
  );
