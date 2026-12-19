import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber, Layer, Schema, Stream, flow, Result } from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import {
  foldFinished,
  FrontDoorRpcs,
  headerSentence,
  HostRefused,
  primaryAction,
  sectionsOf,
} from "../src/board-model";
import type { ActionResult } from "../src/board-model";
import { createTaskOver, DoorMap, taskChatOver, taskStartOver } from "../desktop/src/bun/machine";
import type { Reached } from "../desktop/src/bun/machine";
import { afterGesture, seenBy, seenOnOpening } from "../desktop/src/shared/board-clicks";
import type { BoardState } from "../desktop/src/shared/board-clicks";
import { clientProtocol, heldUntilListened, servedOver } from "../desktop/src/shared/channel";
import type { Channel, ToMain, ToView } from "../desktop/src/shared/channel";
import {
  applyItem,
  chatBoards,
  DesktopRpcs,
  EMPTY_FLOCK,
  flockCards,
  flockOf,
  machineRows,
  nameAsShown,
  routeSaid,
  notLiveOf,
  machineToAdd,
  unreadBecause,
} from "../desktop/src/shared/flock";
import type { FlockItem, Machine, MachineRow, MachineMessage } from "../desktop/src/shared/flock";
import {
  buildOf,
  flockInSync,
  flockInSyncSaid,
  inSync,
  syncable,
} from "../desktop/src/shared/in-sync";
import { agentRows } from "../desktop/src/shared/run-agents";
import { columnOf } from "../desktop/src/shared/columns";
import type { Column } from "../desktop/src/shared/columns";
import { PeerView } from "../src/peers-model";
import { epochMs } from "../src/time";
import { task, taskMr } from "./support/task";
import { cardMrs } from "../desktop/src/shared/card-mrs";

const asJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);
const fromJson = flow(
  Schema.decodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);

// WARNING: what went in is what comes out; the JSON round trip only proves it survives one.
const copy = <A>(frame: A) => fromJson(asJson(frame)) as A;

const channels = () => {
  let toView: (frame: ToView) => void = () => {};
  let toMain: (frame: ToMain) => void = () => {};
  const view: Channel<ToMain, ToView> = {
    send: (frame) => queueMicrotask(() => toMain(copy(frame))),
    listen: (receive) => {
      toView = receive;
    },
  };
  const main: Channel<ToView, ToMain> = {
    send: (frame) => queueMicrotask(() => toView(copy(frame))),
    listen: (receive) => {
      toMain = receive;
    },
  };
  return { view, main };
};

const machine = { installation: "inst-1", profile: "local", name: "mk-pc" };
const asking = task({ id: "t-ask", name: "Ask me", state: "blocked", at: 3 });
const working = task({ id: "t-work", name: "Busy", state: "active", at: 2 });
const told: ReadonlyArray<MachineMessage> = [
  {
    machine,
    message: {
      _tag: "Snapshot",
      installation: "inst-1",
      build: "0.31.0",
      protocol: 1,
      herds: [{ id: "h1" }],
      tasks: [asking, working],
      seq: 2,
    },
  },
  { machine, message: { _tag: "Unknown", kind: "Weather", seq: 3 } },
  { machine, message: { _tag: "Upsert", seq: 4, task: { ...working, state: "blocked" } } },
  { machine, message: { _tag: "Remove", seq: 5, id: "t-ask" } },
];

const notAsked = {
  flock: () => Stream.fromIterable(told),
  act: () => Effect.die("not asked"),
  offers: () => Effect.die("not asked"),
  cardDetail: () => Effect.die("not asked"),
  definitions: () => Effect.die("not asked"),
  workflows: () => Effect.die("not asked"),
  taskContext: () => Effect.die("not asked"),
  taskRuns: () => Effect.die("not asked"),
  taskRunEvidence: () => Stream.die("not asked"),
  taskChanges: () => Effect.die("not asked"),
  taskRoom: () => Stream.die("not asked"),
  threadReply: () => Effect.die("not asked"),
  taskChatFocus: () => Effect.die("not asked"),
  taskChatFlush: () => Effect.die("not asked"),
  finishedTasks: () => Effect.die("not asked"),
  say: () => Stream.die("not asked"),
  goToPane: () => Effect.die("not asked"),
  taskChat: () => Effect.die("not asked"),
  createTask: () => Effect.die("not asked"),
  taskStart: () => Effect.die("not asked"),
  checkouts: () => Effect.die("not asked"),
  manager: () => Effect.die("not asked"),
  projectHandover: () => Effect.die("not asked"),
  openLink: () => Effect.die("not asked"),
  updates: () => Stream.die("not asked"),
  restart: () => Effect.die("not asked"),
  checkForUpdates: () => Effect.die("not asked"),
  onboard: () => Effect.die("not asked"),
  addMachine: () => Effect.die("not asked"),
  sshHosts: () => Effect.die("not asked"),
  removeMachine: () => Effect.die("not asked"),
  syncNow: () => Effect.die("not asked"),
  credentials: () => Stream.die("not asked"),
  slackUser: () => Stream.die("not asked"),
  signInSlackUser: () => Effect.die("not asked"),
  signOutSlackUser: () => Effect.die("not asked"),
  slackUserChannels: () => Effect.die("not asked"),
  flockSettings: () => Stream.die("not asked"),
  setFlockSetting: () => Effect.die("not asked"),
  setFlockSettings: () => Effect.die("not asked"),
  removeFlockSetting: () => Effect.die("not asked"),
  restoreFlockSetting: () => Effect.die("not asked"),
  saveGitlab: () => Effect.die("not asked"),
  saveGitlabHost: () => Effect.die("not asked"),
  saveHelle: () => Effect.die("not asked"),
  checkHelle: () => Effect.die("not asked"),
  saveLinear: () => Effect.die("not asked"),
  checkLinear: () => Effect.die("not asked"),
  openSlack: () => Effect.die("not asked"),
  copyText: () => Effect.die("not asked"),
  claudeLogin: () => Effect.die("not asked"),
  ksshLogin: () => Effect.die("not asked"),
  pasteCode: () => Effect.die("not asked"),
  terminal: () => Stream.die("not asked"),
  terminalSend: () => Effect.die("not asked"),
  runDetail: () => Stream.die("not asked"),
  runFile: () => Effect.die("not asked"),
  changeDiff: () => Effect.die("not asked"),
  changeThreads: () => Effect.die("not asked"),
  changeThreadWrite: () => Effect.die("not asked"),
  artefacts: () => Effect.die("not asked"),
  artefactSearch: () => Effect.die("not asked"),
  artefactRead: () => Effect.die("not asked"),
  artefactSeen: () => Effect.die("not asked"),
  artefactRegister: () => Effect.die("not asked"),
  artefactImport: () => Effect.die("not asked"),
  usage: () => Effect.die("not asked"),
  fallbacks: () => Effect.die("not asked"),
  catalogues: () => Effect.die("not asked"),
  connectionReadings: () => Effect.die("not asked"),
  reuseConnection: () => Effect.die("not asked"),
  githubLogin: () => Effect.die("not asked"),
  linearSetup: () => Effect.die("not asked"),
  pasteGitlab: () => Effect.die("not asked"),
  schedules: () => Effect.die("not asked"),
  guidance: () => Effect.die("not asked"),
  capabilities: () => Effect.die("not asked"),
  projectAbout: () => Effect.die("not asked"),
  projectDescriptionSources: () => Effect.die("not asked"),
  projectRepositories: () => Effect.die("not asked"),
  projectBacklog: () => Effect.die("not asked"),
  sharedBranches: () => Effect.die("not asked"),
  cleanup: () => Effect.die("not asked"),
  sweep: () => Effect.die("not asked"),
  changeSchedule: () => Effect.die("not asked"),
  moveSchedule: () => Effect.die("not asked"),
  stage: () => Effect.die("not asked"),
  attachmentFile: () => Effect.die("not asked"),
  stagePaths: () => Effect.die("not asked"),
  pickFiles: () => Effect.die("not asked"),
  clipboardFiles: () => Effect.die("not asked"),
  placeFiles: () => Effect.die("not asked"),
  answer: () => Effect.die("not asked"),
  transcript: () => Effect.die("not asked"),
  conversations: () => Effect.die("not asked"),
  reopen: () => Effect.die("not asked"),
  draft: () => Effect.die("not asked"),
  saveDraft: () => Effect.die("not asked"),
  popOut: () => Effect.die("not asked"),
  popIn: () => Effect.die("not asked"),
  conversationChanges: () => Stream.make("current"),
  desktopTurns: () => Stream.die("not asked"),
  settings: () => Effect.die("not asked"),
  chatChoices: () => Stream.die("not asked"),
  setSettings: () => Effect.die("not asked"),
  drawn: () => Stream.die("not asked"),
  recordMark: () => Effect.die("not asked"),
  setupOffer: () => Stream.die("not asked"),
  declineSetup: () => Effect.die("not asked"),
  setupInventory: () => Effect.die("not asked"),
  chooseSetup: () => Effect.die("not asked"),
  setupChosen: () => Stream.die("not asked"),
  takeSetup: () => Effect.die("not asked"),
  setUp: () => Stream.die("not asked"),
};

