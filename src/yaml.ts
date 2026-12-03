import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import { Data, Result, Schema } from "effect";
import * as Yaml from "effect/encoding/Yaml";
import { stringifyJson } from "./json";

export type YamlScalar = string | number | boolean | null;
export type YamlValue = YamlScalar | YamlMap | ReadonlyArray<YamlValue>;
export interface YamlMap {
  [key: string]: YamlValue;
}

export const YamlValueSchema: Schema.Codec<YamlValue> = Schema.suspend(() =>
  Schema.Union([
    Schema.String,
    Schema.Finite,
    Schema.Boolean,
    Schema.Null,
    Schema.Array(YamlValueSchema),
    YamlMapSchema,
  ]),
);
export const YamlMapSchema: Schema.Codec<YamlMap> = Schema.Record(Schema.String, YamlValueSchema);
export const YamlValueJsonSchema = Schema.fromJsonString(YamlValueSchema);

export class YamlError extends Data.TaggedError("YamlError")<{ message: string }> {}

const isStringMap = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

export function isYamlMap(value: YamlValue | undefined): value is YamlMap {
  return value !== undefined && value !== null && !Arr.isArray(value) && isStringMap(value);
}

const KEY = /^("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_][A-Za-z0-9_./-]*)[ \t]*:([ \t].*)?\r?$/;
const PROPERTIES = /^(?:[ \t]+[!&][^ \t]+)+/;
const INLINE_COMMENT =
  /^(?:[ \t]*(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|(?![ \t"'#]).*?))?([ \t]+#.*)$/;

export function parseYaml(src: string) {
  const parsed = Result.getOrThrowWith(
    Yaml.parse(src),
    (error) => new YamlError({ message: error.message }),
  );
  // WARNING: The parser produces only these scalars, arrays and string-keyed maps.
  return parsed as YamlValue;
}

const BARE = /^[A-Za-z0-9_](?:[A-Za-z0-9_./ -]*[A-Za-z0-9_./-])?$/;

// WARNING: bare only where the parser reads it back unchanged: true, 5 and ~ must be quoted.
export function yamlScalar(value: string) {
  return BARE.test(value) && parseYaml(value) === value ? value : stringifyJson(value);
}

function unquote(raw: string) {
  if (pipe(raw, Str.startsWith('"')) && pipe(raw, Str.endsWith('"')) && raw.length > 1) {
    return pipe(raw, Str.slice(1, -1), Str.replaceAll(/\\(.)/g, "$1"));
  }
  if (pipe(raw, Str.startsWith("'")) && pipe(raw, Str.endsWith("'")) && raw.length > 1) {
    return pipe(raw, Str.slice(1, -1));
  }
  return raw;
}

const carriageReturn = (line: string) => (pipe(line, Str.endsWith("\r")) ? "\r" : "");

// WARNING: FENCE must end the block where parseDocument does, or a --- in a block scalar hides a key.
export function setFrontmatterKey(text: string, key: string, value: string) {
  const lines = Str.split(text, "\n");
  const first = lines[0] ?? "";
  const cr = carriageReturn(first);
  const written = `${key}: ${yamlScalar(value)}`;
  if (!FENCE.test(withoutBom(first))) {
    return Arr.join(["---", written, "---", "", text], cr + "\n");
  }
  const close = Option.getOrElse(
    Arr.findFirstIndex(lines, (line, i) => i > 0 && FENCE.test(line)),
    () => -1,
  );
  const end = close < 0 ? lines.length : close;
  const at = Option.getOrElse(
    Arr.findFirstIndex(lines, (line, i) => i > 0 && i < end && topLevelKey(line) === key),
    () => -1,
  );
  if (at < 0) {
    lines.splice(1, 0, written + cr);
  } else {
    const current = lines[at]!;
    const scalar = pipe(KEY.exec(current)?.[2] ?? "", Str.replace(PROPERTIES, ""));
    const comment = INLINE_COMMENT.exec(scalar)?.[1] ?? "";
    lines[at] = written + comment + carriageReturn(current);
  }
  return Arr.join(lines, "\n");
}

function topLevelKey(line: string) {
  if (/^\s/.test(line)) {
    return null;
  }
  const m = KEY.exec(Str.trim(line));
  return m ? unquote(m[1]!) : null;
}

export interface Document {
  data: YamlMap;
  body: string;
}

const FENCE = /^---[ \t]*\r?$/;

function withoutBom(line: string) {
  return pipe(line, Str.replace(/^﻿/, ""));
}

export function parseDocument(text: string) {
  const normalised = withoutBom(text);
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(normalised);
  if (!m) {
    return { data: {}, body: Str.trim(normalised) };
  }
  const parsed = parseYaml(m[1]!);
  // WARNING: a block of only comments parses to null: frontmatter with no keys, not a failed mapping.
  const data = parsed === null ? {} : parsed;
  if (!isYamlMap(data)) {
    throw new YamlError({ message: "frontmatter must be a mapping" });
  }
  return {
    data,
    body: Str.trim(pipe(normalised, Str.slice(m[0].length))),
  };
}
