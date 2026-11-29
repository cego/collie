import * as Str from "effect/String";
import { Effect, flow, Result, Schema } from "effect";
import { isString } from "./schema";
import { RunRecords } from "./run-records";
import { acceptedFor, belongsTo, blank, submitFor } from "./step-output";
import type { Step } from "./step-output";

interface Awaited {
  readonly output: string;
  readonly problem: (text: string) => string | null;
  readonly dispatch: string | undefined;
  readonly handIn?: string;
  readonly collected?: boolean;
}

const awaiting = new Map<string, Awaited>();
const receipts = new Map<string, Awaited>();

export const HAND_IN_RECEIPTS = 64;
const keyOf = (runId: string, agent: string) => `${runId}\n${agent}`;
const notWaiting = (runId: string, agent: string) =>
  `No step of ${runId} is waiting for ${agent}'s Output yet. Nothing was written: submit it again.`;
const overHandIn = (runId: string) =>
  `This hand_in of ${runId} was collected for a step that is over, and this differs from what it took. Nothing was written.`;

const remembered = (entry: Awaited, key: string) => {
  if (entry.collected !== true || entry.handIn === undefined) {
    return;
  }
  receipts.set(`${key}\n${entry.handIn}`, entry);
  for (const oldest of receipts.keys()) {
    if (receipts.size <= HAND_IN_RECEIPTS) {
      break;
    }
    receipts.delete(oldest);
  }
};

export const awaitOutput = (
  runId: string,
  agent: string,
  output: string,
  problem: (text: string) => string | null,
  dispatch?: string,
  handIn?: string,
) =>
  Effect.sync(() => {
    const key = keyOf(runId, agent);
    const was = awaiting.get(key);
    if (was !== undefined) {
      remembered(was, key);
    }
    awaiting.set(key, { output, problem, dispatch, handIn });
  });

export const forgetStep = (runId: string, output: string) =>
  Effect.sync(() => {
    for (const [key, entry] of awaiting) {
      if (Str.startsWith(`${runId}\n`)(key) && entry.output === output) {
        awaiting.delete(key);
      }
    }
  });

// WARNING: the registration stays after collection, so the same Output retried afterwards is still answered.
export const takeOutput = (step: Pick<Step, "runId" | "output">, text: string) =>
  Effect.as(
    Effect.sync(() => {
      for (const [key, entry] of awaiting) {
        if (Str.startsWith(`${step.runId}\n`)(key) && entry.output === step.output) {
          awaiting.set(key, { ...entry, collected: true });
        }
      }
    }),
    text,
  );

export const forgetAwaited = Effect.sync(() => {
  awaiting.clear();
  receipts.clear();
});

const asText = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Json)), Result.getOrThrow);

export const submitOutput = Effect.fn("OutputSubmit.submit")(function* (
  runId: string,
  agent: string,
  output: Schema.Json,
  handIn?: string,
) {
  const key = keyOf(runId, agent);
  const entry = awaiting.get(key);
  const records = yield* RunRecords;
  const text = isString(output) ? output : asText(output);
  if (blank(text)) {
    return "Your Output is blank. Nothing was written: write your result, then submit it again.";
  }
  const armed =
    entry !== undefined &&
    (handIn === undefined || entry.handIn === undefined || entry.handIn === handIn);
  if (!armed) {
    const receipt = handIn === undefined ? undefined : receipts.get(`${key}\n${handIn}`);
    if (receipt === undefined) {
      return notWaiting(runId, agent);
    }
    const accepted = yield* acceptedFor(records, {
      runId,
      output: receipt.output,
      dispatch: receipt.dispatch,
    });
    return accepted !== null && accepted.text === text && belongsTo(accepted, receipt.dispatch)
      ? "accepted"
      : overHandIn(runId);
  }
  if (entry.collected === true) {
    const accepted = yield* acceptedFor(records, {
      runId,
      output: entry.output,
      dispatch: entry.dispatch,
    });
    return accepted !== null && accepted.text === text && belongsTo(accepted, entry.dispatch)
      ? "accepted"
      : notWaiting(runId, agent);
  }
  const problem = entry.problem(text);
  if (problem !== null) {
    return `Your Output is not usable: ${problem}\n\nNothing was written. Correct it and submit it again.`;
  }
  const step = { runId, output: entry.output, dispatch: entry.dispatch };
  const held = yield* submitFor(records, step, text);
  if (held === null || (held.text === text && belongsTo(held, entry.dispatch))) {
    return "accepted";
  }
  return held.text === text
    ? "An Output accepted for a later round of this step is already recorded, and this submission belongs to a round that is over. Nothing was written."
    : "An Output was already accepted for this step, and this one differs from it. Nothing was written.";
});