const served = (main: Channel<ToView, ToMain>, handlers: typeof notAsked = notAsked) =>
  servedOver(DesktopRpcs, main).pipe(Layer.provide(DesktopRpcs.toLayer(handlers)));

test("the view decodes every board message its main process relays, a reload included", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { view, main } = channels();
      yield* Layer.build(served(main));
      const listen = Effect.gen(function* () {
        const client = yield* RpcClient.make(DesktopRpcs);
        const heard = yield* client.flock().pipe(Stream.take(told.length), Stream.runCollect);
        const boards = yield* flockOf(Stream.fromIterable(heard)).pipe(Stream.runCollect);
        return { heard, flock: boards.at(-1) };
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.effect(RpcClient.Protocol, clientProtocol(view))),
      );

      for (const _view of ["first", "after a reload"]) {
        const { heard, flock } = yield* listen;
        expect(heard).toEqual([...told]);
        const tasks = flockCards(flock ?? EMPTY_FLOCK).tasks;
        expect(Arr.map(tasks, (one) => [one.id, one.state])).toEqual([["t-work", "blocked"]]);
        expect(Arr.map(sectionsOf(tasks, "").needs, (one) => one.name)).toEqual(["Busy"]);
        expect(headerSentence(tasks).text).toBe("One task needs you. 0 working.");
      }
    }).pipe(Effect.scoped),
  ));

test("a call that dies fails alone, and the view's other calls go on", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { view, main } = channels();
      const died = yield* Deferred.make<void>();
      yield* Layer.build(
        served(main, {
          ...notAsked,
          flock: () =>
            Stream.die(new Error('Expected object | null\n  at ["tasks"][7]["check"]')).pipe(
              Stream.ensuring(Deferred.succeed(died, undefined)),
            ),
          conversationChanges: () =>
            Stream.fromEffect(Deferred.await(died).pipe(Effect.as("current"))),
        }),
      );
      const { flock, changes } = yield* Effect.gen(function* () {
        const client = yield* RpcClient.make(DesktopRpcs);
        return yield* Effect.all(
          {
            changes: client.conversationChanges().pipe(Stream.runCollect, Effect.exit),
            flock: client.flock().pipe(Stream.runCollect, Effect.exit),
          },
          { concurrency: "unbounded" },
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.effect(RpcClient.Protocol, clientProtocol(view))),
        Effect.timeout("2 seconds"),
      );
      expect(Exit.hasDies(flock)).toBe(true);
      expect(changes).toEqual(Exit.succeed(["current"]));
    }).pipe(Effect.scoped),
  ));

test("a view that asks before its main process serves is answered once it does", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const inbox = heldUntilListened<ToMain>();
      let toView: (frame: ToView) => void = () => {};
      const view: Channel<ToMain, ToView> = {
        send: (frame) => queueMicrotask(() => inbox.receive(copy(frame))),
        listen: (receive) => {
          toView = receive;
        },
      };
      const main: Channel<ToView, ToMain> = {
        send: (frame) => queueMicrotask(() => toView(copy(frame))),
        listen: inbox.listen,
      };
      const heard = yield* Effect.forkChild(
        Effect.gen(function* () {
          const client = yield* RpcClient.make(DesktopRpcs);
          return yield* client.flock().pipe(Stream.take(told.length), Stream.runCollect);
        }).pipe(
          Effect.scoped,
          Effect.provide(Layer.effect(RpcClient.Protocol, clientProtocol(view))),
        ),
      );
      yield* Effect.sleep("20 millis");
      yield* Layer.build(served(main));
      const answered = yield* Fiber.join(heard).pipe(Effect.timeout("2 seconds"));
      expect(answered).toEqual([...told]);
    }).pipe(Effect.scoped),
  ));

test("a Flock that has heard nothing draws no board, not an empty one", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const boards = yield* flockOf(Stream.empty).pipe(Stream.runCollect);
      expect(boards).toEqual([]);
    }),
  ));

const snapshot: (
  machine: Machine,
  tasks: ReadonlyArray<typeof asking>,
  herds?: ReadonlyArray<{ id: string; name?: string }>,
) => MachineMessage = (machine, tasks, herds = [{ id: "default" }]) => ({
  machine,
  message: {
    _tag: "Snapshot",
    installation: machine.installation,
    build: "0.31.0",
    protocol: 1,
    herds,
    tasks,
    seq: 0,
  },
});
const pc = { installation: "inst-pc", profile: "local", name: "mk-pc" };
const vm = {
  installation: "inst-vm",
  profile: "p-vm",
  name: "vm-mk",
  target: "mk@vm-mk.cegohost.dk",
};
const where = (items: ReadonlyArray<FlockItem>) => {
  const { tasks, placedOf } = flockCards(Arr.reduce(items, EMPTY_FLOCK, applyItem));
  return Arr.map(tasks, (one) => [one.id, placedOf(one).where]);
};

test("a snapshot replaces what its installation said before, whatever it is called, and leaves other Machines alone", () => {
  expect(
    where([
      snapshot(pc, [asking]),
      snapshot(vm, [working]),
      snapshot({ ...pc, name: "renamed in herdr" }, [{ ...asking, id: "t-new" }]),
    ]),
  ).toEqual([
    ["t-new", "renamed in herdr"],
    ["t-work", "vm-mk"],
  ]);
});

