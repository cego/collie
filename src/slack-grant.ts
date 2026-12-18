import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Base64Url from "effect/encoding/Base64Url";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { Clock, Effect, FileSystem, Option, Schema, Semaphore } from "effect";
import type { PluginEnv } from "./env";
import { redact } from "./redact";
import { slackOAuth } from "./slack";
import type { SlackOAuth, SlackOAuthAnswer } from "./slack";

export const SLACK_RENEW_BEFORE_MS = 60 * 60_000;

export const collieConfigDir = (env: Pick<PluginEnv, "home" | "raw">) =>
  `${env.raw.XDG_CONFIG_HOME || `${env.home}/.config`}/collie`;

export const slackGrantPath = (env: Pick<PluginEnv, "home" | "raw">) =>
  `${collieConfigDir(env)}/slack-user-grant.json`;

export const slackUserEnvFile = (env: Pick<PluginEnv, "home" | "raw">) =>
  `${collieConfigDir(env)}/slack-user.env`;

export const SlackGrant = Schema.Struct({
  kind: Schema.Literal("grant"),
  sessionId: Schema.String,
  signedInAt: Schema.Finite,
  generation: Schema.Finite,
  updatedAt: Schema.Finite,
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
export type SlackGrant = typeof SlackGrant.Type;

export const SlackSignedOut = Schema.Struct({
  kind: Schema.Literal("signed_out"),
  signedOutAt: Schema.Finite,
});
export type SlackSignedOut = typeof SlackSignedOut.Type;

export const SlackGrantRecord = Schema.Union([SlackGrant, SlackSignedOut]);
export type SlackGrantRecord = typeof SlackGrantRecord.Type;

const GrantRecordJson = Schema.fromJsonString(SlackGrantRecord);
const decodeRecordOption = Schema.decodeOption(GrantRecordJson);
const encodeRecordEffect = Schema.encodeEffect(GrantRecordJson);

export const decodeSlackGrantRecord = (text: string) => Option.getOrNull(decodeRecordOption(text));

export const slackUserLines = (
  grant: Pick<SlackGrant, "accessToken" | "userId" | "teamId" | "scopes">,
) =>
  `SLACK_USER_TOKEN=${grant.accessToken}\nSLACK_USER_ID=${grant.userId}\nSLACK_TEAM_ID=${grant.teamId}\nSLACK_USER_SCOPES=${grant.scopes}\n`;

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

const sessionTimestamp = (record: SlackGrantRecord) =>
  record.kind === "grant" ? record.signedInAt : record.signedOutAt;

export const compareSlackGrantRecords = (a: SlackGrantRecord, b: SlackGrantRecord) => {
  const aTime = sessionTimestamp(a);
  const bTime = sessionTimestamp(b);
  if (aTime !== bTime) {
    return aTime > bTime ? 1 : -1;
  }
  if (a.kind !== b.kind) {
    return a.kind === "signed_out" ? 1 : -1;
  }
  if (a.kind === "signed_out" || b.kind === "signed_out") {
    return 0;
  }
  if (a.sessionId !== b.sessionId) {
    return a.sessionId > b.sessionId ? 1 : -1;
  }
  if (a.generation !== b.generation) {
    return a.generation > b.generation ? 1 : -1;
  }
  if (a.expiresAt !== b.expiresAt) {
    return a.expiresAt > b.expiresAt ? 1 : -1;
  }
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt > b.updatedAt ? 1 : -1;
  }
  return 0;
};

export const isNewerSlackGrantRecord = (
  candidate: SlackGrantRecord,
  current: SlackGrantRecord | null,
) => current === null || compareSlackGrantRecords(candidate, current) > 0;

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

export const writeSlackGrantRecord = (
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
    yield* writeAtomic0600(dir, slackGrantPath(env), `${encoded}\n`).pipe(
      Effect.mapError(() => "Slack's grant file could not be written"),
    );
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
    return { applied: true as const, record };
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

export interface RenewSlackOptions {
  readonly force?: boolean;
  readonly renewBeforeMs?: number;
  readonly expectedRefreshToken?: string;
  readonly oauth?: SlackOAuth;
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
        return { renewed: false as const, grant: current };
      }
      const now = yield* Clock.currentTimeMillis;
      const renewBefore = options.renewBeforeMs ?? SLACK_RENEW_BEFORE_MS;
      if (options.force !== true && current.expiresAt - now > renewBefore) {
        return { renewed: false as const, grant: current };
      }
      const oauth = options.oauth ?? ((params: Record<string, string>) => slackOAuth(params));
      const answer = yield* oauth({
        client_id: current.clientId,
        grant_type: "refresh_token",
        refresh_token: current.refreshToken,
      }).pipe(
        Effect.mapError((reason) =>
          redactSlackTokens(reason, [current.accessToken, current.refreshToken]),
        ),
      );
      const tokens = userTokens(answer);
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
      const written = yield* writeSlackGrantRecord(env, next).pipe(
        Effect.mapError((reason) =>
          redactSlackTokens(reason, [
            current.accessToken,
            current.refreshToken,
            next.accessToken,
            next.refreshToken,
          ]),
        ),
      );
      return {
        renewed: true as const,
        grant: written.record.kind === "grant" ? written.record : next,
      };
    }),
  );
