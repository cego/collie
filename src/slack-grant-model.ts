import * as Arr from "effect/Array";
import { Option, Schema } from "effect";

export const SLACK_RENEW_BEFORE_MS = 60 * 60_000;
export const SLACK_FALLBACK_RENEW_BEFORE_MS = 25 * 60_000;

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

export const GrantRecordJson = Schema.fromJsonString(SlackGrantRecord);
const decodeRecordOption = Schema.decodeOption(GrantRecordJson);

export const decodeSlackGrantRecord = (text: string) => Option.getOrNull(decodeRecordOption(text));

export const slackUserLines = (
  grant: Pick<SlackGrant, "accessToken" | "userId" | "teamId" | "scopes">,
) =>
  `SLACK_USER_TOKEN=${grant.accessToken}\nSLACK_USER_ID=${grant.userId}\nSLACK_TEAM_ID=${grant.teamId}\nSLACK_USER_SCOPES=${grant.scopes}\n`;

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

export const isSlackRenewalLeader = (
  selfInstallation: string,
  livePeerInstallations: ReadonlyArray<string>,
) => Arr.every(livePeerInstallations, (peer) => selfInstallation <= peer);
