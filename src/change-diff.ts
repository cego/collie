import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import type { ChangeDiffRead, ChangeFile } from "./board-model";
import { DEFAULT_LINES, linesError, linesOf } from "./text-lines";

export interface ChangeDiffAsked {
  readonly mr: string;
  readonly file?: string;
  readonly start?: number;
  readonly count?: number;
}

const LINE_CHARS = 400;

const cut = (line: string) =>
  line.length <= LINE_CHARS
    ? line
    : `${pipe(line, Str.slice(0, LINE_CHARS))}… (${line.length - LINE_CHARS} more characters)`;

const page = (what: string, text: string, asked: ChangeDiffAsked) => {
  const read = linesOf(what, text, {
    start: asked.start ?? 1,
    count: asked.count ?? DEFAULT_LINES,
    search: null,
  });
  return [
    `${what} ${read.from}–${read.to} of ${read.total}${read.next === null ? "" : `; the rest from start ${read.next}`}.`,
    ...Arr.map(read.lines, (one) => cut(one.text)),
  ];
};

const counts = (file: ChangeFile) =>
  file.added === null || file.removed === null ? "" : ` +${file.added} -${file.removed}`;

const named = (file: ChangeFile) =>
  `${file.status} ${file.oldPath === file.path ? "" : `${file.oldPath} → `}${file.path}`;

const fileLine = (file: ChangeFile) =>
  `- ${named(file)}${counts(file)}${file.omitted === null ? "" : `: not shown, ${file.omitted}`}`;

export const changeDiffText = (asked: ChangeDiffAsked, read: ChangeDiffRead) => {
  const refused = linesError({
    start: asked.start ?? 1,
    count: asked.count ?? DEFAULT_LINES,
    search: null,
  });
  if (refused !== null) {
    return refused;
  }
  if (read._tag === "Unavailable") {
    return `${asked.mr} could not be read: ${read.reason}.${read.transient === true ? " Asking again may answer." : ""}`;
  }
  const at = `${asked.mr} at ${read.head}`;
  if (asked.file === undefined) {
    return Arr.join(
      [
        `${at}, base ${read.base}, start ${read.start}: ${read.files.length} file(s).`,
        ...(read.omitted === null ? [] : [`Not every file is here: ${read.omitted}.`]),
        ...page("Files", Arr.join(Arr.map(read.files, fileLine), "\n"), asked),
        `Give file for one file's patch, and head ${read.head} to keep reading this revision.`,
      ],
      "\n",
    );
  }
  const file = Arr.findFirst(
    read.files,
    (one) => one.path === asked.file || one.oldPath === asked.file,
  );
  if (file._tag === "None") {
    return `${at} has no file ${asked.file}; without file its files are listed.`;
  }
  const one = file.value;
  return one.omitted === null
    ? Arr.join(
        [`${at}: ${named(one)}${counts(one)}`, ...page(one.path + ": lines", one.patch, asked)],
        "\n",
      )
    : `${at}: ${one.path} is not shown: ${one.omitted}`;
};
