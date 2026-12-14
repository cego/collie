// WARNING: no Bun-only import: the view bundles this module.
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Option from "effect/Option";
import { pipe } from "effect/Function";
import type { FileDiffMetadata, SelectedLineRange, SelectionSide } from "@pierre/diffs";

export interface PlanAnchor {
  readonly _tag: "Plan";
  readonly file: string;
  readonly quote: string;
  // WARNING: set only for another Run's plan, such as a source Run's opened from Task Evidence.
  readonly run?: string;
}

export interface DiffAnchor {
  readonly _tag: "Diff";
  readonly path: string;
  readonly side: SelectionSide;
  readonly first: number;
  readonly last: number;
  readonly lines: ReadonlyArray<string>;
  readonly of?: { readonly mr: string; readonly head: string; readonly label?: string };
}

export type Anchor = PlanAnchor | DiffAnchor;

// WARNING: a draft with no kind, as one kept from before kinds, is a comment.
export type Kind = "comment" | "replace" | "delete";

export interface Draft {
  readonly id: string;
  readonly anchor: Anchor;
  readonly kind?: Kind;
  // WARNING: the replacement for a replace, the reason (possibly empty) for a delete.
  readonly text: string;
}

export const addDraft = (drafts: ReadonlyArray<Draft>, draft: Draft) => [...drafts, draft];

export const editDraft = (drafts: ReadonlyArray<Draft>, id: string, text: string) =>
  Arr.map(drafts, (draft) => (draft.id === id ? { ...draft, text } : draft));

export const removeDraft = (drafts: ReadonlyArray<Draft>, id: string) =>
  Arr.filter(drafts, (draft) => draft.id !== id);

export const clearSent = (drafts: ReadonlyArray<Draft>, sent: ReadonlyArray<Draft>) =>
  Arr.filter(
    drafts,
    (draft) => !Arr.some(sent, (one) => one.id === draft.id && one.text === draft.text),
  );

export const planAnchor = (file: string, selected: string, run?: string) => {
  if (Str.trim(selected) === "") {
    return null;
  }
  const anchor: PlanAnchor =
    run === undefined
      ? { _tag: "Plan", file, quote: selected }
      : { _tag: "Plan", file, quote: selected, run };
  return anchor;
};

const hunkAt = (file: FileDiffMetadata, line: number, side: SelectionSide) =>
  Option.getOrUndefined(
    Arr.findFirst(
      Arr.map(file.hunks, (hunk) =>
        side === "additions"
          ? { start: hunk.additionStart, count: hunk.additionCount, index: hunk.additionLineIndex }
          : { start: hunk.deletionStart, count: hunk.deletionCount, index: hunk.deletionLineIndex },
      ),
      ({ start, count }) => line >= start && line < start + count,
    ),
  );

export const inHunks = (file: FileDiffMetadata, line: number, side: SelectionSide) =>
  hunkAt(file, line, side) !== undefined;

const textAt = (file: FileDiffMetadata, line: number, side: SelectionSide) => {
  const hunk = hunkAt(file, line, side);
  if (hunk === undefined) {
    return [];
  }
  const text = (side === "additions" ? file.additionLines : file.deletionLines)[
    hunk.index + line - hunk.start
  ];
  return text === undefined ? [] : [pipe(text, Str.replace(/\r?\n$/, ""))];
};

// WARNING: a selection crossing to the other side anchors its first line alone, since the two sides number apart.
export const diffAnchor: (
  path: string,
  range: SelectedLineRange,
  file: FileDiffMetadata,
) => DiffAnchor = (path, range, file) => {
  const side = range.side ?? "additions";
  const end = (range.endSide ?? side) === side ? range.end : range.start;
  const first = Math.min(range.start, end);
  const last = Math.max(range.start, end);
  const lines: Array<string> = [];
  for (let line = first; line <= last; line++) {
    lines.push(...textAt(file, line, side));
  }
  return { _tag: "Diff", path, side, first, last, lines };
};

const QUOTE_MAX = 300;

const quoted = (quote: string) => {
  const head = Math.ceil((QUOTE_MAX - 1) / 2);
  const cut =
    quote.length <= QUOTE_MAX
      ? quote
      : `${pipe(quote, Str.slice(0, head))}…${pipe(quote, Str.slice(quote.length - (QUOTE_MAX - 1 - head)))}`;
  return Arr.join(
    Arr.map(Str.split(cut, "\n"), (line) => `> ${line}`),
    "\n",
  );
};

export const quoteOf = (anchor: Anchor) =>
  anchor._tag === "Plan" ? anchor.quote : Arr.join(anchor.lines, "\n");

export const locationOf = (anchor: Anchor, manyMrs = false) => {
  if (anchor._tag === "Plan") {
    return anchor.run === undefined
      ? `the plan's \`${anchor.file}\``
      : `\`${anchor.file}\` in the plan of Run ${anchor.run}`;
  }
  const lines = anchor.first === anchor.last ? `${anchor.first}` : `${anchor.first}-${anchor.last}`;
  const on = manyMrs && anchor.of?.label !== undefined ? ` on ${anchor.of.label}` : "";
  const change = anchor.of === undefined ? "" : `${on} in ${anchor.of.mr} at ${anchor.of.head}`;
  return `\`${anchor.path}:${lines}\`${anchor.side === "deletions" ? " (as it was)" : ""}${change}`;
};

export const counted = (drafts: ReadonlyArray<Draft>) =>
  `${drafts.length} review comment${drafts.length === 1 ? "" : "s"}`;

const wanted = (draft: Draft) => {
  switch (draft.kind) {
    case "replace":
      return `Replace it with:\n${draft.text}`;
    case "delete":
      return draft.text === "" ? "Delete this." : `Delete this. ${draft.text}`;
    default:
      return draft.text;
  }
};

export const compose = (drafts: ReadonlyArray<Draft>, manyMrs = false) => {
  const count = counted(drafts);
  const items = Arr.map(
    drafts,
    (draft, at) =>
      `${at + 1}. ${locationOf(draft.anchor, manyMrs)}\n${quoted(quoteOf(draft.anchor))}\n\n${wanted(draft)}`,
  );
  const message = [
    `${count} from the human in Desktop. Each names where it is, quotes what it is about, then says what they want.`,
    ...items,
  ];
  // WARNING: another Run's plan is quoted as context; the recipient revises only its own.
  if (Arr.some(drafts, (draft) => draft.anchor._tag === "Plan" && draft.anchor.run === undefined)) {
    message.push(
      "Revise the plan and tickets where these comments call for changes. Preserve the Run's scope and constraints. Leave its next-choice menu unanswered.",
    );
  }
  return Arr.join(message, "\n\n");
};
