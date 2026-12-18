import { createServer } from "node:net";
import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { Config, Effect, FileSystem, Path, Schema } from "effect";
import { FrontDoor, HostRefused } from "../src/board-model";
import type { Declaration } from "../src/board-model";
import { connect, frontDoor, socketOf } from "../src/host";
import { stringifyJson } from "../src/json";
import { openPeer } from "../src/peer-transport";
import { keyOf, peersOf, relayOf } from "../src/peers";
import { runEffect } from "./support/effect";
import { stopHost } from "./support/host";
import { twoMachines } from "./support/peers";
import { proves } from "./support/world";

const reasonOf = (error: { readonly _tag: string }) =>
  Schema.is(HostRefused)(error) ? error.reason : `not a refusal: ${stringifyJson(error)}`;

const modeOf = (target: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.map(fs.stat(target), (info) => info.mode & 0o777),
  );

const declarationFor = (door: FrontDoor) =>
  (door === "chat"
    ? { frontDoor: door, conversation: "flock@mk-pc", said: "test" }
    : door === "agent"
      ? { frontDoor: door, from: { agent: "build-1" } }
      : { frontDoor: door }) satisfies Declaration;

const localDoors = Arr.filter(FrontDoor.literals, (door) => door !== "host");

const HOST_ONLY_DOORS: ReadonlySet<FrontDoor> = new Set(["schedule", "collie"]);

const nonDesktopLocalDoors: ReadonlyArray<Declaration> = Arr.map(
  Arr.filter(localDoors, (door) => door !== "desktop"),
  declarationFor,
);

const SHELL_PERMITTED_LOCAL: ReadonlySet<FrontDoor> = new Set(["desktop", "cli", "cli-tty"]);

const shellPermittedLocalDoors: ReadonlyArray<Declaration> = Arr.map(
  Arr.filter(localDoors, (door) => SHELL_PERMITTED_LOCAL.has(door)),
  declarationFor,
);

const shellRefusedDoors: ReadonlyArray<Declaration> = Arr.map(
  Arr.filter(localDoors, (door) => !SHELL_PERMITTED_LOCAL.has(door)),
  declarationFor,
);

const seedAgent = (stateDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${stateDir}/agents`, { recursive: true });
    yield* fs.writeFileString(
      `${stateDir}/agents/test.json`,
      stringifyJson([
        {
          role: "implementer",
          agent: "build-1",
          paneId: "p-1",
          workspaceId: null,
          runId: "run-1",
          workflow: "implement",
          at: "2026-11-04T09:00:00.000Z",
        },
      ]),
    );
  });

const writeFakeGlab = (binDir: string, token: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(binDir, { recursive: true });
    yield* fs.writeFileString(`${binDir}/glab`, `#!/bin/sh\necho "${token}"\n`, { mode: 0o755 });
  });

const peerAsHost = (stateDir: string, peerName: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const peer = Option.getOrThrow(
      Arr.findFirst(yield* peersOf(stateDir), (one) => one.name === peerName),
    );
    const opened = yield* openPeer(
      peer,
      () => "/channel?as=host&client=first",
      Effect.succeed(null),
      "direct",
    );
    const bridgePath = `${stateDir}/test-host-bridge.sock`;
    yield* fs.remove(bridgePath, { force: true });
    const server = createServer((conn) => {
      conn.on("data", (chunk) => opened.send(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      conn.once("close", () => opened.close());
      opened.listen(
        (chunk) => void conn.write(chunk),
        () => void conn.end(),
      );
    });
    yield* Effect.callback<void>((resume) => {
      server.listen(bridgePath, () => resume(Effect.void));
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        opened.close();
        server.close();
      }),
    );
    return yield* frontDoor(bridgePath);
  });

test("connectionLogin succeeds only for desktop and refuses all other local Front Doors", () =>
  proves(
    "collie-login-origin-",
    (world) =>
      Effect.gen(function* () {
        yield* seedAgent(world.state);
        const token = "glpat-secret-origin-test-token";
        const binDir = `${world.home}/bin`;
        yield* writeFakeGlab(binDir, token);
        const currentPath = yield* Config.String("PATH").pipe(
          Config.withDefault(""),
          Effect.orElseSucceed(() => ""),
        );

        const desktop = yield* connect(world.state, {
          hostEnv: { HOME: world.home, PATH: `${binDir}:${currentPath}` },
        });
        yield* desktop.declare({ frontDoor: "desktop" });
        const login = yield* desktop.connectionLogin({ id: "gitlab" });
        expect(login.token).toBe(token);

        const undeclared = yield* connect(world.state);
        const undeclaredRefused = yield* undeclared
          .connectionLogin({ id: "gitlab" })
          .pipe(Effect.flip);
        expect(undeclaredRefused._tag).toBe("HostRefused");
        expect(reasonOf(undeclaredRefused)).toContain("Desktop");
        expect(stringifyJson(undeclaredRefused)).not.toContain(token);

        for (const declaration of nonDesktopLocalDoors) {
          const client = yield* connect(world.state);
          if (HOST_ONLY_DOORS.has(declaration.frontDoor)) {
            const refusedDeclare = yield* client.declare(declaration).pipe(Effect.flip);
            expect([declaration.frontDoor, refusedDeclare._tag]).toEqual([
              declaration.frontDoor,
              "HostRefused",
            ]);
            continue;
          }
          yield* client.declare(declaration);
          const refused = yield* client.connectionLogin({ id: "gitlab" }).pipe(Effect.flip);
          expect([declaration.frontDoor, refused._tag]).toEqual([
            declaration.frontDoor,
            "HostRefused",
          ]);
          expect(reasonOf(refused)).toContain("Desktop");
          expect(stringifyJson(refused)).not.toContain(token);
        }

        yield* stopHost(world.state);
      }),
    [],
  ));

