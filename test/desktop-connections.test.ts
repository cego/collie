import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import {
  connectionCards,
  connectionUses,
  mergeConnections,
  workflowConnections,
} from "../desktop/src/shared/connections";
import { Deferred, Effect, FileSystem, Queue, Stream } from "effect";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import { applyItem, EMPTY_FLOCK } from "../desktop/src/shared/flock";
import type { FlockItem } from "../desktop/src/shared/flock";
import { flockStream } from "../desktop/src/bun/machine";
import type { BoardSource, Route } from "../desktop/src/bun/machine";
import { BoardMessage, FrontDoorRpcs } from "../src/board-model";
import type { ConnectionAlert } from "../src/connection-model";
import { hosted } from "./support/hosted";
import { readDefinitions } from "../src/authoring";
import { tokenPage } from "../src/gitlab-token";

test("the token page uses the configured GitLab with Collie and both scopes prefilled", () => {
  expect(tokenPage("gitlab.example.org:8443")).toBe(
    "https://gitlab.example.org:8443/-/user_settings/personal_access_tokens?name=Collie&scopes=api,write_repository",
  );
});

test("Connection tables use the shipped declarations, including needs and local fallbacks", () =>
  hosted("desktop-connection-declarations-", ({ world, env }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.copy(
        new URL("../workflows", import.meta.url).pathname,
        `${world.install}/workflows`,
      );
      const definitions = yield* readDefinitions(env);
      const workflows = workflowConnections(definitions.workflows);
      const gitlab = connectionUses("gitlab", workflows);
      expect(Option.getOrUndefined(Arr.findFirst(gitlab, (row) => row.id === "review"))).toEqual({
        id: "review",
        declares: "uses",
        with: "Reads and answers the merge request",
        without: "Reviews the local diff only",
      });
      expect(Arr.some(gitlab, (row) => row.id === "plan")).toBe(false);
      expect(definitions.connectionUses).toEqual([
        {
          id: "Notifications",
          connections: {
            uses: {
              slack: { with: "Posts the toasts you keep on, as you", without: "Toasts only" },
            },
          },
        },
      ]);
      expect(
        Option.getOrUndefined(
          Arr.findFirst(connectionUses("helle", workflows), (row) => row.id === "release"),
        ),
      ).toMatchObject({ declares: "needs", without: "Does not start" });
    }),
  ));

test("a GitLab card offers one login to both lacking Machines and no action once all have it", () => {
  const readings = [
    {
      profile: "p-pc",
      name: "pc",
      connections: [
        {
          id: "gitlab" as const,
          reading: { state: "ok" as const, account: "mk", detail: "gitlab.example as mk" },
        },
      ],
      workflows: [],
      problem: null,
    },
    ...Arr.map(["vm", "mini"], (name) => ({
      profile: `p-${name}`,
      name,
      connections: [
        {
          id: "gitlab" as const,
          reading: { state: "absent" as const, detail: "no login", fix: "glab auth login" },
        },
      ],
      workflows: [],
      problem: null,
    })),
  ];
  const card = Option.getOrUndefined(
    Arr.findFirst(connectionCards(readings), ({ id }) => id === "gitlab"),
  )!;
  expect(card.primary).toEqual({
    kind: "reuse",
    label: "Use glab's login",
    from: "p-pc",
    to: ["p-vm", "p-mini"],
  });
  expect(card.where).toBe("On pc · missing on vm and mini");
  expect(card.needsYou).toBe(true);
  const complete = connectionCards(
    Arr.map(readings, (row) => ({ ...row, connections: readings[0]!.connections })),
  );
  expect(
    Option.getOrUndefined(Arr.findFirst(complete, ({ id }) => id === "gitlab"))!.primary,
  ).toBeNull();
  expect(
    Option.getOrUndefined(Arr.findFirst(complete, ({ id }) => id === "gitlab"))!.needsYou,
  ).toBe(false);
});