test("a card names its Machine only once the Flock has more than one", () => {
  expect(where([snapshot(pc, [asking])])).toEqual([["t-ask", ""]]);
  expect(where([snapshot(pc, [asking]), snapshot(vm, [{ ...working, id: "t-ask" }])])).toEqual([
    ["t-ask", "mk-pc"],
    ["t-ask", "vm-mk"],
  ]);
});

test("a card names its Herd only when its Machine runs several", () => {
  const herds = [{ id: "h1", name: "default" }, { id: "h2", name: "work" }, { id: "h3" }];
  expect(
    where([
      snapshot(pc, [{ ...working, id: "t-pc", herd: "h1", at: 1 }]),
      snapshot(
        vm,
        [
          { ...asking, herd: "h2" },
          { ...working, herd: "h3" },
        ],
        herds,
      ),
    ]),
  ).toEqual([
    ["t-ask", "vm-mk · work"],
    ["t-work", "vm-mk · h3"],
    ["t-pc", "mk-pc"],
  ]);
});

test("Machines that share a name are told apart by how they are reached, and nothing else is renamed", () => {
  const other = { installation: "inst-vm2", profile: "p-vm2", name: "vm-mk", target: "mk@vm-mk2" };
  expect(
    where([
      snapshot({ ...pc, name: "vm-mk" }, [asking]),
      snapshot(vm, [{ ...working, id: "t-vm" }]),
      snapshot(other, [working]),
    ]),
  ).toEqual([
    ["t-ask", "vm-mk (local)"],
    ["t-vm", "vm-mk (mk@vm-mk.cegohost.dk)"],
    ["t-work", "vm-mk (mk@vm-mk2)"],
  ]);
});

test("the chat calls a live Machine what its cards call it, a saved board's Machine among them", () => {
  const away = { installation: "inst-away", profile: "p-away", name: "mk-pc", target: "mk@away" };
  const flock = Arr.reduce(
    [
      {
        _tag: "Saved",
        machine: away,
        herds: [{ id: "default" }],
        tasks: [working],
        at: 7,
      } as const,
      snapshot(pc, [asking]),
    ],
    EMPTY_FLOCK,
    applyItem,
  );
  expect(nameAsShown(flock)(pc)).toBe("mk-pc (local)");
  const { tasks, placedOf } = flockCards(flock);
  const card = Option.getOrUndefined(Arr.findFirst(tasks, (one) => one.id === "t-ask"))!;
  expect(placedOf(card).machine).toBe("mk-pc (local)");
});

test("the sections and the header sentence count every Machine's Tasks", () => {
  const { tasks } = flockCards(
    Arr.reduce(
      [snapshot(pc, [asking]), snapshot(vm, [{ ...asking, id: "t-vm" }, working])],
      EMPTY_FLOCK,
      applyItem,
    ),
  );
  expect(Arr.map(sectionsOf(tasks, "").needs, (one) => one.id)).toEqual(["t-ask", "t-vm"]);
  expect(headerSentence(tasks).text).toBe("2 tasks need you. 1 working.");
});

const unseenDone = task({
  id: "t-unseen",
  name: "Report",
  state: "done",
  unseen: true,
  run: "r-u",
});
const seenDone = task({ id: "t-seen", name: "Read", state: "done", unseen: false, run: "r-s" });

test("an Unseen Finished Task is drawn outside the collapsed list, a seen one only inside, and Finished counts both", () => {
  const { tasks, placedOf } = flockCards(
    Arr.reduce([snapshot(pc, [seenDone]), snapshot(vm, [unseenDone])], EMPTY_FLOCK, applyItem),
  );
  const { finished } = sectionsOf(tasks, "");
  const { unseen, seen } = foldFinished(finished);
  expect(Arr.map(unseen, (one) => placedOf(one).key)).toEqual(["inst-vm:t-unseen"]);
  expect(Arr.map(seen, (one) => placedOf(one).key)).toEqual(["inst-pc:t-seen"]);
  expect(finished).toHaveLength(2);
});

const lostVm: (state: "unreachable" | "sso" | "no-collie", at?: number) => FlockItem = (
  state: "unreachable" | "sso" | "no-collie",
  at = 1000,
) => ({
  _tag: "Lost",
  machine: { profile: vm.profile, name: vm.name, target: vm.target },
  state,
  reason: "ssh: connection refused",
  at,
});
const asOf = (flock: ReturnType<typeof applyItem>) =>
  Arr.map(flockCards(flock).tasks, (one) => [one.id, flockCards(flock).placedOf(one).asOf]);

test("a route out of reach is said by name until its Machine reports through it again", () => {
  const after = Arr.reduce([snapshot(pc, [asking]), lostVm("unreachable")], EMPTY_FLOCK, applyItem);
  expect([...after.lost.values()]).toEqual([
    { name: "vm-mk", state: "unreachable", reason: "ssh: connection refused" },
  ]);
  expect(Arr.map(flockCards(after).tasks, (one) => one.id)).toEqual(["t-ask"]);
  expect([...applyItem(after, snapshot(vm, [])).lost]).toEqual([]);
});

test("a Machine's row says why it isn't live, and nothing once it is", () => {
  const lost = Arr.reduce([routed(vm), lostVm("unreachable")], EMPTY_FLOCK, applyItem);
  expect(machineRows(lost)[0]).toMatchObject({
    state: "unreachable",
    reason: "ssh: connection refused",
  });
  expect(machineRows(applyItem(lost, snapshot(vm, [])))[0]).toMatchObject({
    state: "live",
    reason: null,
  });
});

test("a Machine that drops keeps its cards as of when, off the machines a run can start on, until it is live again", () => {
  const dropped = Arr.reduce(
    [snapshot(pc, [asking]), snapshot(vm, [working]), lostVm("unreachable", 5)],
    EMPTY_FLOCK,
    applyItem,
  );
  expect(asOf(dropped)).toEqual([
    ["t-ask", null],
    ["t-work", 5],
  ]);
  expect(Arr.map(flockCards(dropped).machines, (one) => one.name)).toEqual(["mk-pc"]);
  expect(asOf(applyItem(dropped, lostVm("sso", 9)))).toEqual([
    ["t-ask", null],
    ["t-work", 5],
  ]);
  expect(asOf(applyItem(dropped, snapshot(vm, [working])))).toEqual([
    ["t-ask", null],
    ["t-work", null],
  ]);
});

test("a saved board stands in, as of when it was saved, until its Machine is live, and never over a live one", () => {
  const saved: FlockItem = {
    _tag: "Saved",
    machine: vm,
    herds: [{ id: "default" }],
    tasks: [working],
    at: 7,
  };
  const launched = Arr.reduce([saved], EMPTY_FLOCK, applyItem);
  expect(asOf(launched)).toEqual([["t-work", 7]]);
  expect(asOf(applyItem(launched, snapshot(vm, [asking])))).toEqual([["t-ask", null]]);
  const live = Arr.reduce([snapshot(vm, [asking]), saved], EMPTY_FLOCK, applyItem);
  expect(asOf(live)).toEqual([["t-ask", null]]);
});

