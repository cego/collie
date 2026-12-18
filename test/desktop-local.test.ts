import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { expect, test } from "bun:test";
import { homedir } from "node:os";
import {
  Config,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Queue,
  Schedule,
  Schema,
  Stream,
  flow,
  Result,
} from "effect";
import { BRIDGE_READY, PROTOCOL, recordIn } from "../src/board-model";
import type { BoardMessage, BoardSnapshot, Toasted } from "../src/board-model";
import { readAudit } from "../src/audit";
import { hostRecords } from "./support/records";
import { runDir } from "../src/engine";
import {
  act,
  bridgeCommand,
  flockStream,
  machineBoard,
  buildVerdict,
  openBridge,
  syncNow,
} from "../desktop/src/bun/machine";
import type { Route, RouteChange } from "../desktop/src/bun/machine";
import { ksshLogin } from "../desktop/src/bun/kssh";
import type { FlockItem } from "../desktop/src/shared/flock";
import { TestClock } from "effect/testing";
import { fastForward, runEffect, suiteEnv } from "./support/effect";
import { root, stopHost } from "./support/host";
import { proves } from "./support/world";
import { stringifyJson } from "../src/json";

const asCommand = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Array(Schema.String))),
  Result.getOrThrow,
);

test("Desktop sees Local's board through a bridge it started, a Run appears on it live, and what Desktop does there is recorded as Desktop's", () =>
  proves(
    "collie-desktop-local-",
    (world) =>
      Effect.gen(function* () {
        const binary = yield* Config.option(Config.String("COLLIE_TEST_BINARY"));
        const collie = Option.isSome(binary)
          ? [binary.value]
          : [process.execPath, `${root}src/main.ts`];
        const door = yield* openBridge(bridgeCommand(collie, "mk-pc"), {
          PATH: "/usr/bin:/bin",
          HOME: world.home,
          COLLIE_ROOT: world.install,
          COLLIE_STATE_DIR: world.state,
          COLLIE_USER_DIR: world.config,
          COLLIE_HOST: asCommand(collie),
          ...(yield* suiteEnv),
          HC_SOCKET: Bun.env.HC_SOCKET ?? "",
        });
        const reached = { machine: { profile: "local", name: "mk-pc" }, desktop: door };
        const board = yield* machineBoard(
          { profile: "local", name: "mk-pc" },
          { board: door.board() },
        ).pipe(Stream.toPull);

        const first = yield* board;
        const snapshot = first[0].message;
        expect(snapshot._tag).toBe("Snapshot");
        const installation = snapshot._tag === "Snapshot" ? snapshot.installation : "";
        expect(installation).not.toBe("");
        expect(first[0].machine).toEqual({ installation, profile: "local", name: "mk-pc" });

        const { runId } = yield* door.start({
          project: world.project,
          id: "proof",
          request: "start-1",
          input: { note: "from Desktop" },
        });
        let seen = false;
        while (!seen) {
          const next = yield* board;
          seen = Arr.some(
            next,
            (item) => item.message._tag === "Upsert" && item.message.task.runs.includes(runId),
          );
        }

        expect(
          yield* act(reached, "hold-1", {
            _tag: "Control",
            runId,
            control: "hold",
            set: true,
          }),
        ).not.toBe("");
        yield* act(reached, "hold-1", {
          _tag: "Control",
          runId,
          control: "hold",
          set: true,
        });
        const refused = yield* act(reached, "resume-x", {
          _tag: "Resume",
          runId: "r-nobody",
        }).pipe(Effect.flip);
        expect(refused.reason).toBe("no Run r-nobody");

        const ended = yield* door.start({
          project: world.project,
          id: "plain",
          request: "start-finished",
          input: { note: "done" },
        });
        yield* door.runDetail({ runId: ended.runId, tail: false, pages: 0, refreshMr: false }).pipe(
          Stream.map(recordIn),
          Stream.filter((one) => one?.status === "succeeded"),
          Stream.runHead,
          Effect.orDie,
        );
        const noWork = yield* act(reached, "resume-finished", {
          _tag: "Resume",
          runId: ended.runId,
        }).pipe(Effect.flip);
        expect(noWork.reason).toContain("finished");
        expect(noWork.reason).not.toContain("Resumed");

        const trail = yield* hostRecords(
          world.state,
          readAudit(runDir(world.state, runId)).pipe(
            Effect.provideService(FileSystem.FileSystem, yield* FileSystem.FileSystem),
          ),
        );
        expect(Arr.map(trail, (line) => line.actor)).toEqual([
          { origin: "desktop", requestId: "start-1", from: { client: "mk-pc" } },
          { origin: "desktop", requestId: "hold-1", from: { client: "mk-pc" } },
        ]);
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["proof.workflow.ts", "helper.ts", "notes.md", "plain.workflow.ts"],
  ));

test("Desktop's main process never reaches Collie's own host client", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reached: Array<string> = [];
      const built = yield* Effect.promise(() =>
        Bun.build({
          entrypoints: [`${root}desktop/src/bun/index.ts`],
          target: "bun",
          external: ["@anthropic-ai/claude-agent-sdk", "@modelcontextprotocol/sdk/*"],
          plugins: [
            {
              name: "host-client",
              setup(build) {
                build.onLoad({ filter: /\/src\/(host|lock)\.ts$/ }, (args) => {
                  reached.push(args.path);
                  return undefined;
                });
              },
            },
          ],
        }),
      );
      expect(Arr.filter(built.logs, (log) => log.level === "error")).toEqual([]);
      expect(reached).toEqual([]);
    }),
  ));

