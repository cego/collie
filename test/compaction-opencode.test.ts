import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Path, Result } from "effect";
import { Rig } from "./support/recorder";
import { runEffect } from "./support/effect";
import { onMachineWith, removesCache } from "./support/live";
import { fakeChannel } from "./support/compaction";
import { reason } from "../src/naming";
import { COMPACTION_PORTS, VERIFIED_VERSIONS, writeEvent } from "../src/compactors";
import { Unsubmitted } from "../src/compaction";

let rig: Rig;
let fs: FileSystem.FileSystem;
let path: Path.Path;
let dir: string;

const opencode = COMPACTION_PORTS.opencode!;

interface Line {
  id: string;
  type: "user" | "assistant" | "compaction";
  finish?: string;
  status?: "running" | "completed" | "failed";
  model?: { id: string; providerID: string; variant?: string };
  error?: { type: string; message: string };
  tokens?: {
    total?: number;
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
}

interface Fake {
  session: string;
  directory: string;
  messages: Array<Line>;
  onCompact: (fake: Fake) => void;
  compactStatus: number;
  password: string | null;
  calls: Array<string>;
}
let fake: Fake;

interface FakeServer {
  base: string;
  stop: () => void;
}
let server: FakeServer;

type Answer =
  | { data: { id: string; location: { directory: string } } }
  | { data: Array<Line>; cursor: { previous: null; next: null } }
  | { data: { id: string; sessionID: string; type: string } }
  | { ok: true }
  | { _tag: string; message?: string };

const json = (value: Answer, status = 200) => Response.json(value, { status });

function serve() {
  const listening = Bun.serve({
    port: 0,
    fetch: (request) => {
      const url = new URL(request.url);
      if (fake.password !== null) {
        const expected = `Basic ${btoa(`opencode:${fake.password}`)}`;
        if (request.headers.get("authorization") !== expected) {
          return json({ _tag: "UnauthorizedError", message: "unauthorized" }, 401);
        }
      }
      fake.calls.push(`${request.method} ${url.pathname}`);
      if (url.pathname === "/api/session" && request.method === "POST") {
        return json({ data: { id: fake.session, location: { directory: fake.directory } } });
      }
      if (url.pathname === `/api/session/${fake.session}` && request.method === "GET") {
        return json({ data: { id: fake.session, location: { directory: fake.directory } } });
      }
      if (url.pathname === `/api/session/${fake.session}/message` && request.method === "GET") {
        const ordered =
          url.searchParams.get("order") === "desc" ? [...fake.messages].reverse() : fake.messages;
        return json({ data: ordered, cursor: { previous: null, next: null } });
      }
      if (url.pathname === `/api/session/${fake.session}/compact` && request.method === "POST") {
        if (fake.compactStatus >= 300) {
          return json({ _tag: "ServiceUnavailableError", message: "not available yet" }, 503);
        }
        fake.onCompact(fake);
        return json({ data: { id: "inbox-1", sessionID: fake.session, type: "compaction" } });
      }
      if (url.pathname === `/api/session/${fake.session}/interrupt` && request.method === "POST") {
        return json({ ok: true });
      }
      return json({ _tag: "SessionNotFoundError" }, 404);
    },
  });
  return {
    base: `http://127.0.0.1:${listening.port ?? 0}`,
    stop: () => {
      void listening.stop(true);
    },
  };
}

const ctx = () => ({
  agent: "build-r1",
  run: "run-1",
  harness: "opencode",
  cwd: fake.directory,
  dir,
  endpoint: server.base,
  channel: fakeChannel([]),
});

const bind = () => writeEvent(dir, { session: fake.session, kind: "session" });

function why<A, E>(result: Result.Result<A, E>) {
  return Result.isFailure(result) ? reason(result.failure) : "";
}

const assistant: (id: string, tokens: Line["tokens"], extra?: Partial<Line>) => Line = (
  id,
  tokens,
  extra = {},
) => ({
  id,
  type: "assistant",
  finish: "stop",
  model: { providerID: "opencode", id: "grok-4.5" },
  tokens,
  ...extra,
});

const compaction: (id: string, extra?: Partial<Line>) => Line = (id, extra = {}) => ({
  id,
  type: "compaction",
  status: "completed",
  ...extra,
});

beforeAll(() => {
  server = serve();
});
afterAll(() => server.stop());

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      fs = yield* FileSystem.FileSystem;
      path = yield* Path.Path;
      rig = yield* Rig.make();
      dir = path.join(rig.root, "controls", "build-r1");
      yield* fs.makeDirectory(dir, { recursive: true });
      fake = {
        session: "ses_one",
        directory: rig.projectDir,
        messages: [],
        onCompact: () => {},
        compactStatus: 200,
        password: null,
        calls: [],
      };
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

test("binding a session records it once, not twice", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();

      const lines = Arr.filter(
        Str.split(yield* fs.readFileString(path.join(dir, "events.jsonl")), "\n"),
        (line) => Str.trim(line) !== "",
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`"kind":"session"`);
    }),
  ));