test("a Machine without Collie is known by its herdr profile until its host names its installation", () => {
  const bare = Arr.reduce([snapshot(pc, [asking]), lostVm("no-collie")], EMPTY_FLOCK, applyItem);
  expect([...bare.lost.keys()]).toEqual(["p-vm"]);
  const installed = applyItem(bare, snapshot(vm, [working]));
  expect([...installed.lost]).toEqual([]);
  expect([...installed.machines.keys()]).toEqual(["inst-pc", "inst-vm"]);
  const merged = applyItem(bare, {
    _tag: "Merged",
    machine: { profile: "p-vm", name: "vm-mk" },
  });
  expect([...merged.lost]).toEqual([]);
  expect([...merged.machines.keys()]).toEqual(["inst-pc"]);
});

const built: (machine: Machine, build: string, development: string) => MachineMessage = (
  machine,
  build,
  development,
) => ({
  machine,
  message: {
    _tag: "Snapshot",
    installation: machine.installation,
    build,
    development,
    protocol: 1,
    herds: [],
    tasks: [],
    seq: 0,
  },
});
const routed: (machine: Machine) => FlockItem = (machine) => ({
  _tag: "Routed",
  machine: { profile: machine.profile, name: machine.name, target: machine.target },
});

const linked: (fields: Partial<typeof PeerView.Encoded>) => FlockItem = (fields) => ({
  _tag: "Linked",
  machine: { profile: vm.profile, name: vm.name, target: vm.target },
  link: flow(
    Schema.decodeResult(PeerView),
    Result.getOrThrow,
  )({
    installation: vm.installation,
    name: vm.name,
    dials: "out",
    url: "wss://vm-mk:4100",
    state: "live",
    since: null,
    failure: null,
    ...fields,
  }),
});

test("a Machine's row says which way its paired link goes, and why not direct", () => {
  const rowWith = (...items: ReadonlyArray<FlockItem>) =>
    machineRows(Arr.reduce([routed(vm), snapshot(vm, []), ...items], EMPTY_FLOCK, applyItem))[0];
  const refused = "wss://vm-mk:4100 refused the connection";
  expect(rowWith(linked({ transport: "ssh", direct: refused }))).toMatchObject({
    transport: "ssh",
    transportReason: refused,
    reason: null,
  });
  expect(rowWith(linked({ transport: "direct" }))).toMatchObject({
    transport: "direct",
    transportReason: null,
  });
  expect(rowWith(linked({ state: "away", transport: "ssh", direct: refused }))).toMatchObject({
    transport: null,
    transportReason: null,
  });
  expect(rowWith(linked({}))).toMatchObject({ transport: null, transportReason: null });
  expect(rowWith()).toMatchObject({ transport: null, transportReason: null });
  expect(routeSaid({ route: "link", transport: "ssh" })).toBe("Paired link · over SSH");
  expect(routeSaid({ route: "link", transport: "direct" })).toBe("Paired link · direct");
  expect(routeSaid({ route: "link", transport: null })).toBe("Paired link");
  expect(routeSaid({ route: "ssh", transport: null })).toBe("SSH");
  expect(
    rowWith(linked({ state: "away", direct: refused, waits: "ssh_connection" })),
  ).toMatchObject({
    transport: null,
    reason: "Its link waits on an SSH connection, which Desktop opens when it next connects.",
  });
});

test("the chat reads each Machine the window shows: a live one's board and protocol, or what stands in its way", () => {
  const old = { ...vm, installation: "inst-old" };
  const savedOld: FlockItem = { _tag: "Saved", machine: old, herds: [], tasks: [working], at: 7 };
  const boards = (items: ReadonlyArray<FlockItem>, since = new Map<string, number>()) =>
    Arr.map(chatBoards(Arr.reduce(items, EMPTY_FLOCK, applyItem), since), ({ name, board }) => [
      name,
      board,
    ]);
  expect(boards([routed(pc), snapshot(pc, [asking]), routed(vm), lostVm("unreachable")])).toEqual([
    [
      "mk-pc",
      { _tag: "Live", herds: [{ id: "default" }], tasks: [asking], protocol: 1, files: false },
    ],
    ["vm-mk", { _tag: "Lost", state: "unreachable", reason: "ssh: connection refused" }],
  ]);
  expect(boards([routed(vm)], new Map([["p-vm", 1000]]))).toEqual([
    ["vm-mk", { _tag: "Connecting", since: 1000 }],
  ]);
  expect(boards([routed(vm), savedOld], new Map([["p-vm", 1000]]))).toEqual([
    ["vm-mk", { _tag: "Connecting", since: 1000 }],
  ]);
  expect(Arr.map(boards([routed(vm), snapshot(vm, []), savedOld]), ([, board]) => board)).toEqual([
    { _tag: "Live", herds: [{ id: "default" }], tasks: [], protocol: 1, files: false },
    { _tag: "Saved", at: 7 },
  ]);
});

test("a saved board and the live Machine its route now reaches are named apart, whichever came first", () => {
  const old = { ...vm, installation: "inst-old" };
  const savedOld: FlockItem = { _tag: "Saved", machine: old, herds: [], tasks: [working], at: 7 };
  for (const items of [
    [savedOld, routed(vm), snapshot(vm, [])],
    [routed(vm), snapshot(vm, []), savedOld],
  ]) {
    const named = Arr.map(
      chatBoards(Arr.reduce(items, EMPTY_FLOCK, applyItem), new Map()),
      ({ name, board }) => [name, board._tag],
    );
    expect(
      Arr.sortWith(
        named,
        (value) => value,
        (a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0),
      ),
    ).toEqual([
      ["vm-mk (mk@vm-mk.cegohost.dk)", "Live"],
      ["vm-mk (mk@vm-mk.cegohost.dk, saved)", "Saved"],
    ]);
  }
});

test("a Machine with no live board is said with why, in its route's words where it was lost", () => {
  expect(unreadBecause("vm-mk", { _tag: "Connecting", since: 1000 }, 91_000)).toBe(
    "vm-mk is still connecting; Desktop has waited 1 min 30 s for its first board",
  );
  expect(unreadBecause("vm-mk", { _tag: "Connecting", since: null }, 91_000)).toBe(
    "vm-mk is still connecting; Desktop has had no board from it yet",
  );
  expect(
    unreadBecause(
      "vm-mk",
      { _tag: "Lost", state: "unreachable", reason: "ssh: connection refused." },
      0,
    ),
  ).toBe("vm-mk is out of reach: ssh: connection refused");
  expect(
    unreadBecause("vm-mk", { _tag: "Lost", state: "update-desktop", reason: "too new" }, 0),
  ).toBe("vm-mk needs a newer Desktop: too new");
  expect(unreadBecause("vm-mk", { _tag: "Saved", at: epochMs("2026-10-07T12:00:00Z") }, 0)).toBe(
    "vm-mk is only a board Desktop saved at 2026-10-07T12:00:00.000Z, with no live host since",
  );
});