test("Desktop Core bundles none of the legacy Flow projection", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reached: Array<string> = [];
      const built = yield* Effect.promise(() =>
        Bun.build({
          entrypoints: [`${root}desktop/src/bun/index.ts`],
          target: "bun",
          external: ["@anthropic-ai/claude-agent-sdk", "@modelcontextprotocol/sdk/*"],
          plugins: [
            {
              name: "legacy-flow",
              setup(build) {
                build.onLoad(
                  { filter: /\/desktop\/src\/shared\/(flow|keep-equal|step-timing)\.ts$/ },
                  (args) => {
                    reached.push(args.path);
                    return undefined;
                  },
                );
              },
            },
          ],
        }),
      );
      expect(Arr.filter(built.logs, (log) => log.level === "error")).toEqual([]);
      expect(reached).toEqual([]);
    }),
  ));

const snapshot: (installation: string) => BoardSnapshot = (installation) => ({
  _tag: "Snapshot",
  installation,
  build: "0.31.0",
  protocol: 1,
  herds: [],
  tasks: [],
  seq: 0,
});
interface Fake {
  readonly name: string;
  readonly board: Stream.Stream<BoardMessage, { readonly message: string }>;
  readonly toasts?: Stream.Stream<Toasted, unknown>;
}
const fakeRoute: (
  name: string,
  board: Stream.Stream<BoardMessage>,
  closed?: Array<string>,
) => Route<Fake> = (name, board, closed = []) => ({
  machine: { profile: `p-${name}`, name, target: `mk@${name}` },
  open: () =>
    Effect.acquireRelease(Effect.succeed<Fake>({ name, board: Stream.suspend(() => board) }), () =>
      Effect.sync(() => closed.push(name)),
    ),
  collie: () => Effect.die("not asked"),
});
const toldOf = (item: FlockItem) =>
  "machine" in item
    ? `${item.machine.name} ${"_tag" in item ? item._tag : item.message._tag}`
    : item._tag;

test("a later paired link takes an installation already shown through SSH", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const closed: Array<string> = [];
      const told: Array<string> = [];
      const doors = new Map<string, Fake>();
      const later = yield* Deferred.make<void>();
      const ssh = fakeRoute(
        "ssh",
        Stream.make(snapshot("vm")).pipe(Stream.concat(Stream.never)),
        closed,
      );
      const link = fakeRoute(
        "link",
        Stream.fromEffect(Deferred.await(later).pipe(Effect.as(snapshot("vm")))).pipe(
          Stream.concat(Stream.never),
        ),
        closed,
      );
      yield* flockStream(
        [
          { ...ssh, machine: { ...ssh.machine, route: "ssh" } },
          { ...link, machine: { ...link.machine, route: "link" } },
        ],
        doors,
        "0.31.0",
      ).pipe(
        Stream.runForEach((item) => Effect.sync(() => told.push(toldOf(item)))),
        Effect.forkScoped,
      );
      yield* until(() => told.length === 1);
      yield* Deferred.succeed(later, undefined);
      yield* until(() => told.length === 2 && closed.includes("ssh"));
      expect(told).toEqual(["ssh Snapshot", "link Snapshot"]);
      expect(doors.get("vm")?.name).toBe("link");
    }).pipe(Effect.scoped),
  ));

test("a working link displaces a configured link that fell back to SSH", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const closed: Array<string> = [];
      const told: Array<string> = [];
      const doors = new Map<string, Fake>();
      const later = yield* Deferred.make<void>();
      const first = fakeRoute(
        "fallback",
        Stream.make(snapshot("vm")).pipe(Stream.concat(Stream.never)),
        closed,
      );
      const link = fakeRoute(
        "link",
        Stream.fromEffect(Deferred.await(later).pipe(Effect.as(snapshot("vm")))).pipe(
          Stream.concat(Stream.never),
        ),
        closed,
      );
      const fallback: Route<Fake> = {
        ...first,
        machine: { ...first.machine, route: "link" },
        open: () =>
          Effect.acquireRelease(
            Effect.succeed({
              name: "fallback",
              machine: { ...first.machine, route: "ssh" as const },
              board: Stream.suspend(() =>
                Stream.make(snapshot("vm")).pipe(Stream.concat(Stream.never)),
              ),
            }),
            () => Effect.sync(() => closed.push("fallback")),
          ),
      };
      yield* flockStream(
        [fallback, { ...link, machine: { ...link.machine, route: "link" } }],
        doors,
        "0.31.0",
      ).pipe(
        Stream.runForEach((item) => Effect.sync(() => told.push(toldOf(item)))),
        Effect.forkScoped,
      );
      yield* until(() => told.length === 1);
      yield* Deferred.succeed(later, undefined);
      yield* until(() => told.length === 2 && closed.includes("fallback"));
      expect(told).toEqual(["fallback Snapshot", "link Snapshot"]);
      expect(doors.get("vm")?.name).toBe("link");
    }).pipe(Effect.scoped),
  ));

