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
  readonly validate?: (
    candidate: T,
    initial: T,
  ) => { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };
  readonly empty?: (value: T) => NoInfer<R>;
  readonly maxAttempts?: number;
}) =>
  Effect.gen(function* () {
    const limit = options.maxAttempts ?? MAX_PUBLIC_REWORD_ATTEMPTS;
    let value = options.initial;
    let rendered = options.render(value);
    if (rendered === "" && options.empty !== undefined) {
      return {
        value,
        result: options.empty(value),
        attempts: 0,
        exhausted: false,
      } satisfies PublicRewordOutcome<T, R>;
    }
    let result = yield* options.publish(rendered, 0);
    if (result.ok || result.publicTextRefused !== true) {
      return {
        value,
        result,
        attempts: 0,
        exhausted: false,
      } satisfies PublicRewordOutcome<T, R>;
    }
    let refusal = result.message;
    for (let attempt = 1; attempt <= limit; attempt += 1) {
      const candidate = yield* options.reword({
        attempt,
        maxAttempts: limit,
        value,
        rendered,
        refusal,
      });
      if (options.validate !== undefined) {
        const checked = options.validate(candidate, options.initial);
        if (!checked.ok) {
          refusal = `${result.message}\nPrevious rewrite rejected: ${checked.reason}`;
          continue;
        }
        value = checked.value;
      } else {
        value = candidate;
      }
      rendered = options.render(value);
      if (rendered === "" && options.empty !== undefined) {
        return {
          value,
          result: options.empty(value),
          attempts: attempt,
          exhausted: false,
        } satisfies PublicRewordOutcome<T, R>;
      }
      result = yield* options.publish(rendered, attempt);
      if (result.ok || result.publicTextRefused !== true) {
        return {
          value: result.ok ? value : options.initial,
          result,
          attempts: attempt,
          exhausted: false,
        } satisfies PublicRewordOutcome<T, R>;
      }
      refusal = result.message;
    }
    return {
      value: options.initial,
      result,
      attempts: limit,
      exhausted: true,
    } satisfies PublicRewordOutcome<T, R>;
  });