test("a Machine's build is kept from its Snapshot, and a saved board's stands in until it is live", () => {
  const saved: FlockItem = {
    _tag: "Saved",
    machine: vm,
    herds: [],
    tasks: [],
    build: "0.34.0",
    development: null,
    at: 7,
  };
  const rowOf = (items: ReadonlyArray<FlockItem>) =>
    Option.getOrUndefined(
      Arr.findFirst(
        machineRows(Arr.reduce(items, EMPTY_FLOCK, applyItem)),
        ({ profile }) => profile === vm.profile,
      ),
    );
  expect(rowOf([routed(vm)])).toMatchObject({ build: null, development: null });
  expect(rowOf([routed(vm), saved])).toMatchObject({ build: "0.34.0", development: null });
  expect(rowOf([routed(vm), saved, built(vm, "0.35.0+abc1234", "0.35.0+abc1234")])).toMatchObject({
    state: "live",
    build: "0.35.0+abc1234",
    development: "0.35.0+abc1234",
  });
});

const row: (over?: Partial<MachineRow>) => MachineRow = (over = {}) => ({
  profile: "p-vm",
  name: "vm-mk",
  target: "mk@vm-mk",
  route: null,
  state: "live",
  onboarded: null,
  build: "0.35.0",
  development: null,
  settings: null,
  definitions: null,
  credentials: {},
  reason: null,
  transport: null,
  transportReason: null,
  ...over,
});
const doctored = (ready: boolean) => ({
  steps: ready
    ? []
    : [{ step: "helle", title: "Helle", status: "failed" as const, command: "collie onboard" }],
  asked: null,
  ready,
  reason: null,
  at: 1,
});
const DESKTOP = { version: "0.35.0", credentials: ["gitlab", "helle"] as const };

test("a live Machine on Desktop's release, doctored onboarded, is in sync", () => {
  expect(inSync(row({ onboarded: doctored(true) }), DESKTOP)).toEqual({
    state: "in-sync",
    behind: [],
  });
});

test("an older release is behind on its version, saying both", () => {
  expect(inSync(row({ build: "0.34.0" }), DESKTOP)).toEqual({
    state: "behind",
    behind: [{ part: "version", said: "Runs Collie 0.34.0; Desktop is 0.35.0", steps: [] }],
  });
  expect(inSync(row({ build: "0.9.0" }), { ...DESKTOP, version: "0.10.0" }).state).toBe("behind");
  expect(inSync(row({ build: "0.36.0" }), DESKTOP).state).toBe("in-sync");
});

test("a development checkout, or a Desktop that isn't a release, is never behind on its version", () => {
  expect(
    inSync(row({ build: "0.34.0+abc1234", development: "0.34.0+abc1234" }), DESKTOP).state,
  ).toBe("in-sync");
  expect(inSync(row({ build: "0.34.0" }), { ...DESKTOP, version: "0.35.0+def5678" }).state).toBe(
    "in-sync",
  );
});

test("a Machine doctor doesn't find onboarded is behind on onboarding, with its steps; one not yet doctored isn't", () => {
  const verdict = inSync(row({ onboarded: doctored(false) }), DESKTOP);
  expect(verdict.state).toBe("behind");
  expect(verdict.behind).toEqual([
    expect.objectContaining({ part: "onboarding", steps: doctored(false).steps }),
  ]);
  expect(inSync(row({ onboarded: null }), DESKTOP).state).toBe("in-sync");
});

test("a Machine not live is its state, and one connecting has no verdict", () => {
  for (const state of ["unreachable", "sso", "no-collie", "update-desktop"] as const) {
    expect(inSync(row({ state, build: "0.30.0" }), DESKTOP)).toEqual({ state, behind: [] });
  }
  expect(inSync(row({ state: "connecting" }), DESKTOP)).toEqual({
    state: "connecting",
    behind: [],
  });
});

test("the Flock's summary names Desktop's version, or each Machine that lags and how", () => {
  const level = flockInSync(
    [row({ name: "mk-pc" }), row({ state: "connecting", name: "vm-b" })],
    DESKTOP,
  );
  expect(level).toEqual({ said: "Every Machine is in sync with Desktop 0.35.0", count: 0 });
  const mixed = flockInSync(
    [
      row({ name: "mk-pc" }),
      row({ build: "0.34.0", onboarded: doctored(false) }),
      row({ name: "vm-c", state: "unreachable" }),
      row({ name: "vm-d", state: "connecting" }),
    ],
    DESKTOP,
  );
  expect(mixed).toEqual({
    said: "Not in sync with Desktop 0.35.0: vm-mk: behind on version and onboarding; vm-c: Out of reach",
    count: 2,
  });
});

test("a row says the Collie it runs, a development build's own, or that it isn't known yet", () => {
  expect(buildOf(row())).toBe("Collie 0.35.0");
  expect(buildOf(row({ development: "0.35.0+abc1234" }))).toBe("development build 0.35.0+abc1234");
  expect(buildOf(row({ build: null }))).toBe("Build not known yet");
});

test("Sync now is offered for what connecting redoes, and not for onboarding alone", () => {
  expect(syncable(inSync(row({ build: "0.34.0" }), DESKTOP))).toBe(true);
  expect(syncable(inSync(row({ settings: { failed: "host refused" } }), DESKTOP))).toBe(true);
  expect(syncable(inSync(row({ onboarded: doctored(false) }), DESKTOP))).toBe(false);
  expect(syncable(inSync(row(), DESKTOP))).toBe(false);
});

test("the Flock chat reads the summary, then why each lagging Machine is behind", () => {
  expect(
    flockInSyncSaid(
      [row({ name: "mk-pc" }), row({ settings: { failed: "host refused" } })],
      DESKTOP,
    ),
  ).toBe(
    "Not in sync with Desktop 0.35.0: vm-mk: behind on settings. vm-mk: Settings didn't sync: host refused",
  );
});

test("a Machine whose last settings sync failed is behind on settings, with why; one not yet synced isn't", () => {
  expect(inSync(row({ settings: { failed: "host refused" } }), DESKTOP)).toEqual({
    state: "behind",
    behind: [{ part: "settings", said: "Settings didn't sync: host refused", steps: [] }],
  });
  expect(inSync(row({ settings: { failed: null } }), DESKTOP).state).toBe("in-sync");
  expect(inSync(row({ settings: null }), DESKTOP).state).toBe("in-sync");
});

test("a Machine whose last definitions sync failed is behind on definitions, with why, and Sync now is offered", () => {
  const failed = inSync(row({ definitions: { failed: "Unknown request tag" } }), DESKTOP);
  expect(failed).toEqual({
    state: "behind",
    behind: [
      { part: "definitions", said: "Definitions didn't sync: Unknown request tag", steps: [] },
    ],
  });
  expect(syncable(failed)).toBe(true);
  expect(inSync(row({ definitions: { failed: null } }), DESKTOP).state).toBe("in-sync");
  expect(inSync(row({ definitions: null }), DESKTOP).state).toBe("in-sync");
});

test("a development checkout behind on definitions says it is updated by hand", () => {
  expect(
    inSync(
      row({
        development: "0.35.0+abc1234",
        definitions: { failed: "can't say; upgrade this Machine" },
      }),
      DESKTOP,
    ).behind,
  ).toEqual([
    {
      part: "definitions",
      said: "Definitions didn't sync: can't say; upgrade this Machine (a development checkout, updated by hand)",
      steps: [],
    },
  ]);
});

test("the Flock chat's In sync line names a Machine behind on definitions", () => {
  expect(flockInSyncSaid([row({ definitions: { failed: "host refused" } })], DESKTOP)).toBe(
    "Not in sync with Desktop 0.35.0: vm-mk: behind on definitions. vm-mk: Definitions didn't sync: host refused",
  );
});