test("a link owner that reconnects through SSH yields to another working link", () =>
  Effect.runPromise(
    fastForward(
      Effect.gen(function* () {
        const dropped = yield* Deferred.make<void>();
        const arrived = yield* Deferred.make<void>();
        const told: Array<string> = [];
        const doors = new Map<string, Fake>();
        let opens = 0;
        const primary: Route<Fake> = {
          machine: { profile: "primary", name: "primary", route: "link" },
          collie: () => Effect.die("not asked"),
          open: () =>
            Effect.sync(() => {
              const first = opens++ === 0;
              return {
                name: "primary",
                machine: {
                  profile: "primary",
                  name: "primary",
                  route: first ? ("link" as const) : ("ssh" as const),
                },
                board: Stream.suspend(() =>
                  Stream.make(snapshot("vm")).pipe(
                    Stream.concat(
                      first ? Stream.fromEffectDrain(Deferred.await(dropped)) : Stream.never,
                    ),
                  ),
                ),
              };
            }),
        };
        const other = fakeRoute(
          "other",
          Stream.fromEffect(Deferred.await(arrived).pipe(Effect.as(snapshot("vm")))).pipe(
            Stream.concat(Stream.never),
          ),
        );
        yield* flockStream(
          [primary, { ...other, machine: { ...other.machine, route: "link" } }],
          doors,
          "0.31.0",
        ).pipe(
          Stream.runForEach((item) => Effect.sync(() => told.push(toldOf(item)))),
          Effect.forkScoped,
        );
        yield* until(() => told.length === 1);
        yield* Deferred.succeed(dropped, undefined);
        yield* until(() => told.length === 3);
        yield* Deferred.succeed(arrived, undefined);
        yield* until(() => told.length === 4);
        expect(told.at(-1)).toBe("other Snapshot");
        expect(doors.get("vm")?.name).toBe("other");
      }),
    ),
  ));
const until = (what: () => boolean) =>
  Effect.suspend(() => (what() ? Effect.void : Effect.fail("not yet"))).pipe(
    Effect.retry(Schedule.spaced("5 millis")),
  );

test("a Machine reached by two routes is shown through the first, and the other's bridge closes at once", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const closed: Array<string> = [];
      const preferredAnswers = yield* Deferred.make<void>();
      const after = (go: Deferred.Deferred<void>, message: BoardMessage) =>
        Stream.fromEffect(Deferred.await(go).pipe(Effect.as(message)));
      const told: Array<string> = [];
      const doors = new Map<string, Fake>();
      yield* flockStream(
        [
          fakeRoute(
            "preferred",
            after(preferredAnswers, snapshot("vm")).pipe(Stream.concat(Stream.never)),
            closed,
          ),
          {
            ...fakeRoute(
              "other",
              Stream.make(snapshot("vm")).pipe(Stream.concat(Stream.never)),
              closed,
            ),
            machine: { profile: "p-other", name: "other", route: "ssh" },
          },
        ],
        doors,
        "0.31.0",
      ).pipe(
        Stream.runForEach((item) => Effect.sync(() => told.push(toldOf(item)))),
        Effect.forkScoped,
      );

      yield* until(() => told.length === 1);
      yield* Deferred.succeed(preferredAnswers, undefined);
      yield* until(() => told.length === 2 && closed.includes("other"));
      expect(told).toEqual(["other Snapshot", "preferred Snapshot"]);
      expect(closed).toEqual(["other"]);
      expect(doors.get("vm")?.name).toBe("preferred");
    }).pipe(Effect.scoped),
  ));

test("a route that comes up to a Machine already shown merges into it and closes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const closed: Array<string> = [];
      const told: Array<string> = [];
      const doors = new Map<string, Fake>();
      const shown = yield* Deferred.make<void>();
      const later = Stream.fromEffect(Deferred.await(shown).pipe(Effect.as(snapshot("vm"))));
      yield* flockStream(
        [
          fakeRoute("vm", Stream.make(snapshot("vm")).pipe(Stream.concat(Stream.never)), closed),
          fakeRoute("installed", later.pipe(Stream.concat(Stream.never)), closed),
        ],
        doors,
        "0.31.0",
      ).pipe(
        Stream.runForEach((item) => Effect.sync(() => told.push(toldOf(item)))),
        Effect.forkScoped,
      );
      yield* until(() => told.length === 1);
      yield* Deferred.succeed(shown, undefined);
      yield* until(() => told.length === 2 && closed.includes("installed"));
      expect(told).toEqual(["vm Snapshot", "installed Merged"]);
      expect(doors.get("vm")?.name).toBe("vm");
    }).pipe(Effect.scoped),
  ));

