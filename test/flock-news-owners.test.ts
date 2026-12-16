import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Queue, Stream } from "effect";
import { Scope } from "effect";
import type { Path } from "effect";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import { TestClock } from "effect/testing";
import { platformLayer } from "../src/platform";
import { PROTOCOL } from "../src/board-model";
import type { NewsBatch, Significance } from "../src/board-model";
import { openFlockChat } from "../desktop/src/bun/chat";
import type { FlockConversation } from "../desktop/src/bun/chat";
import type { AguiEvent } from "../desktop/src/shared/agui";
import type { ChatDriver, DriverContext } from "../desktop/src/bun/driver";
import { heldChats, projectChatsHeard } from "../desktop/src/bun/flock-tools";
import type { ChatDoor, ChatMachine } from "../desktop/src/bun/flock-tools";
import { offerOf, opensOn } from "../desktop/src/bun/chat-choices";
import type { DesktopSettings } from "../desktop/src/shared/flock";
import type { ChatScope } from "../desktop/src/shared/chat-view";
import { DESKTOP_SAID } from "../desktop/src/shared/chat-view";
import { NO_FLOCK_SETTINGS } from "../desktop/src/shared/flock-settings";
import { isString } from "../src/schema";
import { task } from "./support/task";

type Item = (typeof NewsBatch.Type)["items"][number];

const PAYMENTS = { installation: "inst-a", id: "project-1" };
const ARCHIVED = { installation: "inst-a", id: "project-old" };
const ELSEWHERE = { installation: "inst-b", id: "project-gone" };
const TIRED = { installation: "inst-a", id: "project-tired" };
const LEDGER = { installation: "inst-a", id: "project-2" };
const REFUNDS: ChatScope = { installation: "inst-a", id: "t-1", kind: "task" };

const managerFace = (paused: boolean) => ({
  terminal: "collie-manager-project-1",
  harness: "claude",
  model: "opus",
  effort: "high",
  state: "asleep" as const,
  overridden: false,
  held: 0,
  paused,
});

const item: (
  key: string,
  significance: Significance,
  project?: { readonly installation: string; readonly id: string },
) => Item = (key, significance, project) => ({
  key,
  run: Str.split(key, ":")[0] ?? key,
  text: `${key} happened.`,
  at: "2026-12-10T00:00:00Z",
  significance,
  ...(project !== undefined && { project }),
});

interface Offered {
  readonly conversation: string;
  readonly text: string;
  readonly noticed: string | undefined;
}

const driver = (context: DriverContext, opened: Array<string>, offered: Array<Offered>) => {
  const made: ChatDriver = {
    installed: true,
    open: (id) =>
      Effect.gen(function* () {
        opened.push(context.flock.conversation);
        const events = yield* Queue.unbounded<AguiEvent>();
        return {
          conversation: () => id,
          offer: (content) =>
            Effect.suspend(() => {
              offered.push({
                conversation: context.flock.conversation,
                text: isString(content) ? content : "",
                noticed: context.noticed(),
              });
              return Queue.offerAll(events, [
                { type: "RUN_STARTED", threadId: id, runId: id },
                { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "Noted." },
                { type: "RUN_FINISHED", threadId: id, runId: id },
              ]);
            }).pipe(Effect.asVoid),
          events: Stream.fromQueue(events),
          interrupt: Effect.void,
          close: Effect.void,
          lastTurn: () => undefined,
          limited: () => false,
        };
      }),
    transcript: () => Effect.succeed([]),
    earlier: () => Effect.succeed([]),
    transcriptPath: () => Effect.succeed(null),
  };
  return made;
};

const machine: (
  name: string,
  installation: string,
  items: Array<Item>,
  tasks: Array<ReturnType<typeof task>>,
) => ChatMachine = (name, installation, items, tasks) => {
  const read = new Map<string, Set<string>>();
  const door: Partial<ChatDoor> = {
    declare: () => Effect.void,
    news: ({ conversation, as, keys }) =>
      Effect.sync(() => {
        const seen = read.get(conversation) ?? new Set<string>();
        read.set(conversation, seen);
        if (as === "read") {
          for (const key of keys ?? []) {
            seen.add(key);
          }
        }
        return { items: Arr.filter(items, ({ key }) => !seen.has(key)), omitted: 0 };
      }),
    read: () => Effect.succeed("0 open commitments.\n- complete: true"),
    projectAbout: ({ project }) =>
      Effect.succeed({ project, name: project, archived: false, proposals: [] }),
  };
  // WARNING: these chats reach a Machine only through declare, news, a Project's handover and its description.
  return {
    name,
    installation,
    door: door as ChatDoor,
    board: { _tag: "Live", herds: [{ id: "h1" }], tasks, protocol: PROTOCOL, files: false },
  };
};

