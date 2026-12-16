// WARNING: Every reply is checked against the pinned hc.openrpc.json first, so a reply the real core could not send fails the call that caused it.
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import * as Socket from "effect/socket/Socket";
import type { Path } from "effect";
import { NetSocket } from "@effect/platform-node-shared/NodeSocket";
import { Clock, Deferred, Effect, FileSystem, Option, Schema, Scope } from "effect";
import { isString } from "../../src/schema";
import { Kind } from "../../src/hc";
import { answerPrompt } from "./fake-agent";
import { jsonText, replyViolation } from "./hc-schema";

const Request = Schema.Struct({
  id: Schema.Finite,
  method: Schema.String,
  params: Schema.optionalKey(Schema.JsonObject),
});
const hangUp = (pid: number) => {
  try {
    process.kill(pid, "SIGHUP");
  } catch {}
};

const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(Request));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

export const SETUP = "collie_test_setup";

export interface FakeHc {
  readonly socketPath: string;
  readonly logPath: string;
  readonly hold: (method: string) => () => void;
  readonly answer: (method: string, reply: Schema.Json) => void;
  readonly refuse: (method: string, kind: string, message: string) => void;
  readonly refuseOnce: (method: string, kind: string, message: string) => void;
  readonly restore: (method: string) => void;
  readonly report: (name: string, state: string) => Effect.Effect<void>;
  readonly turnEnds: (name: string) => Effect.Effect<void>;
  readonly stallNextSend: () => void;
  readonly reportedOnly: (names: ReadonlyArray<string>) => void;
  readonly startBlocked: (named?: string) => void;
  // WARNING: the program is hung up when the terminal is killed.
  readonly runsAs: (pid: number) => void;
  readonly print: (name: string, text: string) => Effect.Effect<void>;
  readonly exit: (name: string, code: number) => Effect.Effect<void>;
  readonly lose: Effect.Effect<void>;
  readonly dropEvents: Effect.Effect<void>;
  readonly subscriptions: () => number;
  // WARNING: Core reports a program missing from its own PATH as spawn_failed, and the terminal it made for it as removed.
  readonly startable: (program: string, can: boolean) => void;
  // WARNING: Core's own PATH is bare, so it finds a program only on the PATH the launch passes in its env.
  readonly barePath: () => void;
  readonly cd: (name: string, dir: string) => void;
  readonly held: () => ReadonlyArray<Held>;
  readonly adopt: (held: ReadonlyArray<Held>) => void;
  readonly roster: (
    machines: ReadonlyArray<{ readonly name: string; readonly target: string }>,
  ) => void;
}

interface Added {
  readonly name: string;
  readonly target: string;
  readonly via: boolean;
  state: string;
  why: string | null;
}

// WARNING: How far core streams ahead of a viewer's CREDIT, as hc 0.1.14 does.
export const CORE_WINDOW = 256 * 1024;

export interface Held {
  readonly address: string;
  readonly name: string | null;
  readonly labels: Schema.Json;
  readonly argv: Schema.Json;
  readonly cwd: string;
  readonly status: string | null;
  readonly turn: number;
}
const CHUNK = 16 * 1024;

const frameOf = (channel: number, kind: number, payload: Uint8Array) => {
  const out = new Uint8Array(9 + payload.length);
  const head = new DataView(out.buffer);
  head.setUint32(0, channel, true);
  head.setUint8(4, kind);
  head.setUint32(5, payload.length, true);
  out.set(payload, 9);
  return out;
};
const utf8 = (text: string) => new TextEncoder().encode(text);

interface Viewer {
  readonly channel: number;
  readonly terminal: Terminal;
  readonly write: (bytes: Uint8Array) => Effect.Effect<void>;
  readonly backlog: Array<Uint8Array>;
  uncredited: number;
}

interface Link {
  framed: boolean;
  next: number;
  readonly viewers: Map<number, Viewer>;
  readonly write: (bytes: Uint8Array) => Effect.Effect<void>;
}

const json = (value: Schema.Json) => value;

interface Terminal {
  readonly address: string;
  readonly name: string | null;
  readonly labels: Schema.Json;
  readonly argv: Schema.Json;
  readonly cwd: string;
  foregroundCwd: string;
  // WARNING: null unless a test names a real process; a made-up pid may be another's.
  readonly pid: number | null;
  state: "live" | "finished";
  status: string | null;
  statusMs: number | null;
  turn: number;
  prompts: number;
  screen: string;
}

