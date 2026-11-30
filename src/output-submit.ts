import * as Str from "effect/String";
import { Effect, flow, Result, Schema } from "effect";
import { isString } from "./schema";
import { RunRecords } from "./run-records";
import { acceptedFor, belongsTo, blank, handedInBy, submitFor } from "./step-output";
import type { HandedIn, Step } from "./step-output";

interface Awaited {
  readonly output: string;
  readonly problem: (text: string) => string | null;
  readonly dispatch: string | undefined;
  readonly handIn?: string;
}

const awaiting = new Map<string, Awaited>();
const receipts = new Map<string, Awaited>();

export const HAND_IN_RECEIPTS = 64;
export const awaitingCount = () => awaiting.size;
const keyOf = (runId: string, agent: string) => `${runId}\n${agent}`;
const receiptOf = (key: string, handIn: string | undefined) => `${key}\n${handIn ?? ""}`;
const notWaiting = (runId: string, agent: string) =>
  `No step of ${runId} is waiting for ${agent}'s Output yet. Nothing was written: submit it again.`;
const overHandIn = (runId: string) =>
  `This hand_in of ${runId} was collected for a step that is over, and this differs from what it took. Nothing was written.`;

const remembered = (key: string, entry: Awaited) => {
  const receipt = receiptOf(key, entry.handIn);
  receipts.delete(receipt);
  receipts.set(receipt, entry);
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
    awaiting.set(keyOf(runId, agent), { output, problem, dispatch, handIn });
  });

export const forgetStep = (runId: string, output: string) =>
  Effect.sync(() => {
    for (const [key, entry] of awaiting) {
      if (Str.startsWith(`${runId}\n`)(key) && entry.output === output) {
        awaiting.delete(key);
      }
    }
  });

// WARNING: An agent may retry a submit after its Output was taken, and must be answered rather than refused.
export const takeOutput = (step: Pick<Step, "runId" | "output">, text: string) =>
  Effect.as(
    Effect.sync(() => {
      for (const [key, entry] of awaiting) {
        if (Str.startsWith(`${step.runId}\n`)(key) && entry.output === step.output) {
          awaiting.delete(key);
          remembered(key, entry);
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
  const armed = entry !== undefined && entry.handIn === handIn;
  if (!armed) {
    const receipt = receipts.get(receiptOf(key, handIn));
    if (receipt !== undefined) {
      const accepted = yield* acceptedFor(records, {
        runId,
        output: receipt.output,
        dispatch: receipt.dispatch,
      });
      return accepted !== null && accepted.text === text && belongsTo(accepted, receipt.dispatch)
        ? "accepted"
        : overHandIn(runId);
    }
    const handed =
      handIn === undefined ? null : yield* handedInBy(records, runId, { agent, handIn });
    if (handed !== null) {
      return handed.text === text ? "accepted" : overHandIn(runId);
    }
    return handIn === undefined && entry?.handIn !== undefined
      ? `Your step's Output is asked for with its \`hand_in\`: \`${entry.handIn}\`. Nothing was written: submit it again with it.`
      : notWaiting(runId, agent);
  }
  const problem = entry.problem(text);
  if (problem !== null) {
    return `Your Output is not usable: ${problem}\n\nNothing was written. Correct it and submit it again.`;
  }
  const step = { runId, output: entry.output, dispatch: entry.dispatch };
  const handedIn: HandedIn | undefined =
    entry.handIn === undefined ? undefined : { agent, handIn: entry.handIn };
  const held = yield* submitFor(records, step, text, handedIn);
  if (held === null || (held.text === text && belongsTo(held, entry.dispatch))) {
    return "accepted";
  }
  return held.text === text
    ? "An Output accepted for a later round of this step is already recorded, and this submission belongs to a round that is over. Nothing was written."
    : "An Output was already accepted for this step, and this one differs from it. Nothing was written.";
});
