import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Base64Url from "effect/encoding/Base64Url";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { Clock, Effect, FileSystem, Schema, Semaphore } from "effect";
import type { PluginEnv } from "./env";
import { redact } from "./redact";
import { slackOAuth } from "./slack";
import type { SlackOAuth, SlackOAuthAnswer } from "./slack";
import {
  GrantRecordJson,
  SLACK_FALLBACK_RENEW_BEFORE_MS,
  SLACK_RENEW_BEFORE_MS,
  SlackGrant,
  SlackGrantRecord,
  SlackSignedOut,
  compareSlackGrantRecords,
  decodeSlackGrantRecord,
  isNewerSlackGrantRecord,
  isSlackRenewalLeader,
  slackUserLines,
} from "./slack-grant-model";

export {
  SLACK_FALLBACK_RENEW_BEFORE_MS,
  SLACK_RENEW_BEFORE_MS,
  SlackGrant,
  SlackGrantRecord,
  SlackSignedOut,
  compareSlackGrantRecords,
  decodeSlackGrantRecord,
  isNewerSlackGrantRecord,
  isSlackRenewalLeader,
  slackUserLines,
};

export const collieConfigDir = (env: Pick<PluginEnv, "home" | "raw">) =>
  `${env.raw.XDG_CONFIG_HOME || `${env.home}/.config`}/collie`;

export const slackGrantPath = (env: Pick<PluginEnv, "home" | "raw">) =>
  `${collieConfigDir(env)}/slack-user-grant.json`;

export const slackUserEnvFile = (env: Pick<PluginEnv, "home" | "raw">) =>
  `${collieConfigDir(env)}/slack-user.env`;

const encodeRecordEffect = Schema.encodeEffect(GrantRecordJson);

export const redactSlackTokens = (
  message: string,
  tokens: ReadonlyArray<string | null | undefined>,
) =>
  redact(
    Arr.reduce(tokens, message, (said, token) =>
      token !== undefined && token !== null && token !== ""
        ? Arr.join(Str.split(said, token), "<redacted>")
        : said,
    ),
  );

const writeAtomic0600 = (dir: string, file: string, content: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(dir, { recursive: true });
    const suffix = Base64Url.encode(SecureRandom.randomBytesUnsafe(8));
    const tmp = `${file}.${process.pid}.${suffix}.tmp`;
    yield* fs.writeFileString(tmp, content, { mode: 0o600 });
    yield* fs.chmod(tmp, 0o600);
    yield* fs.rename(tmp, file);
  });

export const readSlackGrantRecord = (env: Pick<PluginEnv, "home" | "raw">) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = slackGrantPath(env);
    if (
      !(yield* fs.exists(file).pipe(Effect.mapError(() => "Slack's grant file could not be read")))
    ) {
      return null;
    }
    const text = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError(() => "Slack's grant file could not be read"));
    const decoded = decodeSlackGrantRecord(text);
    if (decoded === null) {
      return yield* Effect.fail("Slack's grant file could not be read");
    }
    return decoded;
  });

const renewalLocks = new Map<string, Semaphore.Semaphore>();

const lockFor = (file: string) => {
  const existing = renewalLocks.get(file);
  if (existing !== undefined) {
    return existing;
  }
  const created = Semaphore.makeUnsafe(1);
  renewalLocks.set(file, created);
  return created;
};

const writeSlackGrantRecordUnlocked = (
  env: Pick<PluginEnv, "home" | "raw">,
  record: SlackGrantRecord,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const current = yield* readSlackGrantRecord(env).pipe(Effect.orElseSucceed(() => null));
    if (!isNewerSlackGrantRecord(record, current)) {
      return { applied: false as const, record: current! };
    }
    const encoded = yield* encodeRecordEffect(record).pipe(
      Effect.mapError(() => "Slack's grant could not be encoded"),
    );
    const dir = collieConfigDir(env);
    const envFile = slackUserEnvFile(env);
    if (record.kind === "grant") {
      yield* writeAtomic0600(dir, envFile, slackUserLines(record)).pipe(
        Effect.mapError(() => "Slack's sign-in file could not be written"),
      );
    } else {
      yield* fs
        .remove(envFile, { force: true })
        .pipe(Effect.mapError(() => "Slack's sign-in file could not be removed"));
    }
    yield* writeAtomic0600(dir, slackGrantPath(env), `${encoded}\n`).pipe(
      Effect.mapError(() => "Slack's grant file could not be written"),
    );
    return { applied: true as const, record };
  });