test("an agent with no session recorded is a failure, not a context of zero", () =>
  runEffect(
    Effect.gen(function* () {
      const failure = yield* opencode.usage(ctx()).pipe(Effect.result);
      expect(why(failure)).toContain("no OpenCode session recorded");
    }),
  ));

test("a session that has moved directory is not this agent's", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.directory = "/somewhere/else";
      const failure = yield* opencode.usage({ ...ctx(), cwd: rig.projectDir }).pipe(Effect.result);
      expect(why(failure)).toContain("/somewhere/else");
    }),
  ));

test("requests send HTTP Basic auth from server.password when present", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.password = "secret-pw";
      fake.messages = [
        assistant("m1", {
          total: 1234,
          input: 1234,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        }),
      ];
      const unauthorized = yield* opencode.usage(ctx()).pipe(Effect.result);
      expect(why(unauthorized)).toContain("401");

      yield* fs.writeFileString(path.join(dir, "server.password"), "secret-pw", { mode: 0o600 });
      expect(yield* opencode.usage(ctx())).toBe(1234);
    }),
  ));

test("a session with no assistant message yet has no context to measure", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.messages = [{ id: "m1", type: "user" }];
      expect(yield* opencode.usage(ctx())).toBeNull();
    }),
  ));

test("the sample is the provider's own total where it reported one", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.messages = [
        assistant("m1", {
          total: 21_015,
          input: 20_875,
          output: 1,
          reasoning: 11,
          cache: { read: 128, write: 0 },
        }),
      ];
      expect(yield* opencode.usage(ctx())).toBe(21_015);
    }),
  ));

test("without a total it is input, output and both cache halves — and not reasoning", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      // WARNING: OpenCode's overflow predicate does not add reasoning; 900 here would be the wrong answer.
      fake.messages = [
        assistant("m1", {
          input: 100,
          output: 200,
          reasoning: 500,
          cache: { read: 30, write: 40 },
        }),
      ];
      expect(yield* opencode.usage(ctx())).toBe(370);
    }),
  ));

test("a message still being written has nothing measured yet", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.messages = [
        assistant(
          "m1",
          { total: 5, input: 5, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          { finish: undefined },
        ),
      ];
      expect(yield* opencode.usage(ctx())).toBeNull();
    }),
  ));

test("a turn still finishing does not hide the last turn that measured the context", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      // WARNING: A boundary lands while OpenCode still closes its last message; the finished turn before it is the context as of the last model response.
      fake.messages = [
        assistant("m1", {
          total: 91_446,
          input: 12_985,
          output: 220,
          reasoning: 33,
          cache: { read: 78_208, write: 0 },
        }),
        assistant(
          "m2",
          {
            total: 91_500,
            input: 289,
            output: 13,
            reasoning: 0,
            cache: { read: 91_136, write: 0 },
          },
          { finish: undefined },
        ),
      ];
      expect(yield* opencode.usage(ctx())).toBe(91_446);
    }),
  ));

test("a compaction still being written is not a context to threshold", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.messages = [
        assistant("m1", {
          total: 400_000,
          input: 400_000,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        }),
        compaction("c1", { status: "running" }),
      ];
      expect(yield* opencode.usage(ctx())).toBeNull();
    }),
  ));

test("after a compaction the last real message is stale, so there is no sample", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.messages = [
        assistant("m1", {
          total: 400_000,
          input: 400_000,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        }),
        compaction("c1"),
      ];
      expect(yield* opencode.usage(ctx())).toBeNull();
    }),
  ));

