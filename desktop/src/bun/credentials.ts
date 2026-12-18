import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import {
  Effect,
  FileSystem,
  Option,
  Queue,
  Result,
  Schedule,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { CommandLine } from "effect/process";
import { BunFileSystem } from "@effect/platform-bun";
import type { PlatformError } from "effect/PlatformError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { GITLAB_HOST, SCOPES, TokenSelf } from "../../../src/gitlab-token";
import { inTerminal } from "../../../src/in-terminal";
import { scriptLine } from "../../../src/script";
import type { OnboardRun } from "../shared/flock";
import { spawned } from "./machine";
import type { ShellRoute } from "./machine";
import { CHILD_CWD, childEnv, which } from "./login-env";
import { ranWith, shOn, tracked } from "./onboarding";
import { redact } from "../../../src/redact";
import type { HostRefused, RequestConflict } from "../../../src/board-model";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import { isNewerSlackGrantRecord } from "../../../src/slack-grant-model";
import type { SlackGrantRecord } from "../../../src/slack-grant-model";
import { decodeGrant, decodeGrantRecord, slackUserLines } from "./slack-user";
import { linearViewer } from "../../../src/linear";

export const GITLAB = `https://${GITLAB_HOST}`;

export type KeyringEntry = "gitlab-token" | "helle-token" | "slack-user-grant" | "linear-key";

export interface Keyring {
  readonly lookup: (key: KeyringEntry) => Effect.Effect<string | null, string>;
  readonly store: (key: KeyringEntry, label: string, value: string) => Effect.Effect<void, string>;
  readonly clear: (key: KeyringEntry) => Effect.Effect<void, string>;
}

const ENTRIES: ReadonlyArray<KeyringEntry> = ["gitlab-token", "helle-token"];

const parsed = (text: string) =>
  new Map(
    Arr.flatMap(Str.split(text, "\n"), (line) => {
      const at = Option.getOrElse(pipe_(line, Str.indexOf("=")), () => -1);
      return at > 0
        ? [[pipe_(line, Str.slice(0, at)), pipe_(line, Str.slice(at + 1))] as const]
        : [];
    }),
  );

const fromSecretTool = (tool: string) =>
  Effect.gen(function* () {
    const found = new Map<string, string>();
    if (which(tool) === null) {
      return found;
    }
    for (const key of ENTRIES) {
      // WARNING: a locked keyring may wait on an unlock prompt; Desktop's launch does not.
      const ran = yield* ranWith([tool, "lookup", "service", "collie-desktop", "key", key]).pipe(
        Effect.timeoutOption("5 seconds"),
      );
      if (Option.isSome(ran) && ran.value.code === 0 && ran.value.out !== "") {
        found.set(key, ran.value.out);
      }
    }
    return found;
  });

// WARNING: until it exists, an earlier Desktop's Secret Service entries are copied into it.
export const credentialsFile: (
  dir: string,
  secretTool?: string,
) => Keyring & { readonly forgetSlackBot: Effect.Effect<void, string> } = (
  dir: string,
  secretTool = "secret-tool",
) => {
  const file = `${dir}/credentials`;
  const lock = Semaphore.makeUnsafe(1);
  const write = (values: ReadonlyMap<string, string>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
      yield* fs.chmod(dir, 0o700);
      yield* fs.remove(`${file}.new`, { force: true });
      const text = Arr.join(
        Arr.map([...values], ([key, value]) => `${key}=${value}\n`),
        "",
      );
      yield* fs.writeFileString(`${file}.new`, text, { mode: 0o600 });
      yield* fs.rename(`${file}.new`, file);
    });
  const load = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    if (yield* fs.exists(file)) {
      return parsed(yield* fs.readFileString(file));
    }
    const found = yield* fromSecretTool(secretTool).pipe(
      Effect.orElseSucceed(() => new Map<string, string>()),
    );
    // WARNING: written only with something in it, so a keyring that did not answer is asked again.
    if (found.size > 0) {
      yield* write(found);
    }
    return found;
  });
  const locked = <A>(effect: Effect.Effect<A, PlatformError, FileSystem.FileSystem>) =>
    lock
      .withPermits(1)(effect)
      .pipe(
        Effect.mapError((error) => `${file}: ${error.message}`),
        Effect.provide(BunFileSystem.layer),
      );
  // WARNING: written even when nothing is left, so an earlier Desktop's keyring is not copied back.
  const forget = (key: string) =>
    locked(
      load.pipe(
        Effect.flatMap((values) => {
          const left = new Map(values);
          left.delete(key);
          return write(left);
        }),
      ),
    );
  return {
    lookup: (key) => locked(load.pipe(Effect.map((values) => values.get(key) ?? null))),
    store: (key, _label, value) =>
      locked(load.pipe(Effect.flatMap((values) => write(new Map(values).set(key, value))))),
    clear: forget,
    // WARNING: an older Collie's bot token, which nothing reads any more.
    forgetSlackBot: forget("slack-token"),
  };
};