test("shell permits only desktop, cli and cli-tty locally and refuses all other local Front Doors", () =>
  proves(
    "collie-shell-origin-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.remove(world.state, { recursive: true, force: true });
        yield* seedAgent(world.state);
        const bootstrap = yield* connect(world.state, { hostEnv: { HOME: world.home } });
        const undeclaredResult = yield* bootstrap.shell({
          request: "shell-undeclared",
          script: "printf undeclared-ok",
        });
        expect(undeclaredResult).toMatchObject({ code: 0, stdout: "undeclared-ok" });
        expect(yield* modeOf(world.state)).toBe(0o700);
        expect(yield* modeOf(socketOf(world.state))).toBe(0o600);
        expect(yield* modeOf(`${world.state}/host.db`)).toBe(0o600);

        for (const [index, declaration] of shellPermittedLocalDoors.entries()) {
          const client = yield* connect(world.state);
          yield* client.declare(declaration);
          const ran = yield* client.shell({
            request: `shell-ok-${index}`,
            script: `printf "ok:${declaration.frontDoor}"`,
          });
          expect([declaration.frontDoor, ran.code, ran.stdout]).toEqual([
            declaration.frontDoor,
            0,
            `ok:${declaration.frontDoor}`,
          ]);
        }

        for (const [index, declaration] of shellRefusedDoors.entries()) {
          const client = yield* connect(world.state);
          if (HOST_ONLY_DOORS.has(declaration.frontDoor)) {
            const refusedDeclare = yield* client.declare(declaration).pipe(Effect.flip);
            expect([declaration.frontDoor, refusedDeclare._tag]).toEqual([
              declaration.frontDoor,
              "HostRefused",
            ]);
            continue;
          }
          yield* client.declare(declaration);
          const refused = yield* client
            .shell({
              request: `shell-denied-${index}`,
              script: "printf should-not-run",
            })
            .pipe(Effect.flip);
          expect([declaration.frontDoor, refused._tag]).toEqual([
            declaration.frontDoor,
            "HostRefused",
          ]);
          expect(reasonOf(refused)).toContain("permission review");
        }

        yield* stopHost(world.state);
      }),
    [],
  ));

test("paired Peer link enforces host origin gates on connectionLogin and shell and locks down runtime directory and socket permissions", () =>
  runEffect(
    twoMachines(
      "collie-peer-gates-",
      (first, second) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const token = "glpat-secret-peer-host-token";
          yield* writeFakeGlab(`${path.dirname(second.world.state)}/bin`, token);

          yield* fs.chmod(first.world.state, 0o755);
          yield* fs.makeDirectory(`${first.world.state}/peers`, { recursive: true });
          yield* fs.chmod(`${first.world.state}/peers`, 0o755);
          yield* fs.chmod(second.world.state, 0o755);
          yield* fs.makeDirectory(`${second.world.state}/peers`, { recursive: true });
          yield* fs.chmod(`${second.world.state}/peers`, 0o755);

          yield* first.lists([second]);
          expect((yield* first.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);

          const hostClient = yield* peerAsHost(first.world.state, "second");
          const loginRefused = yield* hostClient
            .connectionLogin({ id: "gitlab" })
            .pipe(Effect.flip);
          expect(loginRefused._tag).toBe("HostRefused");
          expect(reasonOf(loginRefused)).toContain("Desktop");
          expect(stringifyJson(loginRefused)).not.toContain(token);

          const shellOk = yield* hostClient.shell({
            request: "peer-host-shell",
            script: "printf peer-host-ok",
          });
          expect(shellOk).toMatchObject({ code: 0, stdout: "peer-host-ok" });

          for (const stateDir of [first.world.state, second.world.state]) {
            expect(yield* modeOf(stateDir)).toBe(0o700);
            expect(yield* modeOf(`${stateDir}/peers`)).toBe(0o700);
            expect(yield* modeOf(socketOf(stateDir))).toBe(0o600);
            expect(yield* modeOf(`${stateDir}/host.db`)).toBe(0o600);
          }
          expect(yield* modeOf(relayOf(first.world.state, "second"))).toBe(0o600);
          expect(yield* modeOf(keyOf(second.world.state))).toBe(0o600);
        }),
      [],
    ),
  ));