test("browser setup names the one Machine it starts on, then the next after refresh", () => {
  const machines = Arr.map(["vm", "mini"], (name) => ({
    profile: `p-${name}`,
    name,
    connections: [],
    workflows: [],
    problem: null,
  }));
  expect(
    Option.getOrUndefined(Arr.findFirst(connectionCards(machines), (card) => card.id === "linear"))!
      .primary,
  ).toEqual({
    kind: "setup",
    label: "Set up on vm",
    to: ["p-vm"],
  });
  expect(
    Option.getOrUndefined(Arr.findFirst(connectionCards(machines), (card) => card.id === "github"))!
      .primary,
  ).toEqual({
    kind: "login",
    label: "Sign in on vm",
    to: ["p-vm"],
  });
  expect(
    Option.getOrUndefined(
      Arr.findFirst(
        connectionCards(
          Arr.map(machines, (machine, i) => ({
            ...machine,
            connections:
              i === 0
                ? [
                    {
                      id: "linear",
                      reading: { state: "ok", account: "linear-server", detail: "connected" },
                    },
                  ]
                : [],
          })),
        ),
        (card) => card.id === "linear",
      ),
    )!.primary,
  ).toMatchObject({ label: "Set up on mini", to: ["p-mini"] });
});

test("the Flock offers the Machine with a working GitLab login to the Machine that lacks one", () => {
  const lacking = { state: "absent" as const, detail: "no token", fix: "glab auth login" };
  const merged = mergeConnections([
    {
      machine: "mk-pc",
      connections: [
        { id: "gitlab", reading: { state: "ok", account: "mk", detail: "gitlab.example as mk" } },
      ],
    },
    { machine: "vm-mk", connections: [{ id: "gitlab", reading: lacking }] },
  ]);
  expect(merged).toEqual([
    {
      id: "gitlab",
      state: "ok",
      account: "mk",
      fix: null,
      machines: [
        {
          machine: "mk-pc",
          reading: { state: "ok", account: "mk", detail: "gitlab.example as mk" },
        },
        { machine: "vm-mk", reading: { ...lacking, reusable: { from: "mk-pc" } } },
      ],
    },
  ]);
  expect(lacking).not.toHaveProperty("reusable");
  expect(
    mergeConnections([{ machine: "vm-mk", connections: [{ id: "gitlab", reading: lacking }] }]),
  ).toMatchObject([{ state: "absent", account: null, fix: "glab auth login" }]);
});

const connectionMachine = {
  profile: "p-vm",
  name: "vm",
  target: "mk@vm",
  route: "link" as const,
};
const connectionSnapshot = {
  _tag: "Snapshot" as const,
  installation: "i-vm",
  build: "0.132.3",
  protocol: 4,
  herds: [],
  tasks: [],
  seq: 0,
};

test("ConnectionAlerts fold per Machine and clear on an empty list or when the Machine leaves", () => {
  const alerts: ReadonlyArray<ConnectionAlert> = [
    {
      id: "gitlab",
      state: "broken",
      detail: "token expired",
      fix: "glab auth login",
      since: "2026-10-08T10:00:00Z",
    },
  ];
  const raised = applyItem(EMPTY_FLOCK, {
    _tag: "ConnectionAlerts",
    machine: connectionMachine,
    alerts,
  });
  expect(raised.alerts.get("p-vm")).toEqual(alerts);
  const cleared = applyItem(raised, {
    _tag: "ConnectionAlerts",
    machine: connectionMachine,
    alerts: [],
  });
  expect(cleared.alerts.has("p-vm")).toBe(false);
  const removed = applyItem(raised, { _tag: "Removed", machine: connectionMachine });
  expect(removed.alerts.has("p-vm")).toBe(false);
  const merged = applyItem(raised, { _tag: "Merged", machine: connectionMachine });
  expect(merged.alerts.has("p-vm")).toBe(false);
  const routed = applyItem(raised, { _tag: "Routes", profiles: [] });
  expect(routed.alerts.has("p-vm")).toBe(false);
});

