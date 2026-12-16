import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Data, Duration, Effect, Option, Schema } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { WORK_DOMAINS, isWorkDomain } from "./settings";
import type { WorkDomain } from "./settings";

export const DEFAULT_DECISION_MODEL = "gemini-decision-2";
export const DEFAULT_DECISION_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/decisions";
export const DEFAULT_DECISION_TIMEOUT_MS = 5000;
export const DEFAULT_DECISION_MIN_CONFIDENCE = 0.6;
const MAX_SUMMARY_CHARS = 2000;

export class DecisionTransportError extends Data.TaggedError("DecisionTransportError")<{
  readonly reason: string;
}> {}

export interface DecisionRequestBody {
  readonly model: string;
  readonly prompt: string;
  readonly choices: ReadonlyArray<WorkDomain>;
}

export interface DecisionTransportRequest {
  readonly url: string;
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: DecisionRequestBody;
}

export interface DecisionTransportResponse {
  readonly status: number;
  readonly body: string;
}

export type DecisionTransport = (
  request: DecisionTransportRequest,
) => Effect.Effect<DecisionTransportResponse, DecisionTransportError>;

export interface ClassifyDomainInput {
  readonly promptSummary: string;
  readonly apiKey: string;
  readonly model?: string;
  readonly endpoint?: string;
  readonly timeoutMs?: number;
  readonly minConfidence?: number;
  readonly transport?: DecisionTransport;
}

const DecisionCandidateSchema = Schema.Struct({
  decision: Schema.optionalKey(Schema.String),
  choice: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  confidence: Schema.optionalKey(Schema.Finite),
  score: Schema.optionalKey(Schema.Finite),
});

const DecisionPayloadSchema = Schema.Struct({
  decision: Schema.optionalKey(Schema.String),
  choice: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  confidence: Schema.optionalKey(Schema.Finite),
  score: Schema.optionalKey(Schema.Finite),
  candidates: Schema.optionalKey(Schema.Array(DecisionCandidateSchema)),
});

const DecisionPayloadJson = Schema.fromJsonString(DecisionPayloadSchema);

export const parseDecisionResponse: (body: string, minConfidence?: number) => WorkDomain = (
  body,
  minConfidence = DEFAULT_DECISION_MIN_CONFIDENCE,
) => {
  const decoded = Schema.decodeOption(DecisionPayloadJson)(Str.trim(body));
  if (Option.isNone(decoded)) {
    return "general";
  }
  const payload = decoded.value;
  const firstCandidate =
    payload.candidates === undefined ? undefined : Arr.head(payload.candidates);
  const fallback =
    firstCandidate !== undefined && Option.isSome(firstCandidate)
      ? firstCandidate.value
      : undefined;
  const rawChoice =
    payload.decision ??
    payload.choice ??
    payload.label ??
    fallback?.decision ??
    fallback?.choice ??
    fallback?.label;
  const confidence = payload.confidence ?? payload.score ?? fallback?.confidence ?? fallback?.score;
  if (confidence !== undefined && confidence < minConfidence) {
    return "general";
  }
  if (rawChoice === undefined) {
    return "general";
  }
  const normalized = Str.toLowerCase(Str.trim(rawChoice));
  return isWorkDomain(normalized) ? normalized : "general";
};

export const defaultDecisionTransport: DecisionTransport = (request) =>
  Effect.gen(function* () {
    const httpRequest = HttpClientRequest.post(request.url).pipe(
      HttpClientRequest.setHeaders(request.headers),
      HttpClientRequest.bodyJsonUnsafe(request.body),
    );
    const response = yield* HttpClient.execute(httpRequest);
    const body = yield* response.text;
    return { status: response.status, body };
  }).pipe(
    Effect.mapError((cause) => new DecisionTransportError({ reason: String(cause) })),
    Effect.provide(FetchHttpClient.layer),
  );

export const buildDecisionRequest: (options: {
  readonly promptSummary: string;
  readonly apiKey: string;
  readonly model?: string;
  readonly endpoint?: string;
}) => DecisionTransportRequest = (options) => {
  const model = Str.trim(options.model ?? "") || DEFAULT_DECISION_MODEL;
  const summary = pipe(Str.trim(options.promptSummary), Str.slice(0, MAX_SUMMARY_CHARS));
  return {
    url: options.endpoint ?? DEFAULT_DECISION_ENDPOINT,
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": Str.trim(options.apiKey),
    },
    body: {
      model,
      prompt: `Classify the primary software engineering domain for this task.\n\n${summary}`,
      choices: WORK_DOMAINS,
    },
  };
};

// WARNING: fails open to "general" on every error, timeout, missing key, or low-confidence response so classification never blocks or fails a Run.
export const classifyDomain: (input: ClassifyDomainInput) => Effect.Effect<WorkDomain> = Effect.fn(
  "DecisionClassifier.classifyDomain",
)(function* (input) {
  const apiKey = Str.trim(input.apiKey);
  const summary = Str.trim(input.promptSummary);
  if (apiKey === "" || summary === "") {
    return "general";
  }
  const request = buildDecisionRequest({
    promptSummary: summary,
    apiKey,
    model: input.model,
    endpoint: input.endpoint,
  });
  const transport = input.transport ?? defaultDecisionTransport;
  const timeoutMs = input.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS;
  const minConfidence = input.minConfidence ?? DEFAULT_DECISION_MIN_CONFIDENCE;
  const result = yield* transport(request).pipe(
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.orElseSucceed(() => Option.none<DecisionTransportResponse>()),
  );
  if (Option.isNone(result)) {
    return "general";
  }
  if (result.value.status < 200 || result.value.status >= 300) {
    return "general";
  }
  return parseDecisionResponse(result.value.body, minConfidence);
});
