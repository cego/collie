import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Schema } from "effect";
import { act, actOn } from "../desktop/src/bun/machine";
import type { Door } from "../desktop/src/bun/machine";
import { actionsLog } from "../desktop/src/bun/sent";
import type { Attempted } from "../desktop/src/bun/sent";
import { ActionFailed } from "../desktop/src/shared/flock";
import type { DesktopAction } from "../desktop/src/shared/flock";
import { HostRefused } from "../src/board-model";
import type { ActionResult } from "../src/board-model";
import { fastForward } from "./support/effect";
import { parseJson } from "../src/json";

const machine = { profile: "vm", name: "vm-mk" };
const answer: DesktopAction = {
  _tag: "Answer",
  runId: "r-1",
  decision: "next-1",
  value: "the-answer-value",
};
const UNCONFIRMED =
  "vm-mk did not confirm the answer to r-1 within 30 s, 3 times. It may still land; Try again sends the same request, which vm-mk takes at most once.";

const logged = () => {
  const lines: Array<Attempted> = [];
  return { lines, log: (line: Attempted) => Effect.sync(() => void lines.push(line)) };
};

const answering = (replies: ReadonlyArray<ReturnType<Door["answer"]>>) => {
  const requests: Array<string> = [];
  const fake: Partial<Door> = {
    // WARNING: an Answer never asks to discard the reply.
    answer: ((payload: Parameters<Door["answer"]>[0]) =>
      Effect.suspend(() => {
        requests.push(payload.request);
        return replies[requests.length - 1] ?? Effect.never;
      })) as Door["answer"],
  };
  // WARNING: an Answer calls only `answer`.
  return { requests, reached: { machine, desktop: fake as Door } };
};

const accepted = (fresh: boolean) =>
  Effect.succeed({ runId: "r-1", decision: "next-1", value: "the-answer-value", fresh });

test("an answer whose first send is not confirmed is sent again under its request, and reads back as a repeat", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { lines, log } = logged();
      const door = answering([Effect.never, accepted(false)]);
      const said = yield* fastForward(act(door.reached, "ask-1", answer, log), 1000);
      expect(said).toBe("Answered r-1");
      expect(door.requests).toEqual(["ask-1", "ask-1"]);
      expect(Arr.map(lines, ({ attempt, ended }) => [attempt, ended])).toEqual([
        [1, "timed-out"],
        [2, "repeat"],
      ]);
    }),
  ));

test("a host that never confirms is tried 3 times, and the failure says so under its request", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { lines, log } = logged();
      const door = answering([]);
      const failed = yield* fastForward(
        act(door.reached, "ask-2", answer, log).pipe(Effect.flip),
        1000,
      );
      expect(failed).toEqual(new ActionFailed({ request: "ask-2", reason: UNCONFIRMED }));
      expect(door.requests).toEqual(["ask-2", "ask-2", "ask-2"]);
      expect(Arr.map(lines, ({ ended }) => ended)).toEqual(["timed-out", "timed-out", "timed-out"]);
    }),
  ));

test("a refusal is said at once, tried once, and logged with the host's reason", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { lines, log } = logged();
      const door = answering([Effect.fail(new HostRefused({ reason: "already answered" }))]);
      const failed = yield* act(door.reached, "ask-3", answer, log).pipe(Effect.flip);
      expect(failed).toEqual(
        new ActionFailed({ request: "ask-3", reason: "already answered", refused: true }),
      );
      expect(door.requests).toEqual(["ask-3"]);
      expect(lines).toEqual([
        {
          door: "board",
          machine: "vm-mk",
          request: "ask-3",
          kind: "Answer",
          about: "r-1",
          attempt: 1,
          ended: "refused",
          reason: "already answered",
        },
      ]);
    }),
  ));

test("a card action Desktop does not send says why, and is logged as not sent", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { lines, log } = logged();
      const door = answering([accepted(true)]);
      const doors = new Map([["i-vm", door.reached]]);
      const saved = yield* actOn(
        doors,
        "i-vm",
        "ask-4",
        answer,
        log,
        "its board is saved, as of 08:46",
      ).pipe(Effect.flip);
      expect(saved).toEqual(
        new ActionFailed({
          request: "ask-4",
          reason: "Not sent to vm-mk: its board is saved, as of 08:46.",
        }),
      );
      const gone = yield* actOn(doors, "i-other", "ask-5", answer, log).pipe(Effect.flip);
      expect(gone.reason).toStartWith("Not sent");
      expect(door.requests).toEqual([]);
      expect(Arr.map(lines, ({ ended, request }) => [request, ended])).toEqual([
        ["ask-4", "not-sent"],
        ["ask-5", "not-sent"],
      ]);
    }),
  ));