test("a route that cannot be opened says why and tries again by itself", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let tries = 0;
      const told: Array<FlockItem> = [];
      const flaky: Route<Fake> = {
        machine: { profile: "p-vm", name: "vm", target: "mk@vm" },
        collie: () => Effect.die("not asked"),
        open: () =>
          Effect.suspend(() =>
            tries++ === 0
              ? Effect.fail({ state: "unreachable" as const, reason: "ssh: connection refused" })
              : Effect.succeed<Fake>({
                  name: "vm",
                  board: Stream.suspend(() =>
                    Stream.make(snapshot("vm")).pipe(Stream.concat(Stream.never)),
                  ),
                }),
          ),
      };
      yield* flockStream([flaky], new Map(), "0.31.0").pipe(
        Stream.runForEach((item) => Effect.sync(() => told.push(item))),
        Effect.forkScoped,
      );
      yield* until(() => told.length === 2);
      expect(Arr.map(told, toldOf)).toEqual(["vm Lost", "vm Snapshot"]);
      expect(told[0]).toMatchObject({ state: "unreachable", reason: "ssh: connection refused" });
    }).pipe(Effect.scoped, fastForward),
  ));

test("a board that dies shows only its Machine lost, in the defect's words, and tries again while the others stay", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let tries = 0;
      const told: Array<FlockItem> = [];
      const misfit = new Error('Expected object | null\n  at ["tasks"][7]["check"]');
      const dying: Route<Fake> = {
        ...fakeRoute("vm", Stream.never),
        collie: () => Effect.succeed({ out: "collie v0.31.0\n", err: "", code: 0 }),
        open: () =>
          Effect.sync(() => ({
            name: "vm",
            board: Stream.make(snapshot("vm")).pipe(
              Stream.concat(tries++ === 0 ? Stream.die(misfit) : Stream.never),
            ),
          })),
      };
      const steady = fakeRoute(
        "mac",
        Stream.make(snapshot("mac")).pipe(Stream.concat(Stream.never)),
      );
      const flock = yield* flockStream([dying, steady], new Map(), "0.31.0").pipe(
        Stream.runForEach((item) => Effect.sync(() => told.push(item))),
        Effect.forkScoped,
      );
      yield* until(() => Arr.filter(told, (item) => toldOf(item) === "vm Snapshot").length === 2);
      expect(Arr.filter(Arr.map(told, toldOf), (said) => Str.startsWith("vm")(said))).toEqual([
        "vm Snapshot",
        "vm Lost",
        "vm Snapshot",
      ]);
      expect(
        Arr.findFirst(told, (item) => toldOf(item) === "vm Lost").pipe(Option.getOrThrow),
      ).toMatchObject({
        state: "unreachable",
        reason: 'Expected object | null at ["tasks"][7]["check"]',
      });
      expect(Arr.filter(Arr.map(told, toldOf), (said) => Str.startsWith("mac")(said))).toEqual([
        "mac Snapshot",
      ]);
      expect(flock.pollUnsafe()).toBeUndefined();
    }).pipe(Effect.scoped, fastForward),
  ));

test("a bridge whose shell finds no collie is a Machine without Collie, in the shell's words", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const failed = yield* openBridge([
        "/bin/sh",
        "-c",
        "echo 'sh: 1: exec: collie: not found' >&2; exit 127",
      ]).pipe(Effect.flip);
      expect(failed).toEqual({ state: "no-collie", reason: "sh: 1: exec: collie: not found" });
      const other = yield* openBridge([
        "/bin/sh",
        "-c",
        "echo 'Permission denied' >&2; exit 1",
      ]).pipe(Effect.flip);
      expect(other).toEqual({ state: "unreachable", reason: "Permission denied" });
    }).pipe(Effect.scoped),
  ));

test("a bridge's kssh is told not to open a browser, and one that wants a login says so", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const refused =
        "login required: no valid key in the ssh agent; run 'kssh login' in a terminal";
      const failed = yield* openBridge([
        "/bin/sh",
        "-c",
        `[ "$KSSH_NO_BROWSER" = true ] && echo "${refused}" >&2; exit 255`,
      ]).pipe(Effect.flip);
      expect(failed).toEqual({ state: "ssh-login", reason: refused });
    }).pipe(Effect.scoped),
  ));

