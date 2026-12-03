import * as Rec from "effect/Record";
import { Effect, FileSystem, Path, Schema, Semaphore } from "effect";
import { scopeKey } from "../shared/chat-view";
import type { ChatScope } from "../shared/chat-view";

const Drafts = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));

export const openDrafts = Effect.fn("Drafts.open")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = (yield* Path.Path).join(dir, "chat-drafts.json");
  const none: Record<string, string> = {};
  let held = yield* fs.readFileString(file).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Drafts)),
    Effect.orElseSucceed(() => none),
  );
  const writes = yield* Semaphore.make(1);
  return {
    draft: (scope: ChatScope | undefined) => Effect.sync(() => held[scopeKey(scope)] ?? ""),
    save: (scope: ChatScope | undefined, text: string) =>
      Effect.suspend(() => {
        const key = scopeKey(scope);
        held = text === "" ? Rec.remove(held, key) : { ...held, [key]: text };
        // WARNING: each write is of the latest drafts, so one finishing late can't undo a newer.
        return writes.withPermits(1)(
          Effect.suspend(() =>
            Schema.encodeEffect(Drafts)(held).pipe(
              Effect.flatMap((json) => fs.writeFileString(file, json)),
            ),
          ),
        );
      }),
  };
});
