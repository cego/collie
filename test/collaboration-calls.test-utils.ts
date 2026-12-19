import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { Schema } from "effect";
import { AskInput, NotifyInput } from "../src/collaboration-model";

const decoders: Record<
  "collie_ask" | "collie_notify",
  (json: string) => Option.Option<{ readonly to: string }>
> = {
  collie_ask: Schema.decodeOption(Schema.fromJsonString(AskInput)),
  collie_notify: Schema.decodeOption(Schema.fromJsonString(NotifyInput)),
};

export const addressedIn = (text: string, tool: keyof typeof decoders) =>
  Arr.map(Arr.fromIterable(Str.matchAll(text, new RegExp(`${tool} (\\{[^}]*\\})`, "g"))), (match) =>
    Option.match(decoders[tool](match[1] ?? ""), {
      onNone: () => `undecodable: ${match[0]}`,
      onSome: (one) => one.to,
    }),
  );