test("kssh login is said done when it exits cleanly, and by its last words when it does not", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect(yield* ksshLogin(["/bin/sh", "-c", "echo opening >&2"])).toBe("Logged in with kssh");
      const failed = yield* ksshLogin([
        "/bin/sh",
        "-c",
        "echo opening >&2; echo timed out >&2; exit 1",
      ]).pipe(Effect.flip);
      expect(failed).toContain("exited 1: timed out");
      const missing = yield* ksshLogin(["/nonexistent/kssh", "login"]).pipe(Effect.flip);
      expect(missing).toContain("is kssh installed?");
    }),
  ));

test("a bridge starts in the home directory, never Desktop's app folder an update deletes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const failed = yield* openBridge(["/bin/sh", "-c", "pwd >&2; exit 1"]).pipe(Effect.flip);
      expect(failed).toEqual({ state: "unreachable", reason: homedir() });
    }).pipe(Effect.scoped),
  ));

test("a bridge waiting on an SSO login is not held to the readiness deadline, and one that never says it is ready is", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const go = `${yield* fs.makeTempDirectoryScoped({ prefix: "collie-sso-" })}/go`;
      const pastDeadline = TestClock.adjust("121 seconds").pipe(
        Effect.andThen(TestClock.withLive(Effect.sleep("25 millis"))),
      );
      const heard = yield* Deferred.make<string>();
      const signingIn = yield* openBridge(
        [
          "/bin/sh",
          "-c",
          `echo 'Waiting for SSO login for mk@vm-mk' >&2; until [ -e '${go}' ]; do sleep 0.05; done; echo ${BRIDGE_READY}; exec cat >/dev/null`,
        ],
        undefined,
        (said) => Deferred.succeed(heard, said).pipe(Effect.asVoid),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(heard);
      yield* pastDeadline.pipe(Effect.repeat({ times: 40 }));
      yield* fs.writeFileString(go, "");
      yield* Fiber.join(signingIn);

      const silent = yield* openBridge(["/bin/sh", "-c", "exec cat >/dev/null"]).pipe(
        Effect.flip,
        Effect.forkScoped,
      );
      const failed = yield* Fiber.join(silent).pipe(
        Effect.raceFirst(pastDeadline.pipe(Effect.forever)),
      );
      expect(failed).toEqual({
        state: "unreachable",
        reason: "the bridge did not become ready within 2 minutes",
      });
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("a Machine's build asks for an upgrade only where it is an older release, and for a newer Desktop only outside the window", () => {
  const at = (over: Partial<BoardSnapshot>) => ({ ...snapshot("vm"), ...over });
  expect(buildVerdict(at({ build: "0.30.2" }), "0.31.0")).toBe("upgrade");
  expect(buildVerdict(at({ build: "0.31.0" }), "0.31.0")).toBe("as-is");
  expect(buildVerdict(at({ build: "0.32.0" }), "0.31.0")).toBe("as-is");
  expect(buildVerdict(at({ build: "0.30.2", development: "0.30.2+abc1234" }), "0.31.0")).toBe(
    "as-is",
  );
  expect(buildVerdict(at({ build: "0.32.0", protocol: PROTOCOL + 1 }), "0.31.0")).toBe("as-is");
  expect(buildVerdict(at({ build: "0.40.0", protocol: PROTOCOL + 2 }), "0.31.0")).toBe(
    "update-desktop",
  );
});

const toldWithNotices = (item: FlockItem) =>
  "_tag" in item && item._tag === "Notice"
    ? item.text
    : "_tag" in item
      ? toldOf(item)
      : `${item.message._tag}${item.message._tag === "Snapshot" ? ` ${item.message.build}` : ""}`;

test("an older release is upgraded once through its route while its board stays live, then opened again on its new build without being shown lost", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let build = "0.30.2";
      const asked: Array<Array<string>> = [];
      const told: Array<string> = [];
      const upgradeMayFinish = yield* Deferred.make<void>();
      const old: Route<Fake> = {
        machine: { profile: "p-vm", name: "vm", target: "mk@vm" },
        open: () =>
          Effect.sync(() => ({
            name: "vm",
            board: Stream.suspend(() =>
              Stream.fromIterable<BoardMessage>([
                {
                  ...snapshot("vm"),
                  build,
                },
                {
                  _tag: "Remove",
                  seq: 1,
                  id: "t-gone",
                },
              ]).pipe(Stream.concat(Stream.never)),
            ),
          })),
        collie: (args) =>
          Deferred.await(upgradeMayFinish).pipe(
            Effect.andThen(
              Effect.sync(() => {
                asked.push([...args]);
                build = args.at(-1)!;
                return { out: "", err: "", code: 0 };
              }),
            ),
          ),
      };
      yield* flockStream([old], new Map(), "0.31.0").pipe(
        Stream.runForEach((item) => Effect.sync(() => told.push(toldWithNotices(item)))),
        Effect.forkScoped,
      );
      yield* until(() => told.length === 2);
      yield* Deferred.succeed(upgradeMayFinish, undefined);
      yield* until(() => told.length >= 5);
      expect(told.slice(0, 5)).toEqual([
        "Snapshot 0.30.2",
        "Remove",
        "vm upgraded 0.30.2 → 0.31.0",
        "vm Reconnecting",
        "Snapshot 0.31.0",
      ]);
      expect(asked).toEqual([["--json", "upgrade", "--to", "0.31.0"]]);
    }).pipe(Effect.scoped),
  ));

