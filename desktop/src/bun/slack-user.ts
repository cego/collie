import * as Str from "effect/String";
import * as Arr from "effect/Array";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Option,
  Schema,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64Url from "effect/encoding/Base64Url";
import { slackApi, slackOAuth, missingSlackScopes } from "../../../src/slack";
import type { SlackOAuthAnswer } from "../../../src/slack";
import {
  GrantRecordJson,
  compareSlackGrantRecords,
  decodeSlackGrantRecord,
  isNewerSlackGrantRecord,
  slackUserLines,
} from "../../../src/slack-grant-model";
import type { SlackGrant, SlackGrantRecord } from "../../../src/slack-grant-model";
import { redact } from "../../../src/redact";
import {
  slackRedirectUrl,
  SLACK_CLIENT_ID,
  SLACK_CALLBACK_PATH,
  SLACK_CALLBACK_PORT,
  SLACK_USER_SCOPES,
  SIGN_IN_TO_PICK,
} from "../shared/slack";
import type { Keyring } from "./credentials";
import { NOT_SIGNED_IN } from "../shared/flock";

export const SlackUserGrant = Schema.Struct({
  clientId: Schema.String,
  accessToken: Schema.String,
  refreshToken: Schema.String,
  expiresAt: Schema.Finite,
  userId: Schema.String,
  userName: Schema.String,
  teamId: Schema.String,
  teamName: Schema.String,
  scopes: Schema.String,
});
export type SlackUserGrant = typeof SlackUserGrant.Type;
const LegacyGrantJson = Schema.fromJsonString(SlackUserGrant);
const decodeLegacyGrant = Schema.decodeOption(LegacyGrantJson);
const encodeGrantRecord = Schema.encodeEffect(GrantRecordJson);

export { slackUserLines };

export const decodeGrantRecord = (text: string) => {
  const versioned = decodeSlackGrantRecord(text);
  if (versioned !== null) {
    const returned: SlackGrantRecord | null = versioned;
    return returned;
  }
  const legacy = Option.getOrNull(decodeLegacyGrant(text));
  if (legacy === null) {
    const returned: SlackGrantRecord | null = null;
    return returned;
  }
  const returned: SlackGrantRecord | null = {
    kind: "grant",
    sessionId: "legacy",
    signedInAt: 0,
    generation: 1,
    updatedAt: 0,
    ...legacy,
  };
  return returned;
};

export const decodeGrant = (text: string) => {
  const record = decodeGrantRecord(text);
  const returned: SlackUserGrant | null =
    record !== null && record.kind === "grant" ? record : null;
  return returned;
};

export const SIGN_IN_EXPIRED = "Slack sign-in expired: sign in again";
const RENEW_BEFORE = Duration.hours(1);
const CALLBACK_LIMIT = "5 minutes";

export const pkceChallenge = (verifier: string) =>
  Base64Url.encode(new Bun.CryptoHasher("sha256").update(verifier).digest());
const secret = () => Base64Url.encode(SecureRandom.randomBytesUnsafe(32));

export const slackAuthorizeUrl = (
  clientId: string,
  state: string,
  challenge: string,
  port = SLACK_CALLBACK_PORT,
) =>
  `https://slack.com/oauth/v2/authorize?${new URLSearchParams({
    client_id: clientId,
    user_scope: Arr.join(SLACK_USER_SCOPES, ","),
    redirect_uri: slackRedirectUrl(port),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })}`;

type Given = ReadonlyArray<{ readonly name: string; readonly failed: string | null }>;

const userTokens = (answer: typeof SlackOAuthAnswer.Type) => {
  const tokens = answer.authed_user ?? (answer.token_type === "user" ? answer : undefined);
  return tokens?.access_token !== undefined &&
    tokens.refresh_token !== undefined &&
    tokens.expires_in !== undefined
    ? {
        access: tokens.access_token,
        refresh: tokens.refresh_token,
        expiresIn: tokens.expires_in,
        scope: tokens.scope ?? "",
      }
    : null;
};