const delivering = () => {
  const fake: Partial<Door> = {
    act: () =>
      // WARNING: `Deliver` never asks to discard the reply, so it is the results.
      Effect.succeed([{ kind: "deliver", state: "applied", note: "" } as ActionResult] as never),
  };
  // WARNING: a Deliver calls only `act`.
  return fake as Door;
};

const filing = () => {
  const answered: ActionResult = {
    kind: "task_file",
    state: "applied",
    note: "1 filed, 1 stale",
    filed: [
      {
        task: "t-1",
        result: "filed",
        membership: { project: { installation: "i-pc", id: "p-pay" }, seq: 2 },
      },
      {
        task: "t-2",
        result: "stale",
        membership: { project: { installation: "i-pc", id: "p-ref" }, seq: 5 },
      },
    ],
  };
  // WARNING: `TaskFile` never asks to discard the reply, so it is the results, and it calls only `act`.
  const fake: Partial<Door> = { act: () => Effect.succeed([answered] as never) };
  // WARNING: a `TaskFile` calls only `act`, so a partial Door is all it reaches.
  return fake as Door;
};

test("a filing says where each Task is and at which membership, not just how many landed", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { log } = logged();
      const said = yield* act(
        { machine, desktop: filing() },
        "file-1",
        {
          _tag: "TaskFile",
          filings: [
            { task: "t-1", project: { installation: "i-pc", id: "p-pay" }, expected: 1 },
            { task: "t-2", project: { installation: "i-pc", id: "p-ref" }, expected: 1 },
          ],
        },
        log,
      );
      expect(said).toBe(
        "t-1: filed, in p-pay at membership 2; t-2: stale, in p-ref at membership 5",
      );
    }),
  ));

test("a filing that could not reach every Project is offered to try again, even where the rest landed", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { log } = logged();
      const away: ActionResult = {
        kind: "task_file",
        state: "applied",
        note: "1 filed, 1 unavailable",
        filed: [
          {
            task: "t-1",
            result: "filed",
            membership: { project: { installation: "i-pc", id: "p-pay" }, seq: 2 },
          },
          { task: "t-2", result: "unavailable", membership: { project: null, seq: 0 } },
        ],
      };
      // WARNING: `TaskFile` never asks to discard the reply, so it is the results, and it calls only `act`.
      const fake: Partial<Door> = { act: () => Effect.succeed([away] as never) };
      // WARNING: a `TaskFile` calls only `act`, so a partial Door is all it reaches.
      const failed = yield* act(
        { machine, desktop: fake as Door },
        "file-1",
        {
          _tag: "TaskFile",
          filings: [
            { task: "t-1", project: { installation: "i-pc", id: "p-pay" }, expected: 1 },
            { task: "t-2", project: { installation: "i-pc", id: "p-ref" } },
          ],
        },
        log,
      ).pipe(Effect.flip);
      expect(failed.reason).toBe("t-1: filed, in p-pay at membership 2; t-2: unavailable");
      expect(failed.refused).toBeUndefined();
    }),
  ));

test("actions.log keeps a JSON line per attempt with ids and kinds only, and starts again past 1 MiB", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-actions-log-" });
      const log = yield* actionsLog(dir, 600);
      yield* act(answering([accepted(true)]).reached, "ask-6", answer, log);
      yield* act(
        { machine, desktop: delivering() },
        "say-1",
        {
          _tag: "Deliver",
          runId: "r-2",
          text: "the-deliver-text",
        },
        log,
      );
      const kept = yield* fs.readFileString(`${dir}/actions.log`);
      const [first, second] = Arr.map(Str.split(Str.trim(kept), "\n"), (line) =>
        parseJson(Schema.Any, line),
      );
      expect(first).toMatchObject({
        door: "board",
        machine: "vm-mk",
        request: "ask-6",
        kind: "Answer",
        about: "r-1",
        attempt: 1,
        ended: "accepted",
      });
      expect(first.at).toMatch(/^\d{4}-\d\d-\d\dT/);
      expect(second).toMatchObject({ request: "say-1", kind: "Deliver", ended: "accepted" });
      expect(kept).not.toContain("the-answer-value");
      expect(kept).not.toContain("the-deliver-text");
      for (const request of ["ask-7", "ask-8", "ask-9"]) {
        yield* act(answering([accepted(true)]).reached, request, answer, log);
      }
      expect(yield* fs.readFileString(`${dir}/actions.log.1`)).toContain('"ask-6"');
      expect((yield* fs.stat(`${dir}/actions.log`)).size).toBeLessThanOrEqual(600);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  ));