test("a board a newer collie serves that this Desktop cannot read asks for a newer Desktop, and is not tried again", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let opened = 0;
      const told: Array<FlockItem> = [];
      const newer: Route<Fake> = {
        machine: { profile: "p-vm", name: "vm", target: "mk@vm" },
        open: () =>
          Effect.sync(() => {
            opened++;
            return {
              name: "vm",
              board: Stream.suspend(() =>
                Stream.fail({
                  message: "could not decode Snapshot",
                }),
              ),
            };
          }),
        collie: () => Effect.succeed({ out: "collie v0.40.0\n", err: "", code: 0 }),
      };
      yield* flockStream([newer], new Map(), "0.31.0").pipe(
        Stream.runForEach((item) => Effect.sync(() => told.push(item))),
        Effect.forkScoped,
      );
      yield* until(() => told.length === 1);
      expect(told[0]).toMatchObject({
        _tag: "Lost",
        state: "update-desktop",
        reason: "vm runs collie 0.40.0, whose board this Desktop (0.31.0) cannot read.",
      });
      yield* Effect.sleep("1500 millis");
      expect(opened).toBe(1);
    }).pipe(Effect.scoped, fastForward),
  ));

test("a Machine that cannot be upgraded says why in its own words, and is shown as it is", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const told: Array<string> = [];
      const stuck: Route<Fake> = {
        machine: { profile: "p-vm", name: "vm", target: "mk@vm" },
        open: () =>
          Effect.succeed({
            name: "vm",
            board: Stream.suspend(() =>
              Stream.make({
                ...snapshot("vm"),
                build: "0.30.2",
              }).pipe(Stream.concat(Stream.never)),
            ),
          }),
        collie: () =>
          Effect.succeed({
            out: stringifyJson({ ok: false, error: { message: "There is no release 0.31.0." } }),
            err: "",
            code: 1,
          }),
      };
      yield* flockStream([stuck], new Map(), "0.31.0").pipe(
        Stream.runForEach((item) => Effect.sync(() => told.push(toldWithNotices(item)))),
        Effect.forkScoped,
      );
      yield* until(() => told.length === 2);
      expect(told).toEqual([
        "Snapshot 0.30.2",
        "Could not upgrade vm to 0.31.0: There is no release 0.31.0.",
      ]);
    }).pipe(Effect.scoped),
  ));

test("a Machine out of reach when Desktop starts is upgraded once it connects", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let reachable = false;
      let build = "0.30.2";
      const asked: Array<Array<string>> = [];
      const told: Array<string> = [];
      const late: Route<Fake> = {
        machine: { profile: "p-vm", name: "vm", target: "mk@vm" },
        open: () =>
          reachable
            ? Effect.succeed<Fake>({
                name: "vm",
                board: Stream.suspend(() =>
                  Stream.make<[BoardMessage]>({
                    ...snapshot("vm"),
                    build,
                  }).pipe(Stream.concat(Stream.never)),
                ),
              })
            : Effect.fail({ state: "unreachable" as const, reason: "Connection refused" }),
        collie: (args) =>
          Effect.sync(() => {
            asked.push([...args]);
            build = args.at(-1)!;
            return { out: "", err: "", code: 0 };
          }),
      };
      yield* flockStream([late], new Map(), "0.31.0").pipe(
        Stream.runForEach((item) => Effect.sync(() => told.push(toldWithNotices(item)))),
        Effect.forkScoped,
      );
      yield* until(() => told.length === 1);
      expect(told).toEqual(["vm Lost"]);
      reachable = true;
      yield* until(() => told.includes("Snapshot 0.31.0"));
      expect(told.slice(1)).toEqual([
        "Snapshot 0.30.2",
        "vm upgraded 0.30.2 → 0.31.0",
        "vm Reconnecting",
        "Snapshot 0.31.0",
      ]);
      expect(asked).toEqual([["--json", "upgrade", "--to", "0.31.0"]]);
    }).pipe(Effect.scoped, fastForward),
  ));

