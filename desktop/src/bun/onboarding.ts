import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import { Clock, Duration, Effect, FileSystem, Option, Result, Schema, Stream } from "effect";
import { CommandLine } from "effect/process";
import { verifiedRunner as sharedVerifiedRunner } from "../../../src/releases";
import { ActionFailed, SETTLED } from "../shared/flock";
import type { OnboardRun, OnboardStep, Skippable } from "../shared/flock";
import { riderArgv } from "../../../src/ssh-argv";
import { collieSaid, machineConnect, spawned } from "./machine";
import type { Route, RouteFailure, ShellRoute } from "./machine";
import { CHILD_CWD, childEnv } from "./login-env";

export const RELEASES = "https://github.com/cego/collie/releases/download";

const OS = new Map([
  ["Linux", "linux"],
  ["Darwin", "darwin"],
]);
const ARCH = new Map([
  ["x86_64", "x64"],
  ["amd64", "x64"],
  ["aarch64", "arm64"],
  ["arm64", "arm64"],
]);

export const platformOf = (uname: string) => {
  const [os, arch = ""] = Str.split(Str.trim(uname), /\s+/);
  const [named, cpu] = [OS.get(os), ARCH.get(arch)];
  return named !== undefined && cpu !== undefined ? `${named}-${cpu}` : null;
};

export const verifiedRunner = (...args: Parameters<typeof sharedVerifiedRunner>) =>
  sharedVerifiedRunner(...args).pipe(Effect.mapError((refused) => refused.reason));

export const ranWith = (command: ReadonlyArray<string>, stdin?: Uint8Array) =>
  Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawned(() =>
        Bun.spawn([...command], {
          env: childEnv(),
          cwd: CHILD_CWD,
          stdin: stdin ?? "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const [out, err, code] = yield* Effect.promise(() =>
        Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]),
      );
      return { out, err, code };
    }),
  );

export const shOn = (route: ShellRoute, script: string, stdin?: Uint8Array) =>
  route.execute?.(script, stdin) ??
  Effect.flatMap(route.sh(script), (command) => ranWith(command, stdin));

// WARNING: sha256sum on Linux, shasum on macOS.
const SHA256 = "{ sha256sum 2>/dev/null || shasum -a 256; }";

const placedAt = (version: string) => `"$HOME/.cache/collie/runners/collie-${version}"`;

const place = (route: ShellRoute, version: string, runner: { bytes: Uint8Array; sha256: string }) =>
  Effect.gen(function* () {
    const file = placedAt(version);
    const there = yield* shOn(route, `${SHA256} < ${file} 2>/dev/null`);
    if (pipe_(there.out, Str.slice(0, 64)) === runner.sha256) {
      return;
    }
    // WARNING: not shOn: a link carries stdin as text, which would change a binary's bytes.
    const upload = yield* route.sh(
      Arr.join(
        [
          `set -e; mkdir -p "$HOME/.cache/collie/runners"; f=${file}; cat > "$f.new"`,
          `[ "$(${SHA256} < "$f.new" | cut -c1-64)" = ${runner.sha256} ] || { rm -f "$f.new"; echo "the runner changed on its way to ${route.machine.name}" >&2; exit 1; }`,
          `chmod +x "$f.new"; mv "$f.new" "$f"`,
        ],
        "; ",
      ),
    );
    const put = yield* ranWith(upload, runner.bytes);
    if (put.code !== 0) {
      return yield* Effect.fail(
        Str.trim(put.err) || `could not put the runner on ${route.machine.name}`,
      );
    }
  });

const Ended = Schema.Literals([
  "done",
  "in_place",
  "skipped",
  "needs_root",
  "needs_human",
  "failed",
]);

const Line = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ event: Schema.Literal("start"), step: Schema.String, title: Schema.String }),
    Schema.Struct({
      event: Schema.Literal("human"),
      step: Schema.String,
      detail: Schema.String,
      url: Schema.String,
      port: Schema.optionalKey(Schema.Finite),
    }),
    Schema.Struct({
      event: Schema.Literal("result"),
      step: Schema.String,
      status: Ended,
      detail: Schema.String,
      command: Schema.optionalKey(Schema.String),
      url: Schema.optionalKey(Schema.String),
    }),
    Schema.Struct({ ok: Schema.Literal(true) }),
    Schema.Struct({
      ok: Schema.Literal(false),
      error: Schema.Struct({ message: Schema.String }),
    }),
  ]),
);
const lineOf = Schema.decodeUnknownOption(Line);