const listen = (
  state: string,
  open: (url: string) => Effect.Effect<void>,
  urlFor: (port: number) => string,
  port: number,
) =>
  Effect.gen(function* () {
    const arrived = yield* Deferred.make<URLSearchParams>();
    const server = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          Bun.serve({
            // WARNING: a held port refuses here; browsers fall back to it for localhost.
            hostname: "127.0.0.1",
            port,
            fetch: (request) => {
              const at = new URL(request.url);
              if (at.pathname !== SLACK_CALLBACK_PATH) {
                return new Response("Not found", { status: 404 });
              }
              Deferred.doneUnsafe(arrived, Effect.succeed(at.searchParams));
              return new Response(
                "<!doctype html><title>Collie</title><p>You can close this tab.</p>",
                { headers: { "content-type": "text/html; charset=utf-8" } },
              );
            },
          }),
        catch: () =>
          `Port ${port} is in use, so Slack cannot answer; close what holds it and sign in again`,
      }),
      (server) => Effect.promise(() => server.stop()),
    );
    const bound = server.port ?? port;
    yield* open(urlFor(bound));
    const answer = yield* Deferred.await(arrived).pipe(
      Effect.timeoutOrElse({
        duration: CALLBACK_LIMIT,
        orElse: () => Effect.fail("Slack sign-in got no answer within 5 minutes; sign in again"),
      }),
    );
    if (answer.get("state") !== state) {
      return yield* Effect.fail("Slack's answer was not for this sign-in, so nothing was kept");
    }
    const error = answer.get("error");
    if (error === "access_denied") {
      return yield* Effect.fail("Slack sign-in was cancelled");
    }
    const code = answer.get("code");
    if (error !== null || code === null) {
      return yield* Effect.fail(`Slack sign-in failed: ${error ?? "no code"}`);
    }
    return { code, redirect: slackRedirectUrl(bound) };
  }).pipe(Effect.scoped);