export const secretsFor = (keyring: Keyring) =>
  Effect.gen(function* () {
    const lines: Array<readonly [string, KeyringEntry]> = [
      ["GITLAB_TOKEN", "gitlab-token"],
      ["HELLE_API_TOKEN", "helle-token"],
    ];
    let text = "";
    for (const [name, key] of lines) {
      const value = yield* keyring.lookup(key);
      if (value !== null) {
        text += `${name}=${value}\n`;
      }
    }
    return text;
  });

export const gitlabToken = (base: string, token: string) =>
  HttpClient.execute(
    HttpClientRequest.get(`${base}/api/v4/personal_access_tokens/self`).pipe(
      HttpClientRequest.setHeader("PRIVATE-TOKEN", token),
    ),
  ).pipe(
    Effect.mapError((error) => `could not ask ${base} about the token: ${error.message}`),
    Effect.flatMap((response) =>
      response.status === 200
        ? response.text.pipe(Effect.mapError((error) => error.message))
        : Effect.fail(`${base} did not accept that token (${response.status})`),
    ),
    Effect.flatMap((text) =>
      Schema.decodeEffect(TokenSelf)(text).pipe(Effect.mapError((e) => e.message)),
    ),
    Effect.flatMap(({ expires_at, scopes }) =>
      scopes !== undefined && Arr.some(SCOPES, (scope) => !scopes.includes(scope))
        ? Effect.fail(`the token needs the ${Arr.join(SCOPES, " and ")} scopes`)
        : Effect.succeed({ expires: expires_at }),
    ),
    Effect.provide(FetchHttpClient.layer),
  );

export const SLACK_APP = "slack://open";
export const SLACK_WEB = "https://app.slack.com/client";

const HelleMe = Schema.fromJsonString(
  Schema.Struct({
    user_id: Schema.String,
    display_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);

export const helleOwner = (base: string, token: string) =>
  HttpClient.execute(
    HttpClientRequest.get(`${base}/api/v1/me`).pipe(HttpClientRequest.bearerToken(token)),
  ).pipe(
    Effect.mapError((error) => `could not ask Helle about the token: ${error.message}`),
    Effect.flatMap((response) =>
      response.status === 200
        ? response.text.pipe(Effect.mapError((error) => error.message))
        : Effect.fail(
            response.status === 401 || response.status === 403
              ? "Helle refused that token; make a new one with /helle token"
              : `Helle answered ${response.status}`,
          ),
    ),
    Effect.flatMap((text) =>
      Schema.decodeEffect(HelleMe)(text).pipe(Effect.mapError((e) => e.message)),
    ),
    Effect.map((me) => me.display_name ?? me.user_id),
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.fail("Helle did not answer; try again"),
    }),
    Effect.provide(FetchHttpClient.layer),
  );

// WARNING: Linear says no to a bad key as it does to a rate limit, so only its own words name the key.
export const linearOwner = (url: string, key: string) =>
  linearViewer({ url, key, file: "Desktop" }).pipe(
    Effect.map(({ viewer, organization }) => `${viewer.name} in ${organization.name}`),
    Effect.mapError((failed) =>
      pipe_(failed.message, Str.includes("did not accept"))
        ? "Linear refused that key; make a new personal API key under Linear's Settings, Security & access"
        : failed.message,
    ),
  );

const GIVE_LIMIT = "15 seconds";

const onEvery = (routes: ReadonlyArray<ShellRoute>, script: string, stdin: string, token: string) =>
  Effect.forEach(
    routes,
    (route) =>
      shOn(route, script, new TextEncoder().encode(stdin)).pipe(
        Effect.flatMap(({ err, out, code }) =>
          code === 0 ? Effect.succeed(null) : Effect.fail(Str.trim(err + out) || `exited ${code}`),
        ),
        Effect.timeoutOrElse({
          duration: GIVE_LIMIT,
          orElse: () => Effect.fail("not reached; it is given when it next connects"),
        }),
        Effect.catch((failed) =>
          Effect.succeed(redact(Arr.join(Str.split(failed, token), "<redacted>"))),
        ),
        Effect.map((failed) => ({ name: route.machine.name, failed })),
      ),
    { concurrency: "unbounded" },
  );