export const NOT_STARTED: OnboardRun = { steps: [], ready: null, reason: null, at: 0 };

export const onboardingSkips = (
  before: ReadonlyArray<OnboardStep>,
  skipping: ReadonlyArray<Skippable>,
  restoring?: Skippable,
) =>
  Arr.filter(
    ["helle", "linear"] as const,
    (step) =>
      step !== restoring &&
      (skipping.includes(step) ||
        Arr.some(before, (one) => one.step === step && one.status === "skipped")),
  );

export const tracked = (told: (run: OnboardRun) => Effect.Effect<void>, start = NOT_STARTED) => {
  let run = start;
  const change = (to: (now: OnboardRun) => OnboardRun) =>
    Effect.suspend(() => {
      run = to(run);
      return told(run);
    });
  return {
    current: () => run,
    change,
    step: (step: Pick<OnboardStep, "step"> & Partial<OnboardStep>) =>
      change((now) => {
        const at = Option.getOrElse(
          Arr.findFirstIndex(now.steps, ({ step: name }) => name === step.step),
          () => -1,
        );
        const steps =
          at === -1
            ? [...now.steps, { title: step.step, status: "running" as const, ...step }]
            : Arr.map(now.steps, (one, i) => (i === at ? { ...one, ...step } : one));
        return { ...now, steps };
      }),
    end: (ready: boolean, reason: string | null) =>
      Effect.flatMap(Clock.currentTimeMillis, (at) =>
        change((now) => ({ ...now, ready, reason, at })),
      ),
  };
};

export interface OnboardWith {
  readonly version: string;
  readonly releases: string;
  readonly runners: string;
  readonly key?: string;
  readonly secrets?: string;
  readonly open?: (url: string) => Effect.Effect<void>;
  readonly skip?: ReadonlyArray<Skippable>;
  readonly gitlabHost?: string;
}

export const onboardThrough = Effect.fn("Desktop.onboardThrough")(function* (
  route: ShellRoute,
  {
    version,
    releases,
    runners,
    key,
    secrets = "",
    open = () => Effect.void,
    skip = [],
    gitlabHost,
  }: OnboardWith,
  told: (run: OnboardRun) => Effect.Effect<void>,
  start: OnboardRun = NOT_STARTED,
) {
  const run = tracked(told, start);
  const runner = { step: "runner", title: `Collie ${version}'s runner, signed` } as const;
  yield* run.step({ ...runner, status: "running" });
  const placed = yield* Effect.gen(function* () {
    const uname = yield* shOn(route, "uname -sm");
    const platform = platformOf(uname.out);
    if (platform === null) {
      return yield* Effect.fail(
        `Collie has no runner for ${Str.trim(uname.out) || "this Machine"}`,
      );
    }
    const verified = yield* verifiedRunner(releases, version, platform, runners, key);
    yield* place(route, version, verified);
    return verified;
  }).pipe(Effect.result);
  if (placed._tag === "Failure") {
    yield* run.step({ ...runner, status: "failed", detail: placed.failure });
    yield* run.end(false, null);
    return run.current();
  }
  yield* run.step({
    ...runner,
    status: "done",
    detail: `${placed.success.asset}, verified against Collie's release key`,
  });

  const ended = yield* Effect.gen(function* () {
    const command = yield* route.sh(
      Arr.join(
        [
          `exec ${placedAt(version)}`,
          ...Arr.map(
            [
              "--json",
              "onboard",
              "--to",
              version,
              ...(secrets === "" ? [] : ["--secrets-stdin"]),
              ...Arr.flatMap(skip, (step) => ["--skip", step]),
              ...(gitlabHost === undefined ? [] : ["--gitlab-host", gitlabHost]),
            ],
            (word) => Result.getOrThrow(CommandLine.quote(word)),
          ),
        ],
        " ",
      ),
    );
    const child = yield* spawned(() =>
      Bun.spawn([...command], {
        env: childEnv(),
        cwd: CHILD_CWD,
        stdin: secrets === "" ? "ignore" : new TextEncoder().encode(secrets),
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const said = new Response(child.stderr).text();
    // WARNING: one forward per port: cancelling a second would drop the first.
    const forwarded = new Set<number>();
    yield* Stream.fromReadableStream({ evaluate: () => child.stdout, onError: String }).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((text) =>
        Option.match(lineOf(text), {
          onNone: () => Effect.void,
          onSome: (line) => {
            if ("ok" in line) {
              const left = Arr.some(run.current().steps, ({ status }) => !SETTLED.includes(status));
              return run.end(line.ok, line.ok || left ? null : line.error.message);
            }
            if (line.event === "start") {
              return run.step({ step: line.step, title: line.title, status: "running" });
            }
            if (line.event === "human") {
              return run
                .step({ step: line.step, detail: line.detail, url: line.url })
                .pipe(
                  Effect.andThen(
                    line.port === undefined || forwarded.has(line.port)
                      ? Effect.void
                      : route
                          .forward(line.port)
                          .pipe(Effect.andThen(Effect.sync(() => void forwarded.add(line.port!)))),
                  ),
                  Effect.ignore,
                  Effect.andThen(open(line.url)),
                );
            }
            const { event: _, ...result } = line;
            return run.step(result);
          },
        }),
      ),
      Effect.ignore,
    );
    const code = yield* Effect.promise(() => child.exited);
    return { code, said: Str.trim(yield* Effect.promise(() => said)) };
  }).pipe(Effect.scoped, Effect.result);
  if (run.current().ready === null) {
    yield* run.end(
      false,
      ended._tag === "Failure"
        ? ended.failure
        : ended.success.said || `collie onboard exited ${ended.success.code}`,
    );
  }
  return run.current();
});

const Checks = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    ok: Schema.Boolean,
    detail: Schema.String,
    fix: Schema.String,
    warn: Schema.optionalKey(Schema.Boolean),
  }),
);
const DoctorSaid = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ data: Schema.Struct({ checks: Checks }) }),
    Schema.Struct({ error: Schema.Struct({ details: Schema.Struct({ checks: Checks }) }) }),
  ]),
);

