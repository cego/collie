import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Arr from "effect/Array";
import { Schema, SchemaGetter } from "effect";

export const ConnectionId = Schema.Literals([
  "gitlab",
  "github",
  "linear",
  "helle",
  "slack",
  "docker",
]);
export type ConnectionId = typeof ConnectionId.Type;

export const CONNECTION_NAMES = {
  gitlab: "GitLab",
  github: "GitHub",
  linear: "Linear",
  helle: "Helle",
  slack: "Slack",
  docker: "Docker",
} satisfies Record<ConnectionId, string>;

export const ConnectionAlert = Schema.Struct({
  id: ConnectionId,
  state: Schema.Literals(["broken", "absent"]),
  detail: Schema.String,
  fix: Schema.String,
  since: Schema.String,
  runId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ConnectionAlert" });
export type ConnectionAlert = typeof ConnectionAlert.Type;

export const ConnectionReading = Schema.Union([
  Schema.Struct({ state: Schema.Literal("ok"), account: Schema.String, detail: Schema.String }),
  Schema.Struct({
    state: Schema.Literals(["absent", "broken"]),
    detail: Schema.String,
    fix: Schema.String,
    reusable: Schema.optionalKey(Schema.Struct({ from: Schema.String })),
  }),
]);
export type ConnectionReading = typeof ConnectionReading.Type;

export const Connection = Schema.Struct({ id: ConnectionId, reading: ConnectionReading });
export type Connection = typeof Connection.Type;

// WARNING: until the next protocol bump a sign-in is sent as protocol 4's slack-user, not slack.
export const HostConnections = Schema.Array(
  Schema.Struct({ id: Schema.String, reading: ConnectionReading }),
).pipe(
  Schema.decodeTo(Schema.Array(Connection), {
    decode: SchemaGetter.transform(
      Arr.flatMap(({ id, reading }) => {
        const now = id === "slack-user" ? "slack" : id === "slack" ? "" : id;
        return Schema.is(ConnectionId)(now) ? [{ id: now, reading }] : [];
      }),
    ),
    encode: SchemaGetter.transform(
      Arr.map(({ id, reading }) => ({ id: id === "slack" ? "slack-user" : id, reading })),
    ),
  }),
);

export const ConnectionLogin = Schema.Struct({ host: Schema.String, token: Schema.String });
export type ConnectionLogin = typeof ConnectionLogin.Type;

export const ConnectionUse = Schema.Struct({
  id: Schema.String,
  connections: Schema.Struct({
    needs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ with: Schema.String }))),
    uses: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Struct({ with: Schema.String, without: Schema.String })),
    ),
  }),
});
export const HOST_CONNECTION_USES: ReadonlyArray<typeof ConnectionUse.Type> = [
  {
    id: "Notifications",
    connections: {
      uses: { slack: { with: "Posts the toasts you keep on, as you", without: "Toasts only" } },
    },
  },
];

export const connectionsLines = (connections: ReadonlyArray<Connection>) =>
  Arr.join(
    Arr.map(
      connections,
      ({ id, reading }) =>
        `${pipe(`${id} `, Str.padEnd(10))}${reading.state}${reading.state === "ok" ? ` · ${reading.account}` : ""}: ${reading.detail}${reading.state === "ok" ? "" : `\n          Fix: ${reading.fix}`}`,
    ),
    "\n",
  );