const eventually = (check: () => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 200 && !check(); tries++) {
      yield* TestClock.withLive(Effect.sleep("10 millis"));
    }
    expect(check()).toBe(true);
  });

const settled = TestClock.withLive(Effect.sleep("100 millis"));

const flockOf = <A, E>(
  opts: {
    readonly vm: Array<Item>;
    readonly pc: Array<Item>;
    readonly proactive?: boolean;
    readonly manager?: "listening" | "paused";
  },
  body: (chats: {
    readonly flock: FlockConversation;
    readonly payments: FlockConversation;
    readonly ledger: FlockConversation;
    readonly refunds: FlockConversation;
    readonly opened: Array<string>;
    readonly offered: Array<Offered>;
  }) => Effect.Effect<
    A,
    E,
    SecureRandom.SecureRandom | FileSystem.FileSystem | Path.Path | Scope.Scope
  >,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "flock-news-owners-" });
      const settings: DesktopSettings = { proactive: opts.proactive ?? true };
      const opened: Array<string> = [];
      const offered: Array<Offered> = [];
      const machines = [
        machine("vm-mk", "inst-a", opts.vm, [
          task({ id: "t-1", run: "r-1", runs: ["r-1"], name: "Fix refunds", projectId: PAYMENTS }),
          task({ id: "t-2", run: "r-2", runs: ["r-0", "r-2"], name: "Retire the old ledger" }),
          task({
            id: "t-3",
            run: "r-3",
            runs: ["r-3"],
            name: "Close the books",
            projectId: LEDGER,
          }),
        ]),
        machine("mk-pc", "inst-b", opts.pc, [
          task({ id: "t-9", run: "r-9", runs: ["r-9"], name: "Tune CI" }),
          task({ id: "t-8", run: "r-8", runs: ["r-8"], name: "Move the docs" }),
        ]),
      ];
      const options = {
        drivers: (context: DriverContext) => ({ claude: driver(context, opened, offered) }),
        dir,
        conversation: "flock@mk-pc",
        machines: () => machines,
        projects: () => [
          {
            ...PAYMENTS,
            archived: false,
            ...(opts.manager !== undefined && {
              manager: managerFace(opts.manager === "paused"),
            }),
          },
          { ...LEDGER, archived: false },
          { ...ARCHIVED, archived: true },
          { ...TIRED, archived: false, outOfUsage: { until: "2026-12-10T18:00:00Z" } },
        ],
        proactive: () => settings.proactive !== false,
        machineRule: () => undefined,
        setMachineRule: () => Effect.void,
        standingDirection: () => undefined,
        setStandingDirection: () => Effect.succeed(null),
        inSync: () => Effect.succeed(""),
        choice: () => opensOn(settings, NO_FLOCK_SETTINGS, Effect.succeed({})),
        offered: (harness: string) =>
          offerOf(harness, settings, NO_FLOCK_SETTINGS, Effect.succeed({})),
        retold: Stream.empty,
        chatHarness: () => ({ harness: "claude", model: undefined, effort: undefined }),
        setChatHarness: () => Effect.succeed(null),
      };
      const flock = yield* openFlockChat(options);
      const payments = yield* openFlockChat({
        ...options,
        scope: PAYMENTS,
        projectName: () => "Payments",
      });
      const refunds = yield* openFlockChat({
        ...options,
        scope: REFUNDS,
        focus: () => Effect.undefined,
      });
      const ledger = yield* openFlockChat({
        ...options,
        scope: LEDGER,
        projectName: () => "Ledger",
      });
      return yield* body({ flock, payments, ledger, refunds, opened, offered });
    }).pipe(Effect.scoped, Effect.provide([platformLayer, TestClock.layer()])),
  );

const FLOCK = "flock@mk-pc";
const IN_PAYMENTS = "flock@mk-pc/inst-a:project-1";
const IN_REFUNDS = "flock@mk-pc/task:inst-a:t-1";

const desktopTurns = (offered: ReadonlyArray<Offered>, conversation: string) =>
  Arr.filter(
    offered,
    (one) => one.conversation === conversation && pipe(one.text, Str.startsWith(DESKTOP_SAID)),
  );

test("a decision a Project owns starts a turn in that Project's chat, never shown, and not in the Flock's", () =>
  flockOf({ vm: [item("r-1:asking", "decision", PAYMENTS)], pc: [] }, ({ opened, offered }) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("3 seconds");
      yield* eventually(() => desktopTurns(offered, IN_PAYMENTS).length === 1);
      yield* settled;
      expect(desktopTurns(offered, IN_PAYMENTS)[0]!.text).toContain("r-1:asking happened.");
      expect(desktopTurns(offered, FLOCK)).toEqual([]);
      expect(opened).toEqual([IN_PAYMENTS]);
    }),
  ));