const DEFAULT_STEPS = new Map([
  ["helle", "helle"],
  ["linear mcp", "linear"],
]);

export const doctorOn = (route: Pick<Route, "collie">, gitlabHost?: string) =>
  route
    .collie([
      "--json",
      "doctor",
      ...(gitlabHost === undefined ? [] : ["--gitlab-host", gitlabHost]),
    ])
    .pipe(
      Effect.flatMap(({ out }) => Schema.decodeEffect(DoctorSaid)(Str.trim(out))),
      Effect.map((said) => ("data" in said ? said.data : said.error.details).checks),
      Effect.flatMap((checks) =>
        Effect.map(Clock.currentTimeMillis, (at) => {
          const steps = Arr.flatMap(checks, ({ name, ok, detail, fix, warn }) => {
            const byDefault = DEFAULT_STEPS.get(name);
            if (byDefault !== undefined && (!ok || warn === true || fix !== "")) {
              const returned: Array<OnboardStep> = [
                { step: byDefault, title: name, status: "needs_human", detail, command: fix },
              ];
              return returned;
            }
            if (ok) {
              const returned: Array<OnboardStep> = [];
              return returned;
            }
            const returned: Array<OnboardStep> = [
              {
                step: pipe_(name, Str.replaceAll(" ", "-")),
                title: name,
                status: "failed",
                detail,
                command: fix,
              },
            ];
            return returned;
          });
          return { steps, ready: steps.length === 0, reason: null, at };
        }),
      ),
      Effect.option,
    );

const HOST_LINE = /^\s*host(?:\s*=\s*|\s+)(.+)$/i;

export const sshHosts = (home: string, known: ReadonlyArray<string>) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(`${home}/.ssh/config`)).pipe(
    Effect.orElseSucceed(() => ""),
    Effect.map((config) =>
      Arr.dedupe(
        Arr.filter(
          Arr.flatMap(Str.split(config, "\n"), (line) => {
            const host = HOST_LINE.exec(line)?.[1];
            return host === undefined ? [] : Str.split(Str.trim(host), /\s+/);
          }),
          (host) => !/[*?!]/.test(host) && !known.includes(host),
        ),
      ),
    ),
  );

const REACH = { step: "reach", title: "Reach it over SSH" } as const;
const PLATFORM = { step: "platform", title: "Recognise its platform" } as const;