// WARNING: suppress login output, which a paired host would record as the shell result.
export const giveToken = (routes: ReadonlyArray<ShellRoute>, host: string, token: string) =>
  onEvery(
    routes,
    `command -v glab >/dev/null 2>&1 || { echo "Install glab on this Machine, then try again" >&2; exit 127; }; glab auth login --hostname ${Result.getOrThrow(CommandLine.quote(host))} --stdin >/dev/null 2>&1 || { echo "glab refused the login; check the token and host" >&2; exit 1; }`,
    `${token}\n`,
    token,
  );

export const GITHUB_WEB_LOGIN = "gh auth login --hostname github.com --web";

export const giveGithub = (routes: ReadonlyArray<ShellRoute>, token: string) =>
  onEvery(
    routes,
    'command -v gh >/dev/null 2>&1 || { echo "Install gh on this Machine, then try again" >&2; exit 127; }; gh auth login --hostname github.com --with-token >/dev/null 2>&1 || { echo "gh refused the login; check the token" >&2; exit 1; }',
    `${token}\n`,
    token,
  );

export const giveHelle = (routes: ReadonlyArray<ShellRoute>, url: string, token: string) =>
  onEvery(
    routes,
    'umask 077 && mkdir -p "$HOME/.config/helle" && cat > "$HOME/.config/helle/env.new" && mv "$HOME/.config/helle/env.new" "$HOME/.config/helle/env"',
    `HELLE_API_URL=${url}\nHELLE_API_TOKEN=${token}\n`,
    token,
  );

export const giveLinear = (routes: ReadonlyArray<ShellRoute>, url: string, key: string) =>
  onEvery(
    routes,
    'umask 077 && mkdir -p "$HOME/.config/linear" && cat > "$HOME/.config/linear/env.new" && mv "$HOME/.config/linear/env.new" "$HOME/.config/linear/env"',
    `LINEAR_API_URL=${url}\nLINEAR_API_KEY=${key}\n`,
    key,
  );

const COLLIE_CONFIG = '"${XDG_CONFIG_HOME:-$HOME/.config}/collie"';
const writeCollieFile = (file: string) =>
  `umask 077 && mkdir -p ${COLLIE_CONFIG} && rm -f ${COLLIE_CONFIG}/${file}.new && cat > ${COLLIE_CONFIG}/${file}.new && mv ${COLLIE_CONFIG}/${file}.new ${COLLIE_CONFIG}/${file}`;

// WARNING: an older Collie's bot token in slack.env goes either way.
export const giveSlackUser = (routes: ReadonlyArray<ShellRoute>, text: string) => {
  const grant = text === "" ? null : decodeGrant(text);
  const bot = `rm -f ${COLLIE_CONFIG}/slack.env`;
  return grant === null
    ? onEvery(routes, `rm -f ${COLLIE_CONFIG}/slack-user.env && ${bot}`, "", "<no-token>")
    : onEvery(
        routes,
        `${writeCollieFile("slack-user.env")} && ${bot}`,
        slackUserLines(grant),
        grant.accessToken,
      );
};

type SlackGrantRpcFailure = HostRefused | RequestConflict | RpcClientError.RpcClientError;

export interface SlackGrantDoor {
  readonly slackGrant: Effect.Effect<SlackGrantRecord | null, SlackGrantRpcFailure>;
  readonly setSlackGrant: (asked: {
    readonly record: SlackGrantRecord;
    readonly request: string;
  }) => Effect.Effect<SlackGrantRecord, SlackGrantRpcFailure>;
}

const isUnsupportedSlackGrantRpc = (error: SlackGrantRpcFailure) => error._tag === "RpcClientError";

const slackRpcError = (error: SlackGrantRpcFailure, record: SlackGrantRecord) => {
  const raw =
    error._tag === "HostRefused"
      ? error.reason
      : error._tag === "RequestConflict"
        ? error.reason
        : error.message;
  const tokens = record.kind === "grant" ? [record.accessToken, record.refreshToken] : [];
  return redact(
    Arr.reduce(tokens, raw, (said, token) =>
      token !== "" ? Arr.join(Str.split(said, token), "<redacted>") : said,
    ),
  );
};