test("a Machine's connectionAlerts stream reaches the flock stream as ConnectionAlerts", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const alerts: ReadonlyArray<ConnectionAlert> = [
        {
          id: "docker",
          state: "broken",
          detail: "registry JWT expired",
          fix: "docker login registry.cego.dk",
          since: "2026-10-08T10:00:00Z",
        },
      ];
      const route: Route<BoardSource> = {
        machine: connectionMachine,
        open: () =>
          Effect.succeed({
            machine: connectionMachine,
            identity: { installation: "i-vm", protocol: 4, build: "0.132.3" },
            board: Stream.make(connectionSnapshot).pipe(Stream.concat(Stream.never)),
            connectionAlerts: Stream.make(alerts),
          }),
        collie: () => Effect.die("no upgrade expected"),
      };
      const seen = yield* flockStream([route], new Map(), "0.132.3").pipe(
        Stream.filter((item) => "_tag" in item && item._tag === "ConnectionAlerts"),
        Stream.take(1),
        Stream.runCollect,
        Effect.timeoutOption("1 second"),
      );
      expect(Option.getOrUndefined(seen)).toEqual([
        { _tag: "ConnectionAlerts", machine: connectionMachine, alerts },
      ]);
    }),
  ));

test("an older host without connectionAlerts still sends its board and emits no synthetic alerts", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const Older = RpcGroup.make(Rpc.make("board", { success: BoardMessage, stream: true }));
        type Rpcs = RpcGroup.Rpcs<typeof FrontDoorRpcs>;
        let toClient: (message: RpcMessage.FromServer<Rpcs>) => Effect.Effect<void> = () =>
          Effect.void;
        const server = yield* RpcServer.makeNoSerialization(Older, {
          // WARNING: the older server's responses use the same RPC envelopes.
          onFromServer: (message) => toClient(message),
        }).pipe(
          Effect.provide(
            Older.toLayer({
              board: () =>
                Stream.fromEffect(
                  Effect.sleep("50 millis").pipe(
                    Effect.as({
                      _tag: "Snapshot" as const,
                      build: "0.105.0",
                      protocol: 4,
                      installation: "i-vm",
                      herds: [],
                      tasks: [],
                      seq: 0,
                    }),
                  ),
                ).pipe(Stream.concat(Stream.never)),
            }),
          ),
        );
        const client = yield* RpcClient.makeNoSerialization(FrontDoorRpcs, {
          supportsAck: true,
          // WARNING: a newer client can send a tag the older server does not know.
          onFromClient: ({ message }) => server.write(0, message as never),
        });
        toClient = client.write;
        const route: Route<BoardSource> = {
          machine: connectionMachine,
          open: () =>
            Effect.succeed({
              machine: connectionMachine,
              identity: { installation: "i-vm", protocol: 4, build: "0.105.0" },
              board: client.client.board(),
              connectionAlerts: client.client.connectionAlerts(),
            }),
          collie: () => Effect.die("no upgrade expected"),
        };
        const seen = yield* flockStream([route], new Map(), "0.105.0").pipe(
          Stream.takeUntil((item) => !("_tag" in item) && item.message._tag === "Snapshot"),
          Stream.runCollect,
          Effect.timeoutOption("1 second"),
        );
        const items = Arr.fromIterable(Option.getOrUndefined(seen) ?? []);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ message: { _tag: "Snapshot" } });
      }),
    ),
  ));