test("News no Project owns, an archived Project's and an unreachable Project's reach the Flock's chat, each saying why, and no Project's", () =>
  flockOf(
    {
      vm: [item("r-2:asking", "decision", ARCHIVED)],
      pc: [item("r-9:asking", "decision"), item("r-8:asking", "consequential", ELSEWHERE)],
    },
    ({ offered }) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("3 seconds");
        yield* eventually(() => desktopTurns(offered, FLOCK).length === 1);
        yield* settled;
        const said = desktopTurns(offered, FLOCK)[0]!.text;
        expect(said).toContain(
          'mk-pc:r-9: r-9:asking happened. (Task "Tune CI"; no Project owns it)',
        );
        expect(said).toContain(
          'vm-mk:r-2: [Project inst-a:project-old] r-2:asking happened. (Task "Retire the old ledger"; its Project is archived)',
        );
        expect(said).toContain(
          'mk-pc:r-8: [Project inst-b:project-gone] r-8:asking happened. (Task "Move the docs"; its Project is not reachable from here)',
        );
        expect(desktopTurns(offered, IN_PAYMENTS)).toEqual([]);
      }),
  ));

test("News of a Project whose Manager is out of usage reaches the Flock's chat while it is, saying until when", () =>
  flockOf({ vm: [item("r-2:asking", "decision", TIRED)], pc: [] }, ({ offered }) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("3 seconds");
      yield* eventually(() => desktopTurns(offered, FLOCK).length === 1);
      expect(desktopTurns(offered, FLOCK)[0]!.text).toContain(
        "its Manager is out of usage until 2026-12-10T18:00:00Z",
      );
    }),
  ));

test("a Project's chat is told each item's Machine and Task, and not why it came there", () =>
  flockOf({ vm: [item("r-1:asking", "decision", PAYMENTS)], pc: [] }, ({ offered }) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("3 seconds");
      yield* eventually(() => desktopTurns(offered, IN_PAYMENTS).length === 1);
      expect(desktopTurns(offered, IN_PAYMENTS)[0]!.text).toEndWith(
        '- [decision] vm-mk:r-1: [Project inst-a:project-1] r-1:asking happened. (Task "Fix refunds")',
      );
    }),
  ));

test("a routine item starts a turn while the last one ended under five minutes ago, and otherwise waits for the human's next", () => {
  const pc: Array<Item> = [];
  return flockOf({ vm: [], pc }, ({ flock, offered }) =>
    Effect.gen(function* () {
      yield* Stream.runDrain(flock.send("hello", null, false));
      yield* TestClock.adjust("3 minutes");
      pc.push(item("r-9:ended", "routine"));
      yield* TestClock.adjust("1 minute");
      yield* settled;
      yield* TestClock.adjust("3 seconds");
      yield* eventually(() => desktopTurns(offered, FLOCK).length === 1);
      expect(desktopTurns(offered, FLOCK)[0]!.text).toContain("r-9:ended happened.");

      yield* TestClock.adjust("5 minutes");
      pc.push(item("r-8:ended", "routine"));
      yield* TestClock.adjust("1 minute");
      yield* settled;
      yield* TestClock.adjust("3 seconds");
      yield* settled;
      expect(desktopTurns(offered, FLOCK)).toHaveLength(1);

      yield* Stream.runDrain(flock.send("anything new?", null, false));
      expect(offered.at(-1)!.noticed).toContain("r-8:ended happened.");
    }),
  );
});

test("with flock_chat.proactive off, neither a Project's chat nor the Flock's speaks first, and each hears its own on the human's next turn", () =>
  flockOf(
    {
      vm: [item("r-1:asking", "decision", PAYMENTS)],
      pc: [item("r-9:asking", "decision")],
      proactive: false,
    },
    ({ flock, payments, opened, offered }) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("3 seconds");
        yield* TestClock.adjust("2 minutes");
        yield* settled;
        expect(offered).toEqual([]);
        expect(opened).toEqual([]);

        yield* Stream.runDrain(payments.send("anything?", null, false));
        yield* Stream.runDrain(flock.send("anything?", null, false));
        const [inPayments, inFlock] = offered;
        expect(inPayments!.noticed).toContain("r-1:asking happened.");
        expect(inPayments!.noticed).not.toContain("r-9:asking");
        expect(inFlock!.noticed).toContain("r-9:asking happened.");
        expect(inFlock!.noticed).not.toContain("r-1:asking");
      }),
  ));