test("a log that cannot be written leaves the action's outcome as it was", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-actions-log-" });
      yield* fs.writeFileString(`${dir}/not-a-dir`, "");
      const log = yield* actionsLog(`${dir}/not-a-dir`);
      expect(yield* act(answering([accepted(true)]).reached, "ask-10", answer, log)).toBe(
        "Answered r-1",
      );
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  ));

test("a refusal that quotes the answer is logged without its value", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { lines, log } = logged();
      const door = answering([
        Effect.fail(new HostRefused({ reason: '"The-Answer-Value" is not one of A, B' })),
      ]);
      const failed = yield* act(door.reached, "ask-11", answer, log).pipe(Effect.flip);
      expect(failed.reason).toContain("The-Answer-Value");
      expect(lines[0]!.reason).toContain("is not one of A, B");
      expect(Str.toLowerCase(lines[0]!.reason!)).not.toContain("the-answer-value");
    }),
  ));

test("board and chat writers ending at once at the rotation boundary keep every line", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-actions-log-" });
      const line: (request: string) => Attempted = (request) => ({
        door: "board",
        machine: "vm-mk",
        request,
        kind: "Answer",
        about: "r-1",
        attempt: 1,
        ended: "accepted",
      });
      const first = yield* actionsLog(dir, 350);
      for (const request of ["ask-a", "ask-b"]) {
        yield* first(line(request));
      }
      const second = yield* actionsLog(dir, 350);
      yield* Effect.all([first(line("ask-c")), second(line("ask-d"))], {
        concurrency: "unbounded",
      });
      const kept = Arr.join(
        [
          yield* fs.readFileString(`${dir}/actions.log.1`),
          yield* fs.readFileString(`${dir}/actions.log`),
        ],
        "",
      );
      for (const request of ["ask-a", "ask-b", "ask-c", "ask-d"]) {
        expect(kept).toContain(`"${request}"`);
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  ));

const WRITTEN = "Settle refunds before the books close";

const writing = (proposed: ReturnType<Door["propose"]>) => {
  const asked: Array<{ readonly call: string; readonly payload: unknown }> = [];
  const fake: Partial<Door> = {
    // WARNING: written guidance never asks to discard the reply.
    propose: ((payload: Parameters<Door["propose"]>[0]) =>
      Effect.suspend(() => {
        asked.push({ call: "propose", payload });
        return proposed;
      })) as Door["propose"],
    // WARNING: confirming written guidance never asks to discard the reply.
    confirm: ((payload: Parameters<Door["confirm"]>[0]) =>
      Effect.suspend(() => {
        asked.push({ call: "confirm", payload });
        return Effect.succeed({ proposal: payload.proposal, results: [] });
      })) as Door["confirm"],
  };
  // WARNING: written guidance calls only `propose` and `confirm`.
  return { asked, reached: { machine, desktop: fake as Door } };
};

test("guidance the operator writes is proposed for its Project and confirmed in their words at once", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const door = writing(
        Effect.succeed({
          ok: true,
          code: null,
          human: "Proposed as guidance for Ledger",
          data: { proposal: { id: "p-9", hash: "h-9", project: "led" } },
        }),
      );
      const said = yield* act(door.reached, "write-1", {
        _tag: "Guidance",
        project: "led",
        text: WRITTEN,
      });
      expect(said).toBe("Guidance added");
      expect(door.asked).toEqual([
        {
          call: "propose",
          payload: {
            herd: null,
            interpretation: "Written by the operator",
            actions: [{ kind: "guidance", project: "led", text: WRITTEN }],
            request: "write-1",
          },
        },
        {
          call: "confirm",
          payload: { proposal: "p-9", hash: "h-9", request: "write-1-confirm", text: WRITTEN },
        },
      ]);
    }),
  ));

test("guidance its host will not record is refused with the host's reason and confirms nothing", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const door = writing(
        Effect.succeed({
          ok: false,
          code: "invalid_input",
          human: 'No Project "led" here; nothing was recorded.',
          data: null,
        }),
      );
      const failed = yield* act(door.reached, "write-2", {
        _tag: "Guidance",
        project: "led",
        text: WRITTEN,
      }).pipe(Effect.flip);
      expect(failed.reason).toBe('No Project "led" here; nothing was recorded.');
      expect(failed.refused).toBe(true);
      expect(Arr.map(door.asked, ({ call }) => call)).toEqual(["propose"]);
    }),
  ));