export const giveSlackGrantToHost = (
  route: ShellRoute,
  text: string,
  door: SlackGrantDoor | undefined,
  request: Effect.Effect<string>,
) =>
  Effect.gen(function* () {
    const legacy = () =>
      giveSlackUser([route], text).pipe(Effect.map((all) => all[0]?.failed ?? null));
    if (door === undefined) {
      return "it isn't connected; it is synced when it connects";
    }
    const record: SlackGrantRecord = decodeGrantRecord(text) ?? {
      kind: "signed_out",
      signedOutAt: 0,
    };
    const current = yield* door.slackGrant.pipe(Effect.result);
    if (current._tag === "Failure") {
      return isUnsupportedSlackGrantRpc(current.failure)
        ? yield* legacy()
        : slackRpcError(current.failure, record);
    }
    if (!isNewerSlackGrantRecord(record, current.success)) {
      return null;
    }
    const sent = yield* door.setSlackGrant({ record, request: yield* request }).pipe(Effect.result);
    if (sent._tag === "Failure") {
      return isUnsupportedSlackGrantRpc(sent.failure)
        ? yield* legacy()
        : slackRpcError(sent.failure, record);
    }
    return null;
  });

export const oneLine = (value: string) => value !== "" && !/[\r\n]/.test(value);

const LOGIN_LIMIT = "10 minutes";
const URL_IN = /https:\/\/[\w\-.~:/?#[\]@!$&'()*+,;=%]+/;
const SHIM = '"$HOME/.cache/collie/login-browser"';
const HANDED = '"$HOME/.cache/collie/login-url"';

const callbackPort = (url: string) =>
  Option.liftThrowable(
    () => new URL(new URL(url).searchParams.get("redirect_uri") ?? "").port,
  )().pipe(
    Option.map(Number),
    Option.filter((port) => port > 0),
  );

// WARNING: Claude Code's callback goes to $BROWSER's shim, which forwards it to open here.
export const claudeLoginThrough = Effect.fn("Desktop.claudeLoginThrough")(function* (
  route: ShellRoute,
  open: (url: string) => Effect.Effect<void>,
  codes: Queue.Queue<string>,
  told: (run: OnboardRun) => Effect.Effect<void>,
  start: OnboardRun,
) {
  const run = tracked(told, start);
  const login = { step: "claude-login", title: "Claude Code logged in" } as const;
  yield* run.step({
    ...login,
    status: "running",
    detail: "Approve the login in your browser",
  });
  const shimmed = yield* shOn(
    route,
    `mkdir -p "$HOME/.cache/collie" && rm -f ${HANDED} && printf '#!/bin/sh\\necho "$1" > %s\\n' '${HANDED}' > ${SHIM} && chmod +x ${SHIM}`,
  ).pipe(Effect.result);
  if (shimmed._tag === "Failure" || shimmed.success.code !== 0) {
    yield* run.step({ ...login, status: "failed", detail: "could not start the login there" });
    return { ended: false, run: run.current() };
  }
  // WARNING: over SSH no terminal is passed through, so the Machine's own script gives one.
  const command = yield* route.sh(
    `export BROWSER=${SHIM}; if [ -t 0 ]; then exec claude auth login; else ${scriptLine("claude auth login")}; fi`,
  );
  const child = yield* inTerminal(command, { env: childEnv(), cwd: CHILD_CWD }, spawned);
  const printed = child.output.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map((line) => URL_IN.exec(line)?.[0]),
    Stream.filter((url) => url !== undefined),
    // WARNING: read to the end all the same: a login whose output is not read dies of SIGPIPE.
    Stream.runForEach((url) =>
      Arr.some(run.current().steps, (step) => step.step === login.step && step.url !== undefined)
        ? Effect.void
        : run.step({
            ...login,
            url,
            detail: "Approve the login in your browser, or open this and paste the code it shows",
          }),
    ),
    Effect.ignore,
  );
  const handed = shOn(route, `cat ${HANDED} 2>/dev/null && rm -f ${HANDED}`).pipe(
    Effect.flatMap(({ out }) =>
      Str.trim(out) === "" ? Effect.fail("not yet") : Effect.succeed(Str.trim(out)),
    ),
    Effect.retry({ schedule: Schedule.spaced("1 second") }),
    Effect.flatMap((url) =>
      Option.match(callbackPort(url), {
        onNone: () => Effect.void,
        onSome: (port) => route.forward(port),
      }).pipe(Effect.ignore, Effect.andThen(open(url))),
    ),
  );
  const typed = Queue.take(codes).pipe(
    Effect.flatMap((code) => child.type(`${code}\n`)),
    Effect.forever,
  );
  const code = yield* Effect.raceFirst(
    child.exitCode,
    Effect.all([printed, handed, typed], { concurrency: "unbounded" }).pipe(
      Effect.andThen(Effect.never),
    ),
  ).pipe(Effect.timeoutOption(LOGIN_LIMIT));
  const ended = Option.isSome(code) && code.value === 0;
  if (!ended) {
    yield* run.step({
      ...login,
      status: "failed",
      detail: "the login did not finish",
      command: "claude auth login",
    });
  }
  return { ended, run: run.current() };
}, Effect.scoped);