const view: (terminal: Terminal) => Schema.JsonObject = (terminal) => ({
  address: terminal.address,
  name: terminal.name,
  labels: terminal.labels,
  argv: terminal.argv,
  cwd: terminal.cwd,
  state: terminal.state,
  created_ms: 0,
  screen: "exact",
  cols: 80,
  rows: 24,
  identity: "",
  pid: terminal.state === "live" ? terminal.pid : null,
  foreground:
    terminal.state === "live"
      ? { pid: terminal.pid ?? 0, name: "sh", argv: [], cwd: terminal.foregroundCwd }
      : null,
  status: terminal.status === null ? null : { state: terminal.status },
  status_ms: terminal.statusMs,
  turn: terminal.turn,
});

const Prompted = Schema.Struct({ text: Schema.String });

const TURN = "200 millis";
const text = (value: Schema.Json | undefined) => (isString(value) ? value : undefined);
const pathIn = (env: Schema.Json | undefined) =>
  Option.getOrUndefined(
    Option.map(
      Schema.decodeUnknownOption(Schema.Struct({ PATH: Schema.String }))(env),
      (passed) => passed.PATH,
    ),
  );

export const serveFakeHc = Effect.fn("FakeHc.serve")(function* (
  socketPath: string,
  logPath: string,
  scope: Scope.Scope,
  queuePath = "",
  dialEnv: Readonly<Record<string, string>> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const terminals = new Map<string, Terminal>();
  const answers = new Map<string, Schema.Json>();
  const refusals = new Map<string, { code: number; message: string; kind: string }>();
  const refusedOnce = new Set<string>();
  const holds = new Map<string, Promise<void>>();
  const subscribers = new Map<(line: string) => Effect.Effect<void>, Deferred.Deferred<void>>();
  let made = 0;
  let seq = 0;
  let stall = false;
  const onlyReported = new Set<string>();
  let blocked: string | null = null;
  let runsAs: number | null = null;
  const unstartable = new Set<string>();
  let bare = false;
  const typed = new Map<string, string>();
  const viewing = new Set<Viewer>();
  const opencodes = new Map<string, Bun.Server<undefined>>();
  const machines = new Map<string, Added>();
  yield* Scope.addFinalizer(
    scope,
    Effect.sync(() => {
      for (const served of opencodes.values()) {
        void served.stop(true);
      }
    }),
  );
  const ended = (terminal: Terminal) => {
    terminal.state = "finished";
    void opencodes.get(terminal.address)?.stop(true);
    opencodes.delete(terminal.address);
  };

  const find = (params: Schema.JsonObject) => {
    const named = text(params.terminal) ?? "";
    const [on, there] = Str.split(named, "/");
    const asked = there !== undefined && machines.has(on ?? "") ? there : named;
    return Option.getOrUndefined(
      Arr.findFirst(
        [...terminals.values()],
        (t) => t.state === "live" && (t.address === asked || t.name === asked),
      ),
    );
  };
  const live = () =>
    Arr.map(
      Arr.filter([...terminals.values()], (t) => t.state === "live"),
      view,
    );
  const notFound = (params: Schema.JsonObject) => ({
    failure: {
      code: -32_000,
      message: `no terminal ${text(params.terminal) ?? ""}`,
      kind: "not_found",
    },
  });

  const emit = (at: string, type: string, data: Schema.Json) =>
    Effect.gen(function* () {
      seq += 1;
      const line = yield* encodeJson({
        jsonrpc: "2.0",
        method: "event",
        params: { seq, type, terminal: at, data },
      }).pipe(Effect.orDie);
      for (const write of subscribers.keys()) {
        yield* write(`${line}\n`);
      }
    });
  const logged = (cmd: string, params: Schema.Json) =>
    encodeJson({ transport: "core", cmd, params }).pipe(
      Effect.flatMap((entry) => fs.writeFileString(logPath, `${entry}\n`, { flag: "a" })),
      Effect.orDie,
    );
  const pump = (viewer: Viewer) =>
    Effect.gen(function* () {
      for (;;) {
        const next = viewer.backlog[0];
        const room = CORE_WINDOW - viewer.uncredited;
        if (next === undefined || room <= 0) {
          return;
        }
        const sent = next.subarray(0, room);
        if (sent.length === next.length) {
          viewer.backlog.shift();
        } else {
          viewer.backlog[0] = next.subarray(room);
        }
        viewer.uncredited += sent.length;
        yield* viewer.write(frameOf(viewer.channel, Kind.DATA, sent));
      }
    });
  const chunks = (text: string) => {
    const bytes = utf8(text);
    return Arr.map(Arr.range(0, Math.ceil(bytes.length / CHUNK) - 1), (at) =>
      bytes.subarray(at * CHUNK, (at + 1) * CHUNK),
    );
  };
  const viewersOf = (terminal: Terminal) =>
    Arr.filter([...viewing], (viewer) => viewer.terminal === terminal);

  const setStatus = (terminal: Terminal, state: string) =>
    Effect.gen(function* () {
      if (terminal.status === "working" && state !== "working") {
        terminal.turn += 1;
        yield* emit(terminal.address, "turn", { turn: terminal.turn, state });
      }
      if (terminal.status !== state) {
        terminal.statusMs = yield* Clock.currentTimeMillis;
      }
      terminal.status = state;
      const entry = yield* encodeJson({
        transport: "core",
        cmd: "reported",
        params: { terminal: terminal.name, state },
      }).pipe(Effect.orDie);
      yield* fs.writeFileString(logPath, `${entry}\n`, { flag: "a" }).pipe(Effect.orDie);
      yield* emit(terminal.address, "status", { status: { state }, records: {}, reported: true });
    });
  const take = (terminal: Terminal, prompt: string) =>
    Effect.gen(function* () {
      terminal.prompts += 1;
      const turn = terminal.turn;
      yield* setStatus(terminal, "working");
      yield* Effect.forkIn(
        Effect.sleep(TURN).pipe(
          Effect.andThen(answerPrompt(prompt, logPath, queuePath)),
          Effect.provideContext(services),
          Effect.orDie,
          Effect.flatMap(({ status, owed }) =>
            Effect.gen(function* () {
              yield* setStatus(terminal, status);
              if (owed === undefined) {
                return;
              }
              const prompt = terminal.prompts;
              while (!(yield* fs.exists(owed).pipe(Effect.orElseSucceed(() => false)))) {
                yield* Effect.sleep(TURN);
              }
              if (terminal.prompts === prompt) {
                yield* setStatus(terminal, "idle");
              }
            }),
          ),
        ),
        scope,
      );
      return turn;
    });

  const opencodeServer = (terminal: Terminal, argv: ReadonlyArray<string>) => {
    const session = argv[argv.indexOf("--session") + 1];
    const serverArg = argv[argv.indexOf("--server") + 1];
    const port =
      serverArg !== undefined
        ? Number(new URL(serverArg).port)
        : Number(argv[argv.indexOf("--port") + 1]);
    try {
      const served = Bun.serve<undefined>({
        hostname: "127.0.0.1",
        port,
        fetch: (request) =>
          Effect.runPromiseWith(services)(
            Effect.gen(function* () {
              const path = new URL(request.url).pathname;
              if (request.method === "GET" && path === `/api/session/${session}`) {
                return Response.json({
                  data: { id: session, location: { directory: terminal.cwd } },
                });
              }
              if (request.method !== "POST" || path !== `/api/session/${session}/prompt`) {
                return new Response("not found", { status: 404 });
              }
              const body = yield* Effect.promise(() => request.json()).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(Prompted)),
                Effect.orDie,
              );
              yield* logged("prompt_async", { terminal: terminal.name, text: body.text });
              yield* take(terminal, body.text);
              return Response.json({
                data: { id: "inbox-1", sessionID: session, type: "user" },
              });
            }),
          ),
      });
      opencodes.set(terminal.address, served);
    } catch {
      // WARNING: a real or fake `opencode serve` may already be listening on this port.
    }
  };

  const profile = (machine: Added) => ({
    name: machine.name,
    target: machine.target,
    via: machine.via,
    id: `id-${machine.name}`,
    host: machine.name,
    version: "0.1.14",
  });
  const machineView: (machine: Added) => Schema.JsonObject = (machine) => ({
    name: machine.name,
    target: machine.target,
    via: machine.via,
    id: `id-${machine.name}`,
    host: machine.name,
    version: "0.1.14",
    state: machine.state,
    why: machine.why,
  });
  const dial = (machine: Added) =>
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const child = Bun.spawn(["/bin/sh", "-c", `${machine.target} true`], {
        env: { ...process.env, ...dialEnv },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      });
      const [code, said] = yield* Effect.promise(() =>
        Promise.all([child.exited, new Response(child.stderr).text()]),
      );
      machine.state = code === 0 ? "connected" : "unreachable";
      machine.why = code === 0 ? null : Str.trim(said);
      const ms = (yield* Clock.currentTimeMillis) - started;
      yield* logged("dialled", { machine: machine.name, code, ms });
    });
  const unknownMachine = (params: Schema.JsonObject) => ({
    failure: {
      code: -32_000,
      message: `no machine ${text(params.machine) ?? ""}`,
      kind: "machine_unknown",
    },
  });

  const answer = (method: string, params: Schema.JsonObject, link: Link) =>
    Effect.gen(function* () {
      const refused = refusals.get(method);
      if (refused !== undefined) {
        if (refusedOnce.delete(method)) {
          refusals.delete(method);
        }
        return { failure: refused };
      }
      const canned = answers.get(method);
      if (canned !== undefined) {
        return { result: canned };
      }
      switch (method) {
        case "hello":
          return {
            result: {
              generation: 1,
              version: "0.1.14",
              core: { id: "fake", name: "fake" },
              framed: params.framed === true,
              methods: [],
              features: [],
            },
          };
        case "terminal.run": {
          const cwd = text(params.cwd);
          if (
            cwd !== undefined &&
            !(yield* fs.exists(cwd).pipe(Effect.orElseSucceed(() => false)))
          ) {
            return {
              failure: { code: -32_000, message: "spawn_failed", kind: "spawn_failed" },
            };
          }
          const program = Arr.filter(Arr.isArray(params.argv) ? params.argv : [], isString)[0];
          const notFound =
            bare &&
            program !== undefined &&
            Bun.which(program, { PATH: pathIn(params.env) ?? "/usr/bin:/bin" }) === null;
          if (program !== undefined && (unstartable.has(program) || notFound)) {
            made += 1;
            yield* emit(`t${made}`, "removed", {});
            return {
              failure: { code: -32_000, message: "spawn_failed", kind: "spawn_failed" },
            };
          }
          made += 1;
          const terminal: Terminal = {
            address: `t${made}`,
            name: text(params.name) ?? null,
            labels: params.labels ?? {},
            argv: params.argv ?? [],
            cwd: text(params.cwd) ?? "/",
            foregroundCwd: text(params.cwd) ?? "/",
            pid: runsAs,
            state: "live",
            status: null,
            statusMs: null,
            turn: 0,
            prompts: 0,
            screen: "",
          };
          terminals.set(terminal.address, terminal);
          yield* emit(terminal.address, "created", view(terminal));
          const argv = Arr.filter(Arr.isArray(params.argv) ? params.argv : [], isString);
          const settings = argv[argv.indexOf("--settings") + 1];
          if (argv.includes("--settings") && settings !== undefined) {
            const event = yield* encodeJson({
              at: yield* Clock.currentTimeMillis,
              session: "fake",
              kind: "session",
            }).pipe(Effect.orDie);
            yield* fs
              .writeFileString(
                `${pipe(settings, Str.split("/"), Arr.dropRight(1), Arr.join("/"))}/events.jsonl`,
                `${event}\n`,
                {
                  flag: "a",
                },
              )
              .pipe(Effect.ignore);
          }
          if (argv[0] === "opencode" && (argv.includes("--server") || argv.includes("--port"))) {
            opencodeServer(terminal, argv);
          }
          const startsBlocked = blocked !== null && Str.startsWith(blocked)(terminal.name ?? "");
          const prompt = argv[argv.indexOf("--prompt") + 1];
          if (argv.includes("--prompt") && prompt !== undefined) {
            yield* take(terminal, prompt);
          } else {
            yield* setStatus(terminal, startsBlocked ? "blocked" : "idle");
          }
          if (startsBlocked) {
            blocked = null;
          }
          runsAs = null;
          return { result: view(terminal) };
        }
        case "terminal.list":
          return {
            result: {
              terminals: live(),
              hidden_finished: 0,
              machines: [],
            },
          };
        case "terminal.get": {
          const found = find(params);
          return found ? { result: view(found) } : notFound(params);
        }
        case "terminal.send": {
          const found = find(params);
          if (!found) {
            return notFound(params);
          }
          const status = found.status;
          if (status === "blocked") {
            return {
              failure: { code: -32_000, message: "blocked", kind: "blocked" },
            };
          }
          if (found.name !== null && onlyReported.has(found.name)) {
            return { result: { turn: found.turn, started: true, status } };
          }
          if (stall) {
            stall = false;
            typed.set(found.address, text(params.text) ?? "");
            return { result: { turn: found.turn, started: false, status } };
          }
          const turn = yield* take(found, text(params.text) ?? "");
          return { result: { turn, started: true, status } };
        }
        case "terminal.keys": {
          const found = find(params);
          if (!found) {
            return notFound(params);
          }
          const pending = typed.get(found.address);
          const keys = Arr.isArray(params.keys) ? params.keys : [];
          if (pending !== undefined && keys.includes("enter")) {
            typed.delete(found.address);
            return { result: { turn: yield* take(found, pending), status: "idle" } };
          }
          return { result: { turn: found.turn, status: null } };
        }
        case "terminal.kill": {
          const found = find(params);
          if (!found) {
            return notFound(params);
          }
          found.state = "finished";
          if (found.pid !== null) {
            hangUp(found.pid);
          }
          yield* emit(found.address, "finished", { reason: "killed" });
          return { result: view(found) };
        }
        case "terminal.attach": {
          if (!link.framed) {
            return { failure: { code: -32_000, message: "needs_framed", kind: "needs_framed" } };
          }
          const found = find(params);
          if (!found) {
            return notFound(params);
          }
          const viewer: Viewer = {
            channel: link.next++,
            terminal: found,
            write: link.write,
            backlog: [utf8(`\u001b[!p\u001b[H\u001b[2J${found.screen}`)],
            uncredited: 0,
          };
          link.viewers.set(viewer.channel, viewer);
          viewing.add(viewer);
          return {
            result: {
              channel: viewer.channel,
              terminal: view(found),
              resize_notifications: false,
              automatic_input: false,
            },
          };
        }
        case "terminal.read": {
          const found = find(params);
          return found ? { result: { text: "", complete: true, how: "screen" } } : notFound(params);
        }
        case "events.subscribe":
          return {
            result: {
              seq,
              terminals: live(),
            },
          };
        case "machine.list":
          return { result: { machines: Arr.map([...machines.values()], machineView) } };
        case "machine.add": {
          const name = text(params.name) ?? text(params.target) ?? "";
          if (machines.has(name)) {
            return { failure: { code: -32_000, message: "already_added", kind: "already_added" } };
          }
          const via = text(params.via);
          const added: Added = {
            name,
            target: via ?? text(params.target) ?? "",
            via: via !== undefined,
            state: "connecting",
            why: null,
          };
          if (added.via) {
            yield* dial(added);
            if (added.state !== "connected") {
              return {
                failure: { code: -32_000, message: added.why ?? "", kind: "unreachable" },
              };
            }
          }
          machines.set(name, added);
          return { result: profile(added) };
        }
        case "machine.connect": {
          const found = machines.get(text(params.machine) ?? "");
          if (found === undefined) {
            return unknownMachine(params);
          }
          if (found.via) {
            yield* dial(found);
          }
          return { result: machineView(found) };
        }
        case "machine.rm": {
          const name = text(params.machine) ?? "";
          if (!machines.delete(name)) {
            return unknownMachine(params);
          }
          return { result: { removed: name } };
        }
        default:
          return { failure: { code: -32_601, message: `no method ${method}`, kind: "not_found" } };
      }
    });

  const reply = (id: number, method: string, params: Schema.JsonObject, link: Link) =>
    Effect.gen(function* () {
      const answered = yield* answer(method, params, link);
      if ("failure" in answered) {
        const { code, message, kind } = answered.failure;
        return json({ jsonrpc: "2.0", id, error: { code, message, data: { kind } } });
      }
      const violation = replyViolation(method, answered.result);
      if (violation === undefined) {
        return json({ jsonrpc: "2.0", id, result: answered.result });
      }
      return json({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32_603,
          message: `the fake core's reply is one hc.openrpc.json forbids: ${method} ${jsonText(answered.result)}: ${violation}`,
          data: { kind: "fake_core_contract" },
        },
      });
    });

  const streamed = (link: Link, channel: number, kind: number, payload: Uint8Array) =>
    Effect.gen(function* () {
      const viewer = link.viewers.get(channel);
      if (viewer === undefined) {
        return;
      }
      const terminal = viewer.terminal.name;
      const bytes = new DataView(payload.buffer, payload.byteOffset, payload.length);
      switch (kind) {
        case Kind.DATA:
          return yield* logged("attach.data", {
            terminal,
            text: new TextDecoder().decode(payload),
          });
        case Kind.RESIZE:
          return yield* logged("attach.resize", {
            terminal,
            cols: bytes.getUint16(0, true),
            rows: bytes.getUint16(2, true),
          });
        case Kind.CREDIT: {
          const credited = bytes.getUint32(0, true);
          viewer.uncredited -= credited;
          yield* logged("attach.credit", { terminal, bytes: credited });
          return yield* pump(viewer);
        }
        case Kind.CLOSE:
          link.viewers.delete(channel);
          viewing.delete(viewer);
          return yield* logged("attach.close", { terminal });
      }
    });

  const connection = (socket: Socket.Socket) =>
    Effect.gen(function* () {
      const pull = yield* Socket.readerBytes(socket);
      const writer = yield* socket.writer;
      const link: Link = {
        framed: false,
        next: 1,
        viewers: new Map(),
        write: (bytes) => writer.write(bytes).pipe(Effect.ignore),
      };
      const write = (line: string) => writer.write(line).pipe(Effect.ignore);
      const dropped = yield* Deferred.make<void>();
      const net = yield* Effect.serviceOption(NetSocket);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          subscribers.delete(write);
          for (const viewer of link.viewers.values()) {
            viewing.delete(viewer);
          }
        }),
      );
      const request = (line: string) =>
        Effect.gen(function* () {
          const asked = decodeRequest(line);
          if (Option.isNone(asked)) {
            return;
          }
          const { id, method, params: { [SETUP]: setup, ...params } = {} } = asked.value;
          const entry = yield* encodeJson({ transport: "core", cmd: method, method, params });
          if (setup !== true) {
            yield* fs.writeFileString(logPath, `${entry}\n`, { flag: "a" });
          }
          const held = holds.get(method);
          if (held !== undefined) {
            yield* Effect.promise(() => held);
          }
          const answered = yield* encodeJson(yield* reply(id, method, params, link));
          yield* link.framed
            ? link.write(frameOf(0, Kind.DATA, utf8(answered)))
            : writer.write(`${answered}\n`);
          if (method === "hello" && params.framed === true) {
            link.framed = true;
          }
          if (method === "events.subscribe") {
            subscribers.set(write, dropped);
          }
          for (const viewer of link.viewers.values()) {
            yield* pump(viewer);
          }
        });
      let buffered = new Uint8Array(0);
      const reading = Effect.gen(function* () {
        for (;;) {
          for (const chunk of yield* pull) {
            const joined = new Uint8Array(buffered.length + chunk.length);
            joined.set(buffered);
            joined.set(chunk, buffered.length);
            buffered = joined;
          }
          for (;;) {
            if (!link.framed) {
              const end = buffered.indexOf(10);
              if (end < 0) {
                break;
              }
              const line = new TextDecoder().decode(buffered.subarray(0, end));
              buffered = buffered.subarray(end + 1);
              yield* request(line);
              continue;
            }
            if (buffered.length < 9) {
              break;
            }
            const head = new DataView(buffered.buffer, buffered.byteOffset);
            const length = head.getUint32(5, true);
            if (buffered.length < 9 + length) {
              break;
            }
            const channel = head.getUint32(0, true);
            const kind = head.getUint8(4);
            const payload = buffered.slice(9, 9 + length);
            buffered = buffered.subarray(9 + length);
            yield* channel === 0
              ? request(new TextDecoder().decode(payload))
              : streamed(link, channel, kind, payload);
          }
        }
      });
      yield* Effect.raceFirst(
        reading,
        Deferred.await(dropped).pipe(
          Effect.andThen(Effect.sync(() => Option.map(net, (conn) => conn.destroy()))),
        ),
      );
    }).pipe(Effect.scoped, Effect.ignore);

  const server = yield* BunSocketServer.make({ path: socketPath }).pipe(Scope.provide(scope));
  yield* Effect.forkIn(server.run(connection), scope);
  const returned: FakeHc = {
    socketPath,
    logPath,
    cd: (name, dir) => {
      const found = find({ terminal: name });
      if (found !== undefined) {
        found.foregroundCwd = dir;
      }
    },
    held: () =>
      Arr.map(
        Arr.filter([...terminals.values()], (t) => t.state === "live"),
        ({ address, name, labels, argv, cwd, status, turn }) => ({
          address,
          name,
          labels,
          argv,
          cwd,
          status,
          turn,
        }),
      ),
    adopt: (held) => {
      for (const one of held) {
        terminals.set(one.address, {
          ...one,
          foregroundCwd: one.cwd,
          pid: null,
          state: "live",
          screen: "",
          statusMs: null,
          prompts: 0,
        });
        made = Math.max(made, Number(Str.slice(1)(one.address)) || 0);
      }
    },
    roster: (listed) => {
      machines.clear();
      for (const one of listed) {
        machines.set(one.name, { ...one, via: false, state: "connected", why: null });
      }
    },
    answer: (method, value) => {
      answers.set(method, value);
    },
    refuse: (method, kind, message) => {
      refusals.set(method, { code: -32_000, kind, message });
    },
    refuseOnce: (method, kind, message) => {
      refusals.set(method, { code: -32_000, kind, message });
      refusedOnce.add(method);
    },
    restore: (method) => {
      refusals.delete(method);
      answers.delete(method);
    },
    hold: (method) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      holds.set(method, promise);
      return () => {
        holds.delete(method);
        resolve();
      };
    },
    report: (name, state) =>
      Effect.suspend(() => {
        const found = find({ terminal: name });
        return found === undefined ? Effect.void : setStatus(found, state);
      }),
    turnEnds: (name) =>
      Effect.suspend(() => {
        const found = find({ terminal: name });
        if (found === undefined) {
          return Effect.void;
        }
        found.turn += 1;
        return emit(found.address, "turn", { turn: found.turn, state: found.status });
      }),
    stallNextSend: () => {
      stall = true;
    },
    reportedOnly: (names) => {
      for (const name of names) {
        onlyReported.add(name);
      }
    },
    startBlocked: (named = "") => {
      blocked = named;
    },
    runsAs: (pid) => {
      runsAs = pid;
    },
    print: (name, text) =>
      Effect.suspend(() => {
        const found = find({ terminal: name });
        if (found === undefined) {
          return Effect.void;
        }
        found.screen = pipe(found.screen + text, Str.slice(-200));
        return Effect.forEach(viewersOf(found), (viewer) => {
          viewer.backlog.push(...chunks(text));
          return pump(viewer);
        });
      }),
    exit: (name, code) =>
      Effect.suspend(() => {
        const found = find({ terminal: name });
        if (found === undefined) {
          return Effect.void;
        }
        ended(found);
        return Effect.gen(function* () {
          yield* emit(found.address, "finished", { reason: "exited", exit_code: code });
          const closed = yield* encodeJson({
            exit_code: code,
            finished_ms: 0,
            reason: "exited",
            signal: null,
          }).pipe(Effect.orDie);
          for (const viewer of viewersOf(found)) {
            viewing.delete(viewer);
            yield* viewer.write(frameOf(viewer.channel, Kind.CLOSE, utf8(closed)));
          }
        });
      }),
    subscriptions: () => subscribers.size,
    dropEvents: Effect.suspend(() =>
      Effect.forEach([...subscribers.values()], (dropped) => Deferred.succeed(dropped, undefined), {
        discard: true,
      }),
    ),
    lose: Effect.suspend(() =>
      Effect.forEach(
        Arr.filter([...terminals.values()], (t) => t.state === "live"),
        (lost) => {
          ended(lost);
          return emit(lost.address, "finished", { reason: "holder_lost" });
        },
        { discard: true },
      ),
    ),
    startable: (program, can) => {
      if (can) {
        unstartable.delete(program);
      } else {
        unstartable.add(program);
      }
    },
    barePath: () => {
      bare = true;
    },
  };
  return returned;
});