test("a Machine lacking a credential Desktop holds is behind on it, naming it and why a give failed", () => {
  const holds = DESKTOP;
  const lacking = row({
    credentials: {
      gitlab: { given: false, failed: "glab: not found" },
      helle: { given: false, failed: null },
    },
  });
  expect(inSync(lacking, holds)).toEqual({
    state: "behind",
    behind: [
      { part: "credentials", said: "Lacks the GitLab token: glab: not found", steps: [] },
      { part: "credentials", said: "Lacks Helle's token", steps: [] },
    ],
  });
  expect(inSync(lacking, { ...DESKTOP, credentials: [] }).state).toBe("in-sync");
  expect(inSync(row({ credentials: { gitlab: { given: true, failed: null } } }), holds).state).toBe(
    "in-sync",
  );
  expect(inSync(row({ credentials: {} }), holds).state).toBe("in-sync");
});

test("the summary says which credentials Desktop has none of to give, and blames no Machine for them", () => {
  const rows = [row({ credentials: { gitlab: { given: false, failed: null } } })];
  expect(flockInSync(rows, { ...DESKTOP, credentials: ["helle"] })).toEqual({
    said: "Every Machine is in sync with Desktop 0.35.0. Desktop has no GitLab token to give",
    count: 0,
  });
  expect(flockInSync(rows, { ...DESKTOP, credentials: ["gitlab"] })).toEqual({
    said: "Not in sync with Desktop 0.35.0: vm-mk: behind on credentials. Desktop has no Helle token to give",
    count: 1,
  });
});

test("a Machine's settings sync and its credentials are kept on its row, and dropped with it", () => {
  const items: Array<FlockItem> = [
    routed(vm),
    { _tag: "Synced", part: "settings", machine: vm, failed: "host refused" },
    { _tag: "Synced", part: "definitions", machine: vm, failed: "no such operation" },
    { _tag: "Given", machine: vm, credential: "gitlab", given: false, failed: "nope" },
    { _tag: "Given", machine: vm, credential: "gitlab", given: true, failed: null },
  ];
  const flock = Arr.reduce(items, EMPTY_FLOCK, applyItem);
  expect(machineRows(flock)[0]).toMatchObject({
    settings: { failed: "host refused" },
    definitions: { failed: "no such operation" },
    credentials: { gitlab: { given: true, failed: null } },
  });
  const removed = applyItem(flock, {
    _tag: "Removed",
    machine: { profile: vm.profile, name: vm.name },
  });
  expect(removed.synced.size + removed.definitions.size + removed.given.size).toBe(0);
});

test("a Flock held across a new subscription drops each Machine its routes no longer name", () => {
  const held = Arr.reduce(
    [routed(pc), snapshot(pc, [asking]), routed(vm), snapshot(vm, [working])],
    EMPTY_FLOCK,
    applyItem,
  );
  const again = Arr.reduce(
    [{ _tag: "Routes", profiles: [pc.profile] } as const, routed(pc), snapshot(pc, [asking])],
    held,
    applyItem,
  );
  expect([...again.routes.keys()]).toEqual([pc.profile]);
  expect([...again.machines.keys()]).toEqual([pc.installation]);
});

test("Add Machine takes a Machine only once its SSH target and label are filled", () => {
  expect(machineToAdd({ target: " mk@vm ", label: "vm " })).toEqual({
    target: "mk@vm",
    label: "vm",
  });
  for (const blank of ["target", "label"] as const) {
    expect(machineToAdd({ target: "mk@vm", label: "vm", [blank]: "  " })).toBeNull();
  }
});

const none: BoardState = { selected: null, page: null };
const picked: BoardState = { selected: "pc:a", page: null };
const reading: BoardState = { selected: "pc:a", page: "pc:a" };
const card = (key: string, asOf = false) => ({ on: "card", card: key, asOf }) as const;
const control = { on: "control" } as const;
const background = { on: "background" } as const;

test("a click on a card selects it, again on it keeps it, and on another moves to that one", () => {
  expect(afterGesture(none, { kind: "click", landed: card("pc:a") })).toEqual(picked);
  expect(afterGesture(picked, { kind: "click", landed: card("pc:a") })).toEqual(picked);
  expect(afterGesture(picked, { kind: "click", landed: card("pc:b") })).toEqual({
    selected: "pc:b",
    page: null,
  });
});

test("a click on a card leaves an open record as it is", () => {
  expect(afterGesture(reading, { kind: "click", landed: card("pc:b") })).toEqual({
    selected: "pc:b",
    page: "pc:a",
  });
});

test("a click or double-click on a control does only what the control does", () => {
  for (const kind of ["click", "double-click"] as const) {
    expect(afterGesture(picked, { kind, landed: control })).toEqual(picked);
    expect(afterGesture(reading, { kind, landed: control })).toEqual(reading);
  }
});

test("a click or double-click on the background lets the card go, unless a page is open", () => {
  for (const kind of ["click", "double-click"] as const) {
    expect(afterGesture(picked, { kind, landed: background })).toEqual(none);
    expect(afterGesture(reading, { kind, landed: background })).toEqual(reading);
  }
});

test("opening an Unseen Run's record sends its Machine one seen, and opening any other record sends none", () => {
  const cards = new Map([
    ["inst-vm:t-unseen", { installation: "inst-vm", task: unseenDone }],
    ["inst-pc:t-seen", { installation: "inst-pc", task: seenDone }],
  ]);
  const cardOf = (key: string) => cards.get(key);
  const opening = (key: string, gesture: "double-click" | "name") => {
    const after = afterGesture(
      none,
      gesture === "name" ? { kind: "name", card: key } : { kind: gesture, landed: card(key) },
    );
    return seenOnOpening(none, after, cardOf);
  };
  const seen = [{ installation: "inst-vm", action: { _tag: "Seen" as const, runId: "r-u" } }];
  expect(opening("inst-vm:t-unseen", "double-click")).toEqual(seen);
  expect(opening("inst-vm:t-unseen", "name")).toEqual(seen);
  expect(opening("inst-pc:t-seen", "double-click")).toEqual([]);
  expect(opening("inst-pc:t-seen", "name")).toEqual([]);
  const selected = afterGesture(none, { kind: "click", landed: card("inst-vm:t-unseen") });
  expect(seenOnOpening(none, selected, cardOf)).toEqual([]);
  const open = { selected: "inst-vm:t-unseen", page: "inst-vm:t-unseen" };
  expect(seenOnOpening(open, open, cardOf)).toEqual([]);
});

test("Acknowledge is an Unseen card's own action, and sends its Machine one seen", () => {
  expect(primaryAction(unseenDone)).toEqual({ kind: "acknowledge" });
  expect(primaryAction(seenDone)).toBeNull();
  expect(seenBy({ installation: "inst-vm", task: unseenDone })).toEqual([
    { installation: "inst-vm", action: { _tag: "Seen", runId: "r-u" } },
  ]);
  expect(seenBy({ installation: "inst-pc", task: seenDone })).toEqual([]);
});

test("a double-click on a card selects it and opens its record", () => {
  expect(afterGesture(none, { kind: "double-click", landed: card("pc:a") })).toEqual(reading);
});