test("a Task's chat is handed no News", () =>
  flockOf(
    {
      vm: [item("r-1:asking", "decision", PAYMENTS), item("r-1:ended", "routine", PAYMENTS)],
      pc: [item("r-9:ended", "routine")],
      proactive: false,
    },
    ({ refunds, payments, offered }) =>
      Effect.gen(function* () {
        yield* Stream.runDrain(refunds.send("how is it going?", null, false));
        yield* Stream.runDrain(payments.send("and here?", null, false));
        expect(offered[0]).toEqual({
          conversation: IN_REFUNDS,
          text: "how is it going?",
          noticed: undefined,
        });
        expect(offered[1]!.noticed).toContain("r-1:ended happened.");
      }),
  ));

test("a Project's chat opened to listen starts no harness until its first turn, which carries its News", () =>
  flockOf(
    { vm: [item("r-1:ended", "routine", PAYMENTS)], pc: [] },
    ({ payments, opened, offered }) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("3 seconds");
        yield* TestClock.adjust("2 minutes");
        yield* settled;
        expect(opened).toEqual([]);
        yield* Stream.runDrain(payments.send("what happened?", null, false));
        expect(opened).toEqual([IN_PAYMENTS]);
        expect(offered.at(-1)!.noticed).toContain("r-1:ended happened.");
      }),
  ));

const IN_LEDGER = "flock@mk-pc/inst-a:project-2";

test("a Project whose host serves a listening Manager gets no Project chat turn and no Flock turn for its News, while a Project with none keeps its own", () =>
  flockOf(
    {
      vm: [item("r-1:asking", "decision", PAYMENTS), item("r-3:asking", "decision", LEDGER)],
      pc: [],
      manager: "listening",
    },
    ({ flock, payments, opened, offered }) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("3 seconds");
        yield* eventually(() => desktopTurns(offered, IN_LEDGER).length === 1);
        yield* TestClock.adjust("2 minutes");
        yield* settled;
        expect(desktopTurns(offered, IN_LEDGER)[0]!.text).toContain("r-3:asking happened.");
        expect(desktopTurns(offered, IN_PAYMENTS)).toEqual([]);
        expect(desktopTurns(offered, FLOCK)).toEqual([]);
        expect(opened).toEqual([IN_LEDGER]);

        yield* Stream.runDrain(payments.send("anything?", null, false));
        yield* Stream.runDrain(flock.send("anything?", null, false));
        expect(offered.at(-2)!.noticed).toBeUndefined();
        expect(offered.at(-1)!.noticed ?? "").not.toContain("r-1:asking");
      }),
  ));

test("a paused Manager's Project sends its News to the Flock's chat, saying why, and not to its Project chat", () =>
  flockOf(
    { vm: [item("r-1:asking", "decision", PAYMENTS)], pc: [], manager: "paused" },
    ({ opened, offered }) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("3 seconds");
        yield* eventually(() => desktopTurns(offered, FLOCK).length === 1);
        yield* settled;
        expect(desktopTurns(offered, FLOCK)[0]!.text).toContain(
          'vm-mk:r-1: [Project inst-a:project-1] r-1:asking happened. (Task "Fix refunds"; its Project\'s Manager is paused)',
        );
        expect(desktopTurns(offered, IN_PAYMENTS)).toEqual([]);
        expect(opened).toEqual([FLOCK]);
      }),
  ));

test("A Project chat opened before its host's Manager listened is closed once it listens, and a later use opens it again", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const opened: Array<string> = [];
        const closed: Array<string> = [];
        const chats = yield* heldChats(yield* Effect.scope, (asked, held) =>
          Effect.gen(function* () {
            opened.push(asked.id);
            yield* Effect.addFinalizer(() => Effect.sync(() => closed.push(asked.id)));
            return asked.id;
          }).pipe(Scope.provide(held)),
        );
        yield* chats.chatIn(PAYMENTS);
        yield* chats.chatIn(PAYMENTS);
        yield* chats.chatIn(REFUNDS);
        yield* chats.retire([{ ...PAYMENTS, manager: managerFace(true) }, LEDGER]);
        expect(closed).toEqual([]);
        yield* chats.retire([{ ...PAYMENTS, manager: managerFace(false) }, LEDGER]);
        expect(closed).toEqual([PAYMENTS.id]);
        yield* chats.chatIn(PAYMENTS);
        expect(opened).toEqual([PAYMENTS.id, REFUNDS.id, PAYMENTS.id]);
      }),
    ),
  ));

test("Desktop opens a Project chat to listen only for an unarchived Project whose host serves no Manager", () => {
  expect(
    projectChatsHeard([
      { ...PAYMENTS, archived: false, manager: managerFace(false) },
      { installation: "inst-a", id: "project-3", archived: false, manager: managerFace(true) },
      { ...LEDGER, archived: false },
      { ...ARCHIVED, archived: true },
    ]),
  ).toEqual([{ installation: LEDGER.installation, id: LEDGER.id }]);
});