export const slackUserSession = Effect.fnUntraced(function* (options: {
  readonly keyring: Keyring;
  readonly give: (text: string) => Effect.Effect<Given>;
  readonly open: (url: string) => Effect.Effect<void>;
  readonly retireBot: Effect.Effect<unknown, string>;
  readonly pullFromHosts?: Effect.Effect<ReadonlyArray<SlackGrantRecord>>;
  readonly client?: HttpClient.HttpClient;
  readonly callbackPort?: number;
}) {
  const port = options.callbackPort ?? SLACK_CALLBACK_PORT;
  // WARNING: a refresh token works once, so renewals never overlap.
  const lock = Semaphore.makeUnsafe(1);
  let trouble: string | null = null;
  const changed = yield* SubscriptionRef.make(0);
  const tell = SubscriptionRef.update(changed, (n) => n + 1);
  const keptRecord = options.keyring
    .lookup("slack-user-grant")
    .pipe(Effect.map((text) => (text ? decodeGrantRecord(text) : null)));
  const kept = Effect.map(keptRecord, (record) =>
    record !== null && record.kind === "grant" ? record : null,
  );
  const storeRecord = (record: SlackGrantRecord, label: string) =>
    Effect.gen(function* () {
      const text = yield* encodeGrantRecord(record).pipe(
        Effect.mapError(() => "Slack's sign-in could not be kept"),
      );
      yield* options.keyring.store("slack-user-grant", label, text);
      trouble = null;
      yield* tell;
      return text;
    });
  const keep = (grant: SlackGrant) =>
    Effect.gen(function* () {
      const text = yield* storeRecord(grant, "Slack sign-in");
      const given = yield* options.give(text);
      yield* options.retireBot.pipe(
        Effect.catch((reason) => Effect.logWarning(`Slack bot token removal: ${reason}`)),
      );
      return given;
    });
  const adoptFromHosts =
    options.pullFromHosts === undefined
      ? Effect.succeed<SlackGrantRecord | null>(null)
      : Effect.gen(function* () {
          const remote = yield* options.pullFromHosts!.pipe(Effect.orElseSucceed(() => []));
          if (remote.length === 0) {
            return null;
          }
          return yield* lock.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* keptRecord.pipe(Effect.orElseSucceed(() => null));
              let best: SlackGrantRecord | null = null;
              for (const candidate of remote) {
                if (!isNewerSlackGrantRecord(candidate, current)) {
                  continue;
                }
                if (best === null || compareSlackGrantRecords(candidate, best) > 0) {
                  best = candidate;
                }
              }
              if (best === null) {
                return null;
              }
              yield* storeRecord(
                best,
                best.kind === "grant" ? "Slack sign-in" : "Slack signed out",
              ).pipe(Effect.ignore);
              return best;
            }),
          );
        });
  const hidden = (grant: SlackUserGrant | null) => (reason: string) =>
    redact(
      Arr.reduce(
        grant === null ? [] : [grant.accessToken, grant.refreshToken],
        reason,
        (said, token) => Arr.join(Str.split(said, token), "<redacted>"),
      ),
    );

  const signIn = Effect.gen(function* () {
    // WARNING: a grant from another app renews only against that app.
    const id = (yield* kept)?.clientId ?? SLACK_CLIENT_ID;
    const state = secret();
    const verifier = secret();
    const { code, redirect } = yield* listen(
      state,
      options.open,
      (bound) => slackAuthorizeUrl(id, state, pkceChallenge(verifier), bound),
      port,
    );
    const answer = yield* slackOAuth(
      { client_id: id, code, code_verifier: verifier, redirect_uri: redirect },
      options.client,
    );
    if (answer.access_token !== undefined) {
      return yield* Effect.fail("Slack's answer carried a bot token, so nothing was kept");
    }
    const tokens = userTokens(answer);
    if (answer.authed_user === undefined || tokens === null) {
      return yield* Effect.fail("Slack's answer had no user token, so nothing was kept");
    }
    if (!Arr.contains(Str.split(tokens.scope, ","), "chat:write")) {
      return yield* Effect.fail(
        "Slack did not grant chat:write, so nothing was kept; sign in again and allow it",
      );
    }
    const owner = yield* slackApi(tokens.access, options.client).tokenOwner();
    if (owner.bot_id !== undefined || owner.user_id !== answer.authed_user.id) {
      return yield* Effect.fail(
        `Slack says the token is ${owner.user_id}'s, not ${answer.authed_user.id}'s, so nothing was kept`,
      );
    }
    const now = yield* Clock.currentTimeMillis;
    const grant: SlackGrant = {
      kind: "grant",
      sessionId: secret(),
      signedInAt: now,
      generation: 1,
      updatedAt: now,
      clientId: id,
      accessToken: tokens.access,
      refreshToken: tokens.refresh,
      expiresAt: now + tokens.expiresIn * 1000,
      userId: owner.user_id,
      userName: owner.user,
      teamId: owner.team_id,
      teamName: owner.team,
      scopes: tokens.scope,
    };
    const given = yield* lock.withPermits(1)(keep(grant));
    return { grant, given };
  }).pipe(Effect.mapError(hidden(null)));

  const renew = (now: boolean) =>
    Effect.gen(function* () {
      const before = yield* kept;
      if (before === null) {
        return null;
      }
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const grant = yield* kept;
          if (grant === null || grant.refreshToken !== before.refreshToken) {
            return null;
          }
          const left = grant.expiresAt - (yield* Clock.currentTimeMillis);
          if (!now && trouble === null && left > Duration.toMillis(RENEW_BEFORE)) {
            return null;
          }
          const tokens = yield* slackOAuth(
            {
              client_id: grant.clientId,
              grant_type: "refresh_token",
              refresh_token: grant.refreshToken,
            },
            options.client,
          ).pipe(
            Effect.map(userTokens),
            Effect.filterOrFail(
              (found) => found !== null,
              () => "Slack's renewal had no user token",
            ),
            Effect.tapError(() =>
              Effect.sync(() => {
                trouble = SIGN_IN_EXPIRED;
              }).pipe(Effect.andThen(tell)),
            ),
          );
          const renewedAt = yield* Clock.currentTimeMillis;
          return yield* keep({
            ...grant,
            generation: grant.generation + 1,
            updatedAt: renewedAt,
            accessToken: tokens.access,
            refreshToken: tokens.refresh,
            expiresAt: renewedAt + tokens.expiresIn * 1000,
            scopes: tokens.scope || grant.scopes,
          });
        }).pipe(Effect.mapError(hidden(before))),
      );
    });

  const channels = Effect.gen(function* () {
    yield* adoptFromHosts;
    const before = yield* kept;
    if (before === null) {
      return yield* Effect.fail(SIGN_IN_TO_PICK);
    }
    if (before.expiresAt <= (yield* Clock.currentTimeMillis)) {
      yield* renew(true);
    }
    const grant = (yield* kept) ?? before;
    return yield* slackApi(grant.accessToken, options.client)
      .channels()
      .pipe(Effect.mapError(hidden(grant)));
  });

  const state = Effect.map(kept, (grant) => ({
    signedIn: grant === null ? null : { user: grant.userName, team: grant.teamName },
    trouble:
      trouble ??
      (grant !== null && missingSlackScopes(grant.scopes).length > 0
        ? `Slack needs ${Arr.join(missingSlackScopes(grant.scopes), ", ")}: sign in again`
        : null),
  }));

  return {
    state,
    changes: SubscriptionRef.changes(changed).pipe(
      Stream.mapEffect(() => state.pipe(Effect.orElseSucceed(() => NOT_SIGNED_IN))),
    ),
    signIn,
    renew,
    channels,
    adoptFromHosts,
    signOut: lock.withPermits(1)(
      Effect.gen(function* () {
        const tombstone: SlackGrantRecord = {
          kind: "signed_out",
          signedOutAt: yield* Clock.currentTimeMillis,
        };
        const text = yield* storeRecord(tombstone, "Slack signed out");
        return yield* options.give(text);
      }),
    ),
  };
});