test("a double-click on a card shown as of selects it and opens nothing", () => {
  expect(afterGesture(none, { kind: "double-click", landed: card("pc:a", true) })).toEqual(picked);
});

test("pressing a card's name selects it and opens its record", () => {
  expect(afterGesture({ selected: "pc:b", page: null }, { kind: "name", card: "pc:a" })).toEqual(
    reading,
  );
});

test("closing the record keeps the card selected", () => {
  expect(afterGesture(reading, { kind: "close" })).toEqual(picked);
});

test("Escape with an overlay open or while typing is theirs", () => {
  for (const state of [none, picked, reading]) {
    expect(afterGesture(state, { kind: "escape", overlay: true, typing: false })).toEqual(state);
    expect(afterGesture(state, { kind: "escape", overlay: false, typing: true })).toEqual(state);
  }
});

test("Escape closes an open page and keeps the card selected", () => {
  expect(afterGesture(reading, { kind: "escape", overlay: false, typing: false })).toEqual(picked);
  expect(
    afterGesture(
      { ...picked, page: "settings" },
      { kind: "escape", overlay: false, typing: false },
    ),
  ).toEqual(picked);
});

test("Escape on the board lets the selected card go", () => {
  expect(afterGesture(picked, { kind: "escape", overlay: false, typing: false })).toEqual(none);
});

test("a record's Agents section is one row per agent, in launch order, saying what it ran on", () => {
  expect(
    agentRows([
      {
        operation: "build",
        agent: "r1-build-r1",
        harness: "claude",
        model: "opus",
        effort: "medium",
        from: null,
        why: null,
        at: null,
      },
      {
        operation: "review",
        agent: "r1-review-r1",
        harness: "codex",
        model: null,
        effort: null,
        from: { harness: "claude", model: "opus", effort: "xhigh" },
        why: "session 100%, resets 15:45",
        at: null,
      },
      {
        operation: "build",
        agent: "r1-build-r2",
        harness: "claude",
        model: "opus",
        effort: "medium",
        from: null,
        why: null,
        at: null,
      },
    ]),
  ).toEqual([
    { key: "0:r1-build-r1", operation: "build", ranOn: "claude/opus medium", agent: "r1-build-r1" },
    {
      key: "1:r1-review-r1",
      operation: "review",
      ranOn: "codex/default (fell back from claude/opus xhigh: session 100%, resets 15:45)",
      agent: "r1-review-r1",
    },
    { key: "2:r1-build-r2", operation: "build", ranOn: "claude/opus medium", agent: "r1-build-r2" },
  ]);
});

test("a record says its Machine is not live in the board's words, and nothing once it is", () => {
  const live = snapshot(vm, [working]);
  expect(notLiveOf(applyItem(EMPTY_FLOCK, live), vm.installation)).toBeNull();
  const dropped = Arr.reduce([live, lostVm("unreachable")], EMPTY_FLOCK, applyItem);
  expect(notLiveOf(dropped, vm.installation)).toEqual({
    icon: "i-lucide-unplug",
    title: "vm-mk is out of reach",
    reason: "ssh: connection refused",
  });
  const saved = applyItem(EMPTY_FLOCK, {
    _tag: "Saved",
    machine: vm,
    herds: [{ id: "default" }],
    tasks: [working],
    at: 7,
  });
  expect(notLiveOf(saved, vm.installation)?.title).toBe("vm-mk is reconnecting");
  expect(notLiveOf(applyItem(dropped, live), vm.installation)).toBeNull();
  const reopened = applyItem(applyItem(EMPTY_FLOCK, live), {
    _tag: "Reconnecting",
    machine: vm,
    at: 9,
  });
  expect(notLiveOf(reopened, vm.installation)?.title).toBe("vm-mk is reconnecting");
  expect(reopened.machines.get(vm.installation)?.tasks.size).toBe(1);
  expect(notLiveOf(applyItem(reopened, live), vm.installation)).toBeNull();
});

test.each<[string, Column]>([
  ["summary", "reading"],
  ["plan", "reading"],
  ["review", "reading"],
  ["facts", "reading"],
  ["mr", "reading"],
  ["settings", "wide"],
  ["machines", "reading"],
  ["workflows", "full"],
  ["evidence", "wide"],
  ["log", "wide"],
  ["diff", "full"],
  ["terminal", "full"],
  ["a tab not yet known", "reading"],
])("%s is laid out %s", (tab, width) => {
  expect(columnOf(tab)).toBe(width);
});

test("a card of two merge requests has a line and an Open for each, and one from an older host its single one", () => {
  const app = taskMr("spilnu/app", 12, { ready: true, head: "aaaaaaaabbbb" });
  const api = taskMr("spilnu/api", 7, { waitsOn: [app.id] });
  expect(cardMrs(task({ mr: app.mr, mrs: [app, api] }))).toEqual([
    {
      id: "gitlab.cego.dk/spilnu/app!12",
      line: "app!12 · open, ready to release at aaaaaaaa",
      open: {
        label: "Open MR app!12",
        url: "https://gitlab.cego.dk/spilnu/app/-/merge_requests/12",
      },
    },
    {
      id: "gitlab.cego.dk/spilnu/api!7",
      line: "api!7 · open, not ready to release, waits on app!12",
      open: { label: "Open MR api!7", url: "https://gitlab.cego.dk/spilnu/api/-/merge_requests/7" },
    },
  ]);
  expect(cardMrs(task({ mr: app.mr, mrState: "open" }))).toEqual([
    {
      id: "gitlab.cego.dk/spilnu/app!12",
      line: "app!12 · open, not ready to release",
      open: {
        label: "Open merge request",
        url: "https://gitlab.cego.dk/spilnu/app/-/merge_requests/12",
      },
    },
  ]);
  expect(cardMrs(task())).toEqual([]);
});

type FrontDoor = RpcGroup.Rpcs<typeof FrontDoorRpcs>;

const HostAct = RpcGroup.make(
  // WARNING: the group's own `act`, which its map types as any of its Rpcs.
  FrontDoorRpcs.requests.get("act") as Extract<FrontDoor, { readonly _tag: "act" }>,
);

const TASK_CHAT = {
  terminal: "t1-chat",
  harness: "claude",
  model: "opus",
  attach: "hc attach t1-chat",
};

type DesktopClient = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof DesktopRpcs>,
  RpcClientError.RpcClientError
>;