test("removing a Machine stops its connectionAlerts stream and emits Removed", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const alerts: ReadonlyArray<ConnectionAlert> = [
          {
            id: "docker",
            state: "broken",
            detail: "registry JWT expired",
            fix: "docker login registry.cego.dk",
            since: "2026-10-08T10:00:00Z",
          },
        ];
        const removed = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();
        let stopped = false;
        const route: Route<BoardSource> = {
          machine: connectionMachine,
          open: () =>
            Effect.succeed({
              machine: connectionMachine,
              identity: { installation: "i-vm", protocol: 4, build: "0.132.3" },
              board: Stream.make(connectionSnapshot).pipe(Stream.concat(Stream.never)),
              connectionAlerts: Stream.make(alerts).pipe(
                Stream.concat(Stream.never),
                Stream.ensuring(
                  Effect.sync(() => {
                    stopped = true;
                  }),
                ),
              ),
            }),
          collie: () => Effect.die("no upgrade expected"),
        };
        const changes = Stream.fromEffect(
          Deferred.await(removed).pipe(
            Effect.as({
              _tag: "Remove" as const,
              profile: connectionMachine.profile,
              done,
            }),
          ),
        );
        const seen = yield* flockStream([route], new Map(), "0.132.3", changes).pipe(
          Stream.tap((item) =>
            "_tag" in item && item._tag === "ConnectionAlerts" && item.alerts.length > 0
              ? Deferred.succeed(removed, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Stream.takeUntil((item) => "_tag" in item && item._tag === "Removed"),
          Stream.runCollect,
          Effect.timeoutOption("2 seconds"),
        );
        const items = Arr.fromIterable(Option.getOrUndefined(seen) ?? []);
        expect(
          Arr.some(
            items,
            (item) =>
              "_tag" in item &&
              item._tag === "ConnectionAlerts" &&
              item.alerts.length === alerts.length,
          ),
        ).toBe(true);
        expect(Arr.some(items, (item) => "_tag" in item && item._tag === "Removed")).toBe(true);
        expect(stopped).toBe(true);
        const folded = Arr.reduce(items, EMPTY_FLOCK, applyItem);
        expect(folded.alerts.has("p-vm")).toBe(false);
      }),
    ),
  ));

test("displacing a route clears alerts it raised before the winning route reports", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const alerts: ReadonlyArray<ConnectionAlert> = [
          {
            id: "docker",
            state: "broken",
            detail: "registry JWT expired",
            fix: "docker login registry.cego.dk",
            since: "2026-10-08T10:00:00Z",
          },
        ];
        const later = yield* Deferred.make<void>();
        const sshMachine = {
          profile: "p-ssh",
          name: "vm",
          target: "mk@vm",
          route: "ssh" as const,
        };
        const linkMachine = {
          profile: "p-link",
          name: "vm",
          target: "mk@vm",
          route: "link" as const,
        };
        const ssh: Route<BoardSource> = {
          machine: sshMachine,
          open: () =>
            Effect.succeed({
              machine: sshMachine,
              identity: { installation: "i-vm", protocol: 4, build: "0.132.3" },
              board: Stream.make(connectionSnapshot).pipe(Stream.concat(Stream.never)),
              connectionAlerts: Stream.make(alerts).pipe(Stream.concat(Stream.never)),
            }),
          collie: () => Effect.die("no upgrade expected"),
        };
        const link: Route<BoardSource> = {
          machine: linkMachine,
          open: () =>
            Effect.succeed({
              machine: linkMachine,
              identity: { installation: "i-vm", protocol: 4, build: "0.132.3" },
              board: Stream.fromEffect(
                Deferred.await(later).pipe(Effect.as(connectionSnapshot)),
              ).pipe(Stream.concat(Stream.never)),
            }),
          collie: () => Effect.die("no upgrade expected"),
        };
        const queue = yield* Queue.unbounded<FlockItem>();
        yield* flockStream([ssh, link], new Map(), "0.132.3").pipe(
          Stream.runForEach((item) => Queue.offer(queue, item)),
          Effect.forkScoped,
        );
        const seen: Array<FlockItem> = [];
        const waitFor = (wanted: (item: FlockItem) => boolean) =>
          Effect.gen(function* () {
            while (!Arr.some(seen, wanted)) {
              seen.push(yield* Queue.take(queue).pipe(Effect.timeout("2 seconds")));
            }
          });
        yield* waitFor(
          (item) =>
            "_tag" in item &&
            item._tag === "ConnectionAlerts" &&
            item.machine.profile === "p-ssh" &&
            item.alerts.length > 0,
        );
        yield* waitFor(
          (item) =>
            !("_tag" in item) &&
            item.message._tag === "Snapshot" &&
            item.machine.profile === "p-ssh",
        );
        yield* Deferred.succeed(later, undefined);
        yield* waitFor(
          (item) =>
            !("_tag" in item) &&
            item.message._tag === "Snapshot" &&
            item.machine.profile === "p-link",
        );
        const folded = Arr.reduce(seen, EMPTY_FLOCK, applyItem);
        expect(folded.alerts.has("p-ssh")).toBe(false);
        expect(folded.alerts.has("p-link")).toBe(false);
      }),
    ),
  ));