test("a failed upgrade is tried again when the Machine next connects, and only once per connection", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const told: Array<string> = [];
      let connections = 0;
      let asked = 0;
      const drops: Array<Deferred.Deferred<void>> = [];
      const flaky: Route<Fake> = {
        machine: { profile: "p-vm", name: "vm", target: "mk@vm" },
        open: () =>
          Effect.sync(() => {
            connections++;
            const drop = Deferred.makeUnsafe<void>();
            drops.push(drop);
            return {
              name: "vm",
              board: Stream.suspend(() =>
                Stream.make<[BoardMessage, BoardMessage]>(
                  {
                    ...snapshot("vm"),
                    build: "0.30.2",
                  },
                  {
                    ...snapshot("vm"),
                    build: "0.30.2",
                    seq: 1,
                  },
                ).pipe(
                  Stream.concat(
                    Stream.fromEffect(Deferred.await(drop)).pipe(
                      Stream.flatMap(() =>
                        Stream.fail({
                          message: "connection reset",
                        }),
                      ),
                    ),
                  ),
                ),
              ),
            };
          }),
        collie: () =>
          Effect.sync(() => {
            asked++;
            return { out: "", err: "disk full", code: 1 };
          }),
      };
      yield* flockStream([flaky], new Map(), "0.31.0").pipe(
        Stream.runForEach((item) => Effect.sync(() => told.push(toldWithNotices(item)))),
        Effect.forkScoped,
      );
      yield* until(() => told.includes("Could not upgrade vm to 0.31.0: disk full"));
      expect(asked).toBe(1);
      yield* Deferred.succeed(drops[0]!, undefined);
      yield* until(() => connections === 2 && asked === 2);
      yield* Effect.sleep("2 seconds");
      expect(asked).toBe(2);
    }).pipe(Effect.scoped, fastForward),
  ));

test("an upgrade cut off by its connection dropping is tried again when the Machine next connects", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let asked = 0;
      const drops: Array<Deferred.Deferred<void>> = [];
      const dropping: Route<Fake> = {
        machine: { profile: "p-vm", name: "vm", target: "mk@vm" },
        open: () =>
          Effect.sync(() => {
            const drop = Deferred.makeUnsafe<void>();
            drops.push(drop);
            return {
              name: "vm",
              board: Stream.suspend(() =>
                Stream.make<[BoardMessage]>({
                  ...snapshot("vm"),
                  build: "0.30.2",
                }).pipe(
                  Stream.concat(
                    Stream.fromEffect(Deferred.await(drop)).pipe(
                      Stream.flatMap(() =>
                        Stream.fail({
                          message: "connection reset",
                        }),
                      ),
                    ),
                  ),
                ),
              ),
            };
          }),
        collie: () => Effect.sync(() => void asked++).pipe(Effect.andThen(Effect.never)),
      };
      yield* flockStream([dropping], new Map(), "0.31.0").pipe(Stream.runDrain, Effect.forkScoped);
      yield* until(() => asked === 1);
      yield* Deferred.succeed(drops[0]!, undefined);
      yield* until(() => asked === 2);
    }).pipe(Effect.scoped, fastForward),
  ));

test("Sync now on a Machine behind on its version reopens its route, which asks the upgrade again", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let connections = 0;
      let asked = 0;
      const told: Array<string> = [];
      const behind: Route<Fake> = {
        machine: { profile: "p-vm", name: "vm", target: "mk@vm" },
        open: () =>
          Effect.sync(() => {
            connections++;
            return {
              name: "vm",
              board: Stream.suspend(() =>
                Stream.make<[BoardMessage]>({
                  ...snapshot("vm"),
                  build: "0.30.2",
                }).pipe(Stream.concat(Stream.never)),
              ),
            };
          }),
        collie: () =>
          Effect.sync(() => {
            asked++;
            return { out: "", err: "disk full", code: 1 };
          }),
      };
      const changes = yield* Queue.unbounded<RouteChange<Fake>>();
      yield* flockStream([behind], new Map(), "0.31.0", Stream.fromQueue(changes)).pipe(
        Stream.runForEach((item) => Effect.sync(() => told.push(toldWithNotices(item)))),
        Effect.forkScoped,
      );
      yield* until(() => told.includes("Could not upgrade vm to 0.31.0: disk full"));
      expect([connections, asked]).toEqual([1, 1]);

      const answer = yield* syncNow(behind.machine, ["version", "settings"], {
        reopen: Queue.offer(changes, { _tag: "Reopen", profile: "p-vm" }),
        sync: Effect.die("not synced while it reconnects"),
        syncDefinitions: Effect.die("not synced while it reconnects"),
        give: Effect.die("not given while it reconnects"),
      });
      expect(answer).toEqual({
        said: "Reopening vm to upgrade it; its settings, definitions and credentials follow once it connects",
        failed: false,
      });
      yield* until(() => connections === 2 && asked === 2);
      expect(Arr.filter(told, (one) => pipe_(one, Str.endsWith("Lost")))).toEqual([]);
      yield* until(() => Arr.filter(told, (one) => one === "Snapshot 0.30.2").length === 2);
      const reconnecting = told.indexOf("vm Reconnecting");
      expect(told.slice(reconnecting, reconnecting + 2)).toEqual([
        "vm Reconnecting",
        "Snapshot 0.30.2",
      ]);
    }).pipe(Effect.scoped),
  ));

