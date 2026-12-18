import * as Arr from "effect/Array";
import { template } from "collie";
import { Effect, Schema } from "effect";

export const MAX_PUBLIC_REWORD_ATTEMPTS = 2;

export interface PublicPublishResult {
  readonly ok: boolean;
  readonly message: string;
  readonly publicTextRefused?: boolean;
}

export interface PublicRewordContext<T> {
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly value: T;
  readonly rendered: string;
  readonly refusal: string;
}

export interface PublicRewordOutcome<T, R extends PublicPublishResult> {
  readonly value: T;
  readonly result: R;
  readonly attempts: number;
  readonly exhausted: boolean;
}

export const PUBLIC_REWORD_TEMPLATE = template(
  Arr.join(
    [
      "The host refused to publish the following public text because it leaked internal Collie references or jargon.",
      "",
      "Attempt: {{attempt}} of {{max_attempts}}",
      "",
      "Refusal reason:",
      "{{refusal}}",
      "",
      "Offending text:",
      "{{offending}}",
      "",
      "Rewrite this text for the target repository's own readers so it reads naturally as the human's own engineering feedback.",
      "Remove all references to Collie, Runs, Run ids, steps, cards, agents, `collie` commands, and Collie-only process rules.",
      "{{guidance}}",
    ],
    "\n",
  ),
  {
    attempt: Schema.String,
    max_attempts: Schema.String,
    refusal: Schema.String,
    offending: Schema.String,
    guidance: Schema.String,
  },
);

export const withPublicReword = <T, R extends PublicPublishResult, E1, Env1, E2, Env2>(options: {
  readonly initial: T;
  readonly render: (value: T) => string;
  readonly publish: (rendered: string, attempt: number) => Effect.Effect<R, E1, Env1>;
  readonly reword: (context: PublicRewordContext<T>) => Effect.Effect<T, E2, Env2>;
  readonly empty?: (value: T) => NoInfer<R>;
  readonly maxAttempts?: number;
}) =>
  Effect.gen(function* () {
    const limit = options.maxAttempts ?? MAX_PUBLIC_REWORD_ATTEMPTS;
    let value = options.initial;
    for (let attempt = 0; ; attempt += 1) {
      const rendered = options.render(value);
      if (rendered === "" && options.empty !== undefined) {
        return {
          value,
          result: options.empty(value),
          attempts: attempt,
          exhausted: false,
        } satisfies PublicRewordOutcome<T, R>;
      }
      const result = yield* options.publish(rendered, attempt);
      if (result.ok || result.publicTextRefused !== true) {
        return {
          value,
          result,
          attempts: attempt,
          exhausted: false,
        } satisfies PublicRewordOutcome<T, R>;
      }
      if (attempt >= limit) {
        return {
          value,
          result,
          attempts: attempt,
          exhausted: true,
        } satisfies PublicRewordOutcome<T, R>;
      }
      value = yield* options.reword({
        attempt: attempt + 1,
        maxAttempts: limit,
        value,
        rendered,
        refusal: result.message,
      });
    }
  });