const hostAsked = <A, E>(
  answer: Effect.Effect<ReadonlyArray<ActionResult>, HostRefused>,
  ask: (client: DesktopClient) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const asked: Array<unknown> = [];
    let toClient: (response: RpcMessage.FromServer<FrontDoor>) => Effect.Effect<void> = () =>
      Effect.void;
    const host = yield* RpcServer.makeNoSerialization(HostAct, {
      onFromServer: (response) => toClient(response),
    }).pipe(
      Effect.provide(
        HostAct.toLayer({ act: (payload) => Effect.suspend(() => (asked.push(payload), answer)) }),
      ),
    );
    const door = yield* RpcClient.makeNoSerialization(FrontDoorRpcs, {
      supportsAck: true,
      onFromClient: ({ message }) => host.write(0, message),
    });
    toClient = door.write;
    const doors = new DoorMap<Reached>();
    doors.set("i-vm", { machine: { profile: "vm", name: "vm-mk" }, desktop: door.client });
    const { view, main } = channels();
    yield* Layer.build(
      servedOver(DesktopRpcs, main).pipe(
        Layer.provide(
          DesktopRpcs.toLayer({
            ...notAsked,
            taskChat: taskChatOver(doors, Effect.succeed("rq-1")),
            createTask: createTaskOver(doors, Effect.succeed("rq-1")),
            taskStart: taskStartOver(doors, Effect.succeed("rq-1")),
          }),
        ),
      ),
    );
    const said = yield* Effect.gen(function* () {
      const client = yield* RpcClient.make(DesktopRpcs);
      return yield* ask(client).pipe(Effect.result);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.effect(RpcClient.Protocol, clientProtocol(view))),
      Effect.timeout("2 seconds"),
    );
    return { said, asked };
  }).pipe(Effect.scoped);

const taskChatAsked = (
  answer: Effect.Effect<ReadonlyArray<ActionResult>, HostRefused>,
  more: { readonly workspace?: string; readonly text?: string } = {},
) => hostAsked(answer, (client) => client.taskChat({ installation: "i-vm", task: "t1", ...more }));

const createTaskAsked = (answer: Effect.Effect<ReadonlyArray<ActionResult>, HostRefused>) =>
  hostAsked(answer, (client) =>
    client.createTask({ installation: "i-vm", instruction: "Plan the refunds rework" }),
  );

const taskStartAsked = (answer: Effect.Effect<ReadonlyArray<ActionResult>, HostRefused>) =>
  hostAsked(answer, (client) =>
    client.taskStart({ installation: "i-vm", task: "t1", revision: 3, workflow: "implement" }),
  );

test("Desktop's taskStart call hands the revision over and names the Run it started", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { said, asked } = yield* taskStartAsked(
        Effect.succeed([
          {
            kind: "task_start",
            state: "applied",
            note: "started run-9 from spec revision 3",
            task: "t1",
            run: "run-9",
          },
        ]),
      );
      expect(said).toEqual(Result.succeed({ _tag: "Started", run: "run-9" }));
      expect(asked).toEqual([
        {
          actions: [{ kind: "task_start", task: "t1", revision: 3, workflow: "implement" }],
          request: "rq-1",
        },
      ]);
    }),
  ));

test("Desktop's taskStart call answers not offered when the host takes no task_start", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reason =
        'invalid_input: actions[0] has kind "task_start", which is not a kind Collie takes';
      const { said } = yield* taskStartAsked(Effect.fail(new HostRefused({ reason })));
      expect(said).toEqual(Result.succeed({ _tag: "NotOffered" }));
    }),
  ));

test("Desktop's taskStart call says a stale revision in the host's words", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const note = "Task t1's spec is at revision 4, not 3: read revision 4 and hand that over";
      const { said } = yield* taskStartAsked(
        Effect.succeed([{ kind: "task_start", state: "failed", note, task: "t1" }]),
      );
      expect(Result.isFailure(said) && said.failure.reason).toBe(note);
    }),
  ));

test("Desktop's createTask call queues the goal and names the Task it made", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { said, asked } = yield* createTaskAsked(
        Effect.succeed([{ kind: "create_task", state: "applied", note: "t-new", task: "t-new" }]),
      );
      expect(said).toEqual(Result.succeed({ task: "t-new" }));
      expect(asked).toEqual([
        {
          actions: [{ kind: "create_task", instruction: "Plan the refunds rework" }],
          request: "rq-1",
        },
      ]);
    }),
  ));

test("Desktop's createTask call says a host older than queued Tasks is too old to queue one", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reason =
        'invalid_input: actions[0] has kind "create_task", which is not a kind Collie takes';
      const { said } = yield* createTaskAsked(Effect.fail(new HostRefused({ reason })));
      expect(Result.isFailure(said) && said.failure.reason).toBe(
        "vm-mk's Collie is older than this Desktop: it cannot queue a Task. Update Collie on vm-mk, then ask again.",
      );
    }),
  ));

test("Desktop's taskChat call gives the terminal its host's task_chat named", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { said, asked } = yield* taskChatAsked(
        Effect.succeed([{ kind: "task_chat", state: "applied", note: "", chat: TASK_CHAT }]),
      );
      expect(said).toEqual(Result.succeed({ _tag: "Opened", chat: TASK_CHAT }));
      expect(asked).toEqual([{ actions: [{ kind: "task_chat", task: "t1" }], request: "rq-1" }]);
    }),
  ));

test("Desktop's taskChat call answers not offered when the host takes no task_chat", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reason =
        'invalid_input: actions[0] has kind "task_chat", which is not a kind Collie takes';
      const { said } = yield* taskChatAsked(Effect.fail(new HostRefused({ reason })));
      expect(said).toEqual(Result.succeed({ _tag: "NotOffered" }));
    }),
  ));

test("Desktop's taskChat call carries the workspace a New Task names and gives the terminal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { said, asked } = yield* taskChatAsked(
        Effect.succeed([{ kind: "task_chat", state: "applied", note: "", chat: TASK_CHAT }]),
        { workspace: "projects-root" },
      );
      expect(said).toEqual(Result.succeed({ _tag: "Opened", chat: TASK_CHAT }));
      expect(asked).toEqual([
        {
          actions: [{ kind: "task_chat", task: "t1", workspace: "projects-root" }],
          request: "rq-1",
        },
      ]);
    }),
  ));

test("Desktop's taskChat call answers not offered when the host refuses the workspace", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reason =
        'invalid_input: actions[0] (kind "task_chat"): Expected no excess property at ["workspace"]';
      const { said } = yield* taskChatAsked(Effect.fail(new HostRefused({ reason })), {
        workspace: "collie",
      });
      expect(said).toEqual(Result.succeed({ _tag: "NotOffered" }));
    }),
  ));

test("Desktop's taskChat call carries plan comments as the text for the Task chat", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const text = "2 review comments from the human in Desktop.";
      const { said, asked } = yield* taskChatAsked(
        Effect.succeed([{ kind: "task_chat", state: "applied", note: "", chat: TASK_CHAT }]),
        { text },
      );
      expect(said).toEqual(Result.succeed({ _tag: "Opened", chat: TASK_CHAT }));
      expect(asked).toEqual([
        { actions: [{ kind: "task_chat", task: "t1", text }], request: "rq-1" },
      ]);
    }),
  ));

test("Desktop's taskChat call answers not offered when the host refuses the text", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reason =
        'invalid_input: actions[0] (kind "task_chat"): Expected no excess property at ["text"]';
      const { said } = yield* taskChatAsked(Effect.fail(new HostRefused({ reason })), {
        text: "Revise ticket 02.",
      });
      expect(said).toEqual(Result.succeed({ _tag: "NotOffered" }));
    }),
  ));

test("Desktop's taskChat call says any other refusal as the host's error", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reason = 'invalid_input: No Task "t9" here; `collie task list` names them.';
      const { said } = yield* taskChatAsked(Effect.fail(new HostRefused({ reason })));
      expect(Result.isFailure(said) && said.failure.reason).toBe(reason);
    }),
  ));
