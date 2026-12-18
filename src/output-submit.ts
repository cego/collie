import * as Str from "effect/String";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { Effect, FileSystem, flow, Result, Schema } from "effect";
import { sha256Hex } from "./attachments";
import { LruMap } from "./lru";
import { isString } from "./schema";

type Awaited =
  | {
      readonly _tag: "Waiting";
      readonly output: string;
      readonly problem: (text: string) => string | null;
    }
  | {
      readonly _tag: "Collected";
      readonly output: string;
      readonly digest: string;
    };

export const OUTPUT_SUBMIT_MAX = 512;

const awaiting = new LruMap<string, Awaited>(OUTPUT_SUBMIT_MAX);
const keyOf = (runId: string, agent: string) => `${runId}\n${agent}`;

export const awaitOutput = (
  runId: string,
  agent: string,
  output: string,
  problem: (text: string) => string | null,
) =>
  Effect.sync(() => void awaiting.set(keyOf(runId, agent), { _tag: "Waiting", output, problem }));

export const outputCollected = (runId: string, agent: string, text: string) =>
  Effect.sync(() => {
    const key = keyOf(runId, agent);
    const entry = awaiting.get(key);
    if (entry !== undefined) {
      awaiting.set(key, {
        _tag: "Collected",
        output: entry.output,
        digest: sha256Hex(text),
      });
    }
  });

export const evictRunOutputs = (runId: string) =>
  Effect.sync(() => {
    const prefix = `${runId}\n`;
    for (const key of awaiting.keys()) {
      if (Str.startsWith(prefix)(key)) {
        awaiting.delete(key);
      }
    }
  });

const asText = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Json)), Result.getOrThrow);

export const submitOutput = Effect.fn("OutputSubmit.submit")(function* (
  runId: string,
  agent: string,
  output: Schema.Json,
) {
  const entry = awaiting.get(keyOf(runId, agent));
  if (entry === undefined) {
    return `No step of ${runId} is waiting for ${agent}'s Output. Nothing was written.`;
  }
  const text = isString(output) ? output : asText(output);
  if (entry._tag === "Collected") {
    return sha256Hex(text) === entry.digest
      ? "accepted"
      : `${entry.output} was already collected, and this Output differs from it. Nothing was written.`;
  }
  const problem = entry.problem(text);
  if (problem !== null) {
    return `Your Output is not usable: ${problem}\n\nNothing was written. Correct it and submit it again.`;
  }
  const fs = yield* FileSystem.FileSystem;
  const nonce = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const staged = `${entry.output}.${nonce}.submitted`;
  yield* fs.writeFileString(staged, text).pipe(
    Effect.andThen(fs.rename(staged, entry.output)),
    Effect.onError(() => fs.remove(staged).pipe(Effect.ignore)),
  );
  return "accepted";
});
