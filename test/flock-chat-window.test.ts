import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { expect, test } from "bun:test";
import { Deferred, Effect, Stream } from "effect";
import { stopDraft } from "../desktop/src/shared/chat-choices";
import { replyEvents } from "../desktop/src/shared/chat-stream";
import {
  aboutLine,
  aboutNote,
  earlierNote,
  fromAboutNote,
  toolRow,
} from "../desktop/src/shared/chat-view";
import { stringifyJson } from "../src/json";

test("a tool call is its tool, the Machine it reached and what it was asked", () => {
  expect(
    toolRow(
      "mcp__collie__collie_do",
      stringifyJson({
        actions: [
          { kind: "stop", run: "vm-mk:r-2" },
          { kind: "hold", run: "vm-mk:r-3", reason: "lunch" },
        ],
      }),
    ),
  ).toEqual({ tool: "do", machine: "vm-mk", summary: "stop r-2, hold r-3" });
  expect(
    toolRow("mcp__collie__collie_hold", stringifyJson({ run: "mk-pc:r-1", reason: "lunch" })),
  ).toEqual({
    tool: "hold",
    machine: "mk-pc",
    summary: "r-1 · lunch",
  });
});

test("a call that names no Machine, or several, says so", () => {
  expect(toolRow("mcp__collie__collie_herd", "{}")).toEqual({
    tool: "herd",
    machine: null,
    summary: "",
  });
  expect(
    toolRow(
      "mcp__collie__collie_do",
      stringifyJson({
        actions: [
          { kind: "stop", run: "a:r-1" },
          { kind: "stop", run: "b:r-1" },
        ],
      }),
    ).machine,
  ).toBe("a, b");
});

test("arguments still streaming are summarised as far as they go", () => {
  expect(toolRow("mcp__collie__collie_run", '{"run": "vm-')).toEqual({
    tool: "run",
    machine: null,
    summary: "",
  });
});

test("a card a message is about reads as its Machine and its name", () => {
  expect(
    aboutLine({
      machine: "vm-mk",
      task: "t-1",
      run: "r-2",
      name: "Fix board bugs",
    }),
  ).toBe("vm-mk › Fix board bugs");
});

test("Desktop's note of the card a message is about reads back as that card, and nothing else does", () => {
  const about = { machine: "vm-mk", task: "t-1", run: "r-2", name: 'Fix "board"\nbugs' };
  const note = aboutNote(about);
  expect(Str.split(note, "\n")[0]).toStartWith("[Desktop:");
  expect(fromAboutNote(note)).toEqual(about);
  expect(fromAboutNote("this one, please")).toBeNull();
  expect(fromAboutNote(`${note}\nand more`)).toBeNull();
  expect(fromAboutNote(pipe_(note, Str.replace('"t-1"', "1")))).toBeNull();
  expect(fromAboutNote(Str.split(note, "\n")[1]!)).toBeNull();
});

test("Earlier conversations ends by saying that opening another harness's conversation moves the chat to it", () => {
  const entry = (harness: string) => ({ session: harness, title: harness, at: 1, harness });
  const listed = [entry("claude"), entry("pi"), entry("claude")];
  expect(earlierNote(listed, "claude")).toBe("Opening a Pi conversation moves the chat to Pi.");
  expect(earlierNote(listed, "pi")).toBe(
    "Opening a Claude Code conversation moves the chat to Claude Code.",
  );
  expect(earlierNote([entry("claude")], "claude")).toBeNull();
  expect(earlierNote([...listed, entry("codex")], "claude")).toBe(
    "Opening a Pi or Codex conversation moves the chat to its harness.",
  );
});

test("Stop drops a waiting reply reader after its queued draft is recovered, without starting another turn", () => {
  const controller = new AbortController();
  return Effect.runPromise(
    Effect.gen(function* () {
      const started = Deferred.makeUnsafe<void>();
      const closed = Deferred.makeUnsafe<void>();
      const reader = replyEvents(
        Stream.fromEffect(Deferred.succeed(started, undefined)).pipe(
          Stream.drain,
          Stream.concat(Stream.never),
          Stream.ensuring(Deferred.succeed(closed, undefined)),
        ),
        controller.signal,
      );
      const reading = Array.fromAsync(reader);
      try {
        yield* Deferred.await(started).pipe(Effect.timeout("1 second"));
        const queued = [
          { content: "First queued question" },
          { content: "Second queued question" },
        ];
        const recovered = stopDraft(queued, { text: "Draft", files: [], about: null });
        controller.abort();
        yield* Deferred.await(closed).pipe(Effect.timeout("1 second"));
        const drained = yield* Effect.promise(() => reading);
        expect(drained).toEqual([]);
        expect(recovered.text).toBe("First queued question\n\nSecond queued question\n\nDraft");
        const alreadyStopped = AbortSignal.abort();
        const events = yield* Effect.promise(() =>
          Array.fromAsync(replyEvents(Stream.make("unwanted"), alreadyStopped)),
        );
        expect(events).toEqual([]);
      } finally {
        controller.abort();
      }
    }),
  );
});