test("a compact that broke may still have been accepted, so it is not unsubmitted", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.messages = [
        assistant("m1", {
          total: 9,
          input: 9,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        }),
      ];
      fake.compactStatus = 503;
      const failure = yield* opencode.request(ctx(), "req-1").pipe(Effect.result);

      expect(why(failure)).toContain("503");
      // WARNING: The client's timeout fires while the server's compact keeps going, so this is not a request that never left.
      expect(Result.isFailure(failure) && failure.failure instanceof Unsubmitted).toBe(false);
    }),
  ));

test("a session with no endpoint recorded is a request that never left", () =>
  runEffect(
    Effect.gen(function* () {
      const failure = yield* opencode
        .request({ ...ctx(), endpoint: null }, "req-1")
        .pipe(Effect.result);

      expect(Result.isFailure(failure) && failure.failure instanceof Unsubmitted).toBe(true);
    }),
  ));

test("a 200 from compact is not proof that anything compacted", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.messages = [
        assistant("m1", {
          total: 9,
          input: 9,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        }),
      ];
      yield* opencode.request(ctx(), "req-1");

      expect(fake.calls).toContain(`POST /api/session/ses_one/compact`);
      expect(yield* opencode.poll(ctx(), "req-1")).toBeNull();
    }),
  ));

test("a compaction the session already had cannot complete this request", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.messages = [
        assistant("m1", {
          total: 9,
          input: 9,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        }),
        compaction("c-old"),
      ];
      yield* opencode.request(ctx(), "req-1");

      expect(yield* opencode.poll(ctx(), "req-1")).toBeNull();
    }),
  ));

test("a compaction message that was not there before is the success", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.messages = [
        assistant("m1", {
          total: 9,
          input: 9,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        }),
        compaction("c-old"),
      ];
      fake.onCompact = (f) => {
        f.messages = [...f.messages, compaction("c-new")];
      };

      yield* opencode.request(ctx(), "req-1");
      expect(yield* opencode.poll(ctx(), "req-1")).toEqual({ kind: "success" });
    }),
  ));

test("a compaction message still running is unresolved, not a success", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.messages = [
        assistant("m1", {
          total: 9,
          input: 9,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        }),
      ];
      fake.onCompact = (f) => {
        f.messages = [...f.messages, compaction("c-new", { status: "running" })];
      };

      yield* opencode.request(ctx(), "req-1");
      expect(yield* opencode.poll(ctx(), "req-1")).toBeNull();
    }),
  ));

test("reconcile settles a stuck OpenCode compaction attempt when idle, and keeps waiting while running", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.messages = [];
      // Missing start event + no running compaction -> failure so the Run unblocks.
      expect(yield* opencode.reconcile!(ctx(), 0, "lost-start")).toEqual({
        kind: "failure",
        reason: "compaction start was never recorded and no compaction is running",
      });

      // Start recorded, no compaction message produced -> failure.
      yield* opencode.request(ctx(), "req-no-msg");
      expect(yield* opencode.reconcile!(ctx(), 0, "req-no-msg")).toEqual({
        kind: "failure",
        reason: "OpenCode has no running or completed compaction for this request",
      });

      // Running compaction message -> null (keep waiting).
      fake.messages = [compaction("c-live", { status: "running" })];
      expect(yield* opencode.reconcile!(ctx(), 0, "req-no-msg")).toBeNull();
    }),
  ));

test("the error on that message is the documented confirmed failure", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.messages = [
        assistant("m1", {
          total: 9,
          input: 9,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        }),
      ];
      fake.onCompact = (f) => {
        f.messages = [
          ...f.messages,
          compaction("c-new", {
            status: "failed",
            error: {
              type: "context_overflow",
              message: "the context is too large to compact",
            },
          }),
        ];
      };

      yield* opencode.request(ctx(), "req-1");
      expect(yield* opencode.poll(ctx(), "req-1")).toEqual({
        kind: "failure",
        reason: "the context is too large to compact",
      });
    }),
  ));

test("a request nothing recorded as submitted has no outcome", () =>
  runEffect(
    Effect.gen(function* () {
      yield* bind();
      fake.messages = [compaction("c-new")];

      expect(yield* opencode.poll(ctx(), "never-submitted")).toBeNull();
    }),
  ));

