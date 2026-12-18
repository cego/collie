import * as Struct from "effect/Struct";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { isBoolean, isNumber, isString } from "./schema";

type SecretRule = readonly [RegExp, string | ((groups: ReadonlyArray<string>) => string), string];

// WARNING: deliberately over-eager: a false positive costs a retype, a false negative writes a live credential to disk.
const SECRETS: ReadonlyArray<SecretRule> = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "<private key>",
    "<private key>",
  ],
  [
    /\b(?:glpat|gloas|glrt|glcbt|gldt|glimt|glptt|glagent)-[A-Za-z0-9_-]{16,}/g,
    "<gitlab token>",
    "<gitlab token>",
  ],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, "<github token>", "<github token>"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "<github token>", "<github token>"],
  [/\blin_api_[A-Za-z0-9_-]{16,}/g, "<linear token>", "<linear token>"],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, "<api key>", "<api key>"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "<aws key id>", "<aws key id>"],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, "<google api key>", "<google api key>"],
  [/\b(?:xoxe\.)?xox[abposre]-[A-Za-z0-9-]{10,}/g, "<slack token>", "<slack token>"],
  [/\bey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "<jwt>", "<jwt>"],
  [
    /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]*):([^/\s@]+)@/gi,
    (groups) => `${groups[1] ?? ""}<redacted>@`,
    "<url credentials>",
  ],
  [
    /\b(authorization["']?\s*:\s*["']?)(bearer|basic)\s+(?!<)[A-Za-z0-9._~+/-]+=*/gi,
    (groups) => `${groups[1] ?? ""}${groups[2] ?? ""} <token>`,
    "<authorization header>",
  ],
  [/\bbearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi, "Bearer <token>", "<bearer token>"],
  [
    /(["']?\b[A-Za-z0-9_-]*(?:token|secret(?:[_-]?key)?|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key)\b["']?\s*[=:]\s*)(?:(["'])((?!<)(?:\\.|(?!\2)[^\\\r\n])+)\2|(?!(?:true|false|null)(?=[\s,;)}\]"']|$))(?!<)[^\s,;)}\]"']+)/gi,
    (groups) => {
      const prefix = groups[1] ?? "";
      const quote = groups[2] ?? "";
      return quote !== "" ? `${prefix}${quote}<redacted>${quote}` : `${prefix}<redacted>`;
    },
    "<named secret>",
  ],
];

export interface Scrubbed<A> {
  readonly value: A;
  readonly removed: ReadonlyArray<string>;
}

export type Given =
  | string
  | number
  | boolean
  | null
  | undefined
  | ReadonlyArray<Given>
  | { readonly [key: string]: Given };

export interface ScrubbedText {
  readonly text: string;
  readonly removed: Array<string>;
}

export function scrub(text: string) {
  const removed: Array<string> = [];
  let out = text;
  for (const [looksLike, replacement, kind] of SECRETS) {
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- This replacement depends on each match; Effect String accepts only string replacements.
    out = out.replace(looksLike, (...match) => {
      removed.push(kind);
      if (isString(replacement)) {
        return replacement;
      }
      return replacement(Arr.map(match, (one) => (isString(one) ? one : "")));
    });
  }
  return { text: out, removed };
}

export const redact = (text: string) => scrub(text).text;

export function scrubJson<A extends Given>(value: A) {
  const removed: Array<string> = [];
  const walk: (one: Given) => Given = (one) => {
    if (isString(one)) {
      const done = scrub(one);
      removed.push(...done.removed);
      return done.text;
    }
    if (one === null || one === undefined || isNumber(one) || isBoolean(one)) {
      return one;
    }
    if (Arr.isArray<typeof one>(one)) {
      return Arr.map(one, walk);
    }
    return Rec.fromEntries(
      Arr.map(
        Arr.map(Struct.keys(one), (key) => [key, one[key]] as const),
        ([key, inner]) => [key, walk(inner)] as const,
      ),
    );
  };
  // WARNING: `walk` keeps every key and element and replaces a string only with a string.
  return { value: walk(value) as A, removed };
}

export const CREDENTIALS_DOCS = "docs/using.md#credentials-never-go-in-a-goal-or-a-steer";

export const removedNotice = (removed: ReadonlyArray<string>) =>
  removed.length === 0
    ? null
    : `removed ${removed.length} credential-shaped value(s): ${Arr.join([...new Set(removed)], ", ")}. ` +
      `Give an agent a credential through its forge login instead: ${CREDENTIALS_DOCS}`;

export const withNotice = (
  said: string,
  removed: ReadonlyArray<string> | undefined,
  between = "\n",
) => {
  const notice = removedNotice(removed ?? []);
  return notice === null ? said : Arr.join(Arr.filter([said, notice], Boolean), between);
};

export const removedIn = (note: string) =>
  /removed \d+ credential-shaped value\(s\)[^;]*/.exec(note)?.[0] ?? null;

export const redactedField = (removed: ReadonlyArray<string> | undefined) =>
  removed === undefined || removed.length === 0 ? {} : { redacted: [...removed] };