test("Sync now while a Machine's upgrade runs leaves the upgrade to finish", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let connections = 0;
      let asked = 0;
      const told: Array<string> = [];
      const upgraded = yield* Deferred.make<void>();
      const behind: Route<Fake> = {
        machine: { profile: "p-vm", name: "vm", target: "mk@vm" },
        open: () =>
          Effect.sync(() => {
            connections++;
            return {
              name: "vm",
              board: Stream.suspend(() =>
                Stream.make<[BoardMessage]>({
                  ...snapshot("vm"),
                  build: "0.30.2",
                }).pipe(Stream.concat(Stream.never)),
              ),
            };
          }),
        collie: () =>
          Effect.sync(() => void asked++).pipe(
            Effect.andThen(Deferred.await(upgraded)),
            Effect.as({ out: "", err: "disk full", code: 1 }),
          ),
      };
      const changes = yield* Queue.unbounded<RouteChange<Fake>>();
      yield* flockStream([behind], new Map(), "0.31.0", Stream.fromQueue(changes)).pipe(
        Stream.runForEach((item) => Effect.sync(() => told.push(toldWithNotices(item)))),
        Effect.forkScoped,
      );
      yield* until(() => asked === 1);
      yield* Queue.offer(changes, { _tag: "Reopen", profile: "p-vm" });
      yield* Effect.sleep("100 millis");
      expect([connections, asked]).toEqual([1, 1]);
      yield* Deferred.succeed(upgraded, undefined);
      yield* until(() => told.includes("Could not upgrade vm to 0.31.0: disk full"));
      expect(connections).toBe(1);
    }).pipe(Effect.scoped),
  ));

test("Sync now on a Machine behind on settings, definitions or credentials syncs and gives, and says what came of each", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const did: Array<string> = [];
      const steps = (failed: string | null, definitions: string | null = null) => ({
        reopen: Effect.sync(() => void did.push("reopen")),
        sync: Effect.sync(() => void did.push("sync")).pipe(Effect.as(failed)),
        syncDefinitions: Effect.sync(() => void did.push("definitions")).pipe(
          Effect.as(definitions),
        ),
        give: Effect.sync(() => void did.push("give")).pipe(
          Effect.as([
            { credential: "gitlab" as const, failed: null },
            { credential: "helle" as const, failed: "ssh: connection reset" },
          ]),
        ),
      });
      const vm = { profile: "p-vm", name: "vm" };
      expect(yield* syncNow(vm, ["credentials"], steps(null))).toEqual({
        said: "vm: settings synced; definitions synced; the GitLab token given; Helle's token not given: ssh: connection reset; reopening its connection",
        failed: true,
      });
      expect(yield* syncNow(vm, ["settings"], steps("host refused"))).toEqual({
        said: "vm: settings didn't sync: host refused; definitions synced; the GitLab token given; Helle's token not given: ssh: connection reset; reopening its connection",
        failed: true,
      });
      expect(
        yield* syncNow(vm, ["settings"], { ...steps(null), give: Effect.succeed([]) }),
      ).toEqual({
        said: "vm: settings synced; definitions synced; reopening its connection",
        failed: false,
      });
      expect(
        yield* syncNow(vm, ["definitions"], {
          ...steps(null, "no such operation"),
          give: Effect.succeed([]),
        }),
      ).toEqual({
        said: "vm: settings synced; definitions didn't sync: no such operation; reopening its connection",
        failed: true,
      });
      expect(did).toEqual([
        "sync",
        "definitions",
        "give",
        "reopen",
        "sync",
        "definitions",
        "give",
        "reopen",
        "sync",
        "definitions",
        "reopen",
        "sync",
        "definitions",
        "reopen",
      ]);
    }),
  ));

test("a toast a Machine's host sends is shown once as an OS notification that names its Run", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const shown: Array<unknown> = [];
      const drained = yield* Deferred.make<void>();
      const toast: Toasted = {
        runId: "run-7",
        title: "collie · Fix the login finished",
        body: "merged",
        sound: "done",
      };
      const route = fakeRoute("vm", Stream.make(snapshot("vm")).pipe(Stream.concat(Stream.never)));
      const toasting: Route<Fake> = {
        ...route,
        open: (waiting) =>
          Effect.map(route.open(waiting), (door) => ({
            ...door,
            toasts: Stream.make(toast).pipe(Stream.ensuring(Deferred.succeed(drained, undefined))),
          })),
      };
      yield* flockStream([toasting], new Map(), "0.31.0", Stream.empty, (notification) =>
        shown.push(notification),
      ).pipe(Stream.runDrain, Effect.forkScoped);
      yield* Deferred.await(drained);
      expect(shown).toEqual([
        {
          title: "collie · Fix the login finished",
          body: "vm · run-7\nmerged",
          silent: false,
        },
      ]);
    }).pipe(Effect.scoped),
  ));