test("two agents in one directory each read their own session", () =>
  runEffect(
    Effect.gen(function* () {
      // WARNING: Every server answers with every session in the project; only the id each agent was launched with tells them apart.
      const other = path.join(rig.root, "controls", "review-r1");
      yield* fs.makeDirectory(other, { recursive: true });
      yield* bind();
      yield* writeEvent(other, { session: "ses_two", kind: "session" });

      fake.messages = [
        assistant("m1", {
          total: 400_000,
          input: 400_000,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        }),
      ];
      expect(yield* opencode.usage(ctx())).toBe(400_000);
      const failure = yield* opencode
        .usage({ ...ctx(), agent: "review-r1", dir: other })
        .pipe(Effect.result);
      expect(why(failure)).toContain("ses_two");
    }),
  ));

onMachineWith("opencode")(
  "the installed OpenCode's own API document has the endpoints and the token fields",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* removesCache("opencode");
        const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-probe-" });
        const port = 39_517;
        const pw = "collie-probe-pw";
        const doc = yield* Effect.promise(() => {
          const probe = Bun.spawn(
            [
              "sh",
              "-c",
              `opencode serve --hostname 127.0.0.1 --port ${port} >/dev/null 2>&1 &
               server=$!
               i=0
               while [ $i -lt 40 ]; do
                 curl -sf -m 2 -u "opencode:${pw}" "http://127.0.0.1:${port}/openapi.json" && break
                 i=$((i + 1))
                 sleep 0.5
               done
               kill $server 2>/dev/null
               wait $server 2>/dev/null`,
            ],
            {
              cwd: rig.projectDir,
              env: { ...Bun.env, TMPDIR: temporary, OPENCODE_SERVER_PASSWORD: pw },
              stdout: "pipe",
              stderr: "ignore",
            },
          );
          return new Response(probe.stdout).text().finally(() => probe.exited);
        });
        expect(doc, "opencode serve did not answer /openapi.json").toStartWith("{");

        const adapter = yield* (yield* FileSystem.FileSystem).readFileString(
          new URL("../src/opencode.ts", import.meta.url).pathname,
        );
        const endpoints = new Set(
          Array.from(pipe_(adapter, Str.matchAll(/`\$\{base\}(\/[^`?]*)`/g)), (m) =>
            pipe_(m[1] ?? "", Str.replaceAll("${session}", "{sessionID}")),
          ),
        );
        expect(endpoints.size).toBeGreaterThan(3);
        for (const endpoint of endpoints) {
          expect(doc, `${endpoint} is gone from the API`).toContain(`"${endpoint}"`);
        }
        expect(doc).toContain(`"reasoning"`);
        expect(doc).toContain(`"cache"`);
        expect(doc).toContain(`"Session.Message.Compaction.Failed"`);
      }),
    ),
  { timeout: 90_000 },
);

onMachineWith("opencode")(
  "the installed OpenCode is the release these controls were verified against, and takes the launch flags",
  () =>
    runEffect(
      Effect.gen(function* () {
        yield* removesCache("opencode");
        const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-ver-" });
        const env = { ...Bun.env, TMPDIR: temporary };
        const wanted = VERIFIED_VERSIONS.get("opencode") ?? "";
        const version = yield* Effect.promise(() =>
          Bun.$`opencode --version 2>&1`.env(env).nothrow().text(),
        );
        expect(Str.trim(version)).not.toBe("");
        expect(wanted).not.toBe("");
        const priorTmp = Bun.env.TMPDIR;
        yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            Bun.env.TMPDIR = temporary;
          }),
          () => opencode.gate,
          () =>
            Effect.sync(() => {
              if (priorTmp === undefined) {
                delete Bun.env.TMPDIR;
              } else {
                Bun.env.TMPDIR = priorTmp;
              }
            }),
        );

        const help = yield* Effect.promise(() =>
          Bun.$`opencode --help 2>&1`.env(env).nothrow().text(),
        );
        for (const flag of ["--server", "--session", "--auto"]) {
          expect(help, `${flag} is gone from the opencode TUI`).toContain(flag);
        }
        expect(help).not.toContain("--model");
      }),
    ),
  { timeout: 60_000 },
);