export const writeSlackGrantRecord = (
  env: Pick<PluginEnv, "home" | "raw">,
  record: SlackGrantRecord,
) => lockFor(slackGrantPath(env)).withPermits(1)(writeSlackGrantRecordUnlocked(env, record));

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

const isRefreshTokenRejected = (reason: string) =>
  Str.includes("invalid_refresh_token")(reason) ||
  Str.includes("token_revoked")(reason) ||
  Str.includes("invalid_grant")(reason);

const newestFromPeers = (current: SlackGrant, records: ReadonlyArray<SlackGrantRecord>) => {
  let best: SlackGrantRecord | null = null;
  for (const candidate of records) {
    if (!isNewerSlackGrantRecord(candidate, current)) {
      continue;
    }
    if (best === null || compareSlackGrantRecords(candidate, best) > 0) {
      best = candidate;
    }
  }
  return best;
};

export interface RenewSlackOptions {
  readonly force?: boolean;
  readonly renewBeforeMs?: number;
  readonly expectedRefreshToken?: string;
  readonly oauth?: SlackOAuth;
  readonly queryPeers?: Effect.Effect<ReadonlyArray<SlackGrantRecord>>;
  readonly pushToPeers?: (record: SlackGrantRecord) => Effect.Effect<void>;
}

export const renewSlackGrant = (
  env: Pick<PluginEnv, "home" | "raw">,
  options: RenewSlackOptions = {},
) =>
  lockFor(slackGrantPath(env)).withPermits(1)(
    Effect.gen(function* () {
      const current = yield* readSlackGrantRecord(env);
      if (current === null || current.kind === "signed_out") {
        return null;
      }
      if (
        options.expectedRefreshToken !== undefined &&
        current.refreshToken !== options.expectedRefreshToken
      ) {
        return { renewed: false as const, adopted: false as const, grant: current };
      }
      const now = yield* Clock.currentTimeMillis;
      const renewBefore = options.renewBeforeMs ?? SLACK_RENEW_BEFORE_MS;
      if (options.force !== true && current.expiresAt - now > renewBefore) {
        return { renewed: false as const, adopted: false as const, grant: current };
      }
      const oauth = options.oauth ?? ((params: Record<string, string>) => slackOAuth(params));
      const answered = yield* oauth({
        client_id: current.clientId,
        grant_type: "refresh_token",
        refresh_token: current.refreshToken,
      }).pipe(
        Effect.mapError((reason) =>
          redactSlackTokens(reason, [current.accessToken, current.refreshToken]),
        ),
        Effect.result,
      );
      if (answered._tag === "Failure") {
        if (isRefreshTokenRejected(answered.failure) && options.queryPeers !== undefined) {
          const fromPeers = yield* options.queryPeers.pipe(Effect.orElseSucceed(() => []));
          const best = newestFromPeers(current, fromPeers);
          if (best !== null) {
            const written = yield* writeSlackGrantRecordUnlocked(env, best).pipe(
              Effect.mapError((reason) =>
                redactSlackTokens(reason, [
                  current.accessToken,
                  current.refreshToken,
                  ...(best.kind === "grant" ? [best.accessToken, best.refreshToken] : []),
                ]),
              ),
            );
            if (written.applied && options.pushToPeers !== undefined) {
              yield* options
                .pushToPeers(written.record)
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Slack grant peer push failed", cause),
                  ),
                );
            }
            if (written.record.kind === "signed_out") {
              return null;
            }
            return { renewed: false as const, adopted: true as const, grant: written.record };
          }
        }
        return yield* Effect.fail(answered.failure);
      }
      const tokens = userTokens(answered.success);
      if (tokens === null) {
        return yield* Effect.fail("Slack's renewal had no user token");
      }
      const updatedAt = yield* Clock.currentTimeMillis;
      const next: SlackGrant = {
        ...current,
        generation: current.generation + 1,
        updatedAt,
        accessToken: tokens.access,
        refreshToken: tokens.refresh,
        expiresAt: updatedAt + tokens.expiresIn * 1000,
        scopes: tokens.scope || current.scopes,
      };
      const written = yield* writeSlackGrantRecordUnlocked(env, next).pipe(
        Effect.mapError((reason) =>
          redactSlackTokens(reason, [
            current.accessToken,
            current.refreshToken,
            next.accessToken,
            next.refreshToken,
          ]),
        ),
      );
      if (options.pushToPeers !== undefined) {
        yield* options
          .pushToPeers(written.record)
          .pipe(
            Effect.catchCause((cause) => Effect.logWarning("Slack grant peer push failed", cause)),
          );
      }
      return {
        renewed: true as const,
        adopted: false as const,
        grant: written.record.kind === "grant" ? written.record : next,
      };
    }),
  );
