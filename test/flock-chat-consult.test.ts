import * as Str from "effect/String";
import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber, FileSystem, Option, Stream } from "effect";
import { TestClock } from "effect/testing";
import { callFlockTool } from "../desktop/src/bun/flock-tools";
import type { Seen } from "./flock-chat-turns.test-utils";
import {
  LEDGER_SAYS,
  asks,
  eventually,
  scopedPair,
  twoManagers,
} from "./flock-chat-turns.test-utils";

const nothingSeen = () => {
  const seen: Seen = {
    prompts: [],
    contents: [],
    context: [],
    refusals: [],
    interrupts: [],
    sessions: [],
    servers: [],
    efforts: [],
    transcripts: new Map(),
  };
  return seen;
};

test("a Manager whose chat closes mid-question is said not to have answered, while the others asked at once answer", () => {
  const seen = nothingSeen();
  const gate = Deferred.makeUnsafe<void>();
  const { claude, chats } = twoManagers(seen, gate);
  return scopedPair(claude, ({ flock, closePayments }) =>
    Effect.gen(function* () {
      yield* Stream.runDrain(flock.send("How are Payments and Ledger?", null, false));
      const asking = yield* callFlockTool(
        Option.getOrThrow(Arr.findFirst(chats, (chat) => chat.scope === undefined)),
        "collie_ask_managers",
        {
          projects: ["vm-mk:project-1", "vm-mk:project-2"],
          question: "Which of your Tasks is slow",
        },
      ).pipe(Effect.forkChild);
      yield* eventually(() => Arr.filter(seen.prompts, asks).length === 2);
      const closing = yield* Effect.forkChild(closePayments);
      yield* TestClock.withLive(Effect.sleep("50 millis"));
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(closing);
      const said = yield* Fiber.join(asking);
      expect(said).toContain(LEDGER_SAYS);
      expect(Str.split(said, "vm-mk:project-2")[0]).toContain(
        "## vm-mk:project-1\nIts Manager did not answer: ",
      );
    }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined)), Effect.provide(TestClock.layer())),
  );
});

test("a Manager whose chat fails to save its session is said with that failure, not as one taken over", () => {
  const seen = nothingSeen();
  const { claude, chats } = twoManagers(seen);
  return scopedPair(
    claude,
    ({ dir, chatOn }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.chmod(`${dir}/project-chats/inst-a/project-1/chat.json`, 0o444);
        chatOn("pi");
        const said = yield* callFlockTool(
          Option.getOrThrow(Arr.findFirst(chats, (chat) => chat.scope === undefined)),
          "collie_ask_managers",
          { projects: ["vm-mk:project-1"], question: "Which of your Tasks is slow" },
        );
        expect(said).toContain("## vm-mk:project-1\nIts Manager did not answer: ");
        expect(said).toContain("chat.json");
        expect(said).not.toContain("now listens");
      }),
    undefined,
    {
      installed: true,
      open: () => Effect.die("pi must not open"),
      transcript: () => Effect.succeed([]),
      earlier: () => Effect.succeed([]),
      transcriptPath: () => Effect.succeed(null),
    },
  );
});