export interface Reaching {
  readonly collie: ReadonlyArray<string>;
  readonly label: string;
  readonly target: string;
  readonly ssh?: string;
  readonly within?: Duration.Input;
}

const KSSH_LOGIN = "kssh login";

export const testedOn = (
  { collie, label, target, ssh = "ssh", within = "2 minutes" }: Reaching,
  told: (run: OnboardRun) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const run = tracked(told);
    const shown = Duration.format(Duration.fromInputUnsafe(within));
    const silent = `ssh did not answer within ${shown}`;
    let signingIn = false;
    const waiting = (said: string) =>
      signingIn
        ? Effect.void
        : Effect.suspend(() => {
            signingIn = true;
            return run.step({ ...REACH, status: "needs_human", detail: said });
          });
    yield* run.step({ ...REACH, status: "running" });
    // WARNING: an SSO login takes as long as its human does.
    const bound = Effect.sleep(within).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          signingIn
            ? Effect.never
            : Effect.fail<RouteFailure>({ state: "unreachable", reason: silent }),
        ),
      ),
    );
    const connected = yield* Effect.raceFirst(
      machineConnect(
        collie,
        { id: label, label, target, session: "default", enabled: true },
        waiting,
      ),
      bound,
    ).pipe(Effect.result);
    if (Result.isFailure(connected)) {
      const { state, reason } = connected.failure;
      yield* run.step(
        state === "ssh-login"
          ? {
              ...REACH,
              status: "needs_human",
              detail: `Log in to reach ${label}: ${reason}`,
              command: KSSH_LOGIN,
            }
          : { ...REACH, status: "failed", detail: reason },
      );
      yield* run.end(false, null);
      return run.current();
    }
    yield* run.step({ ...REACH, status: "done", detail: "its shared SSH connection is open" });
    const said = yield* ranWith(riderArgv(connected.success, target, "uname -sm", ssh)).pipe(
      Effect.timeoutOrElse({
        duration: within,
        orElse: () => Effect.succeed({ out: "", err: silent, code: null }),
      }),
    );
    const platform = said.code === 0 ? platformOf(said.out) : null;
    yield* run.step(
      platform !== null
        ? { ...PLATFORM, status: "done", detail: platform }
        : {
            ...PLATFORM,
            status: "failed",
            detail:
              said.code === 0
                ? `Collie has no runner for ${Str.trim(said.out) || "this Machine"}`
                : Str.trim(said.err) || `ssh exited ${said.code}`,
          },
    );
    if (platform === null) {
      yield* run.end(false, null);
    }
    return run.current();
  });

export const addedOnceTested = <E, R>(
  reaching: Reaching,
  told: (run: OnboardRun) => Effect.Effect<void>,
  add: (tested: OnboardRun) => Effect.Effect<void, E, R>,
) =>
  testedOn(reaching, told).pipe(
    Effect.filterOrElse(
      (tested) => !Arr.every(tested.steps, ({ status }) => status === "done"),
      (tested) => Effect.as(add(tested), tested),
    ),
  );

// WARNING: via rides the SSH connection onboarding opened; the release placed there must carry hc.
export const addToCore = (collie: ReadonlyArray<string>, label: string, target: string) =>
  collieSaid(collie, ["machine", "add", `--target=${target}`, "--", label]).pipe(Effect.asVoid);

const hasControlOrWhitespace = (value: string) => {
  if (/\s/.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i++) {
    if (Option.exists(Str.charCodeAt(i)(value), (code) => code <= 0x1f || code === 0x7f)) {
      return true;
    }
  }
  return false;
};

const invalidMachineField = (value: string) =>
  value === "" || Str.startsWith("-")(value) || hasControlOrWhitespace(value);

export const addMachineHandler =
  <E, R>(opts: {
    readonly uuid: Effect.Effect<string, E, R>;
    readonly start: (to: string, as: string, job: string) => Effect.Effect<void, E, R>;
  }) =>
  ({ target, label }: { readonly target: string; readonly label: string }) =>
    Effect.gen(function* () {
      if (invalidMachineField(target) || invalidMachineField(label)) {
        return yield* new ActionFailed({
          reason:
            "a Machine's SSH target and label must be non-empty, cannot start with '-', and cannot contain whitespace or control characters",
        });
      }
      const job = yield* opts.uuid;
      yield* opts.start(target, label, job);
      return job;
    });
