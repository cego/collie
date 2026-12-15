// WARNING: no Bun-only import: the view bundles this.
import * as Str from "effect/String";
import * as Arr from "effect/Array";
import { pipe } from "effect/Function";
import { Option, Schema, flow, Result } from "effect";
import { isString } from "../../../src/schema";
import { AttachmentPart } from "./attachments";

export const About = Schema.Struct({
  machine: Schema.String,
  task: Schema.String,
  run: Schema.String,
  name: Schema.String,
});
export type About = typeof About.Type;

export const aboutLine = (about: About) => `${about.machine} › ${about.name}`;

const ABOUT =
  '[Desktop: the human sent this message about this card of the board; "this one" means it]';
const AboutJson = Schema.fromJsonString(About);
const decodeAboutJson = Schema.decodeUnknownOption(AboutJson);

export const aboutNote = (about: About) =>
  `${ABOUT}\n${flow(Schema.encodeResult(AboutJson), Result.getOrThrow)(about)}`;

export const fromAboutNote = (text: string) => {
  const [first, json, ...rest] = Str.split(text, "\n");
  return first !== ABOUT || json === undefined || rest.length > 0
    ? null
    : Option.getOrNull(decodeAboutJson(json));
};

export const DESKTOP_SAID = "Desktop noticed, while you were not asked:";

export const FLOCK_ASKS = "The Flock chat asks you, this Project's Manager:";

export type Consulted =
  | { readonly session: string; readonly answer: string }
  | { readonly session: string; readonly unanswered: true }
  | { readonly refused: string };

export const DesktopTurn = Schema.Literals(["started", "ended"]);
export type DesktopTurn = typeof DesktopTurn.Type;

export const Answers = Schema.Record(Schema.String, Schema.String);
export type Answers = typeof Answers.Type;

export const Earlier = Schema.Struct({
  session: Schema.String,
  title: Schema.String,
  at: Schema.Finite,
});
export type Earlier = typeof Earlier.Type;

// WARNING: the Flock's chat names no scope; a Project's or a Task's names the Machine that owns it and its id.
export const ChatScope = Schema.Struct({
  installation: Schema.String,
  id: Schema.String,
  // WARNING: absent is a Project, as #646 saved it.
  kind: Schema.optionalKey(Schema.Literal("task")),
});
export type ChatScope = typeof ChatScope.Type;

// WARNING: the board keys a Project's scope the same way, and "" is the Flock's.
export const scopeKey = (scope: ChatScope | undefined) =>
  scope === undefined
    ? ""
    : `${scope.kind === "task" ? "task:" : ""}${scope.installation}:${scope.id}`;

export const HeldConversation = Schema.Struct({ session: Schema.String, harness: Schema.String });
export type HeldConversation = typeof HeldConversation.Type;

const HARNESS_NAMES = new Map([
  ["antigravity", "Antigravity"],
  ["codex", "Codex"],
  ["opencode", "OpenCode"],
  ["claude", "Claude Code"],
  ["pi", "Pi"],
]);
export const harnessName = (harness: string) => HARNESS_NAMES.get(harness) ?? harness;

export const Conversations = Schema.Struct({
  current: Schema.String,
  earlier: Schema.Array(Schema.Struct({ ...Earlier.fields, harness: Schema.String })),
});
export type Conversations = typeof Conversations.Type;

export const earlierNote = (earlier: Conversations["earlier"], set: string) => {
  const others = [
    ...new Set(
      Arr.flatMap(earlier, ({ harness }) => (harness === set ? [] : [harnessName(harness)])),
    ),
  ];
  if (others.length === 0) {
    return null;
  }
  return others.length === 1
    ? `Opening a ${others[0]} conversation moves the chat to ${others[0]}.`
    : `Opening a ${Arr.join(others, " or ")} conversation moves the chat to its harness.`;
};

const Named = Schema.Struct({
  run: Schema.optionalKey(Schema.String),
  workspace: Schema.optionalKey(Schema.String),
});
const Asked = Schema.Struct({
  ...Named.fields,
  reason: Schema.optionalKey(Schema.String),
  actions: Schema.optionalKey(
    Schema.Array(Schema.Struct({ kind: Schema.String, ...Named.fields })),
  ),
});
const decodeAsked = Schema.decodeUnknownOption(Schema.fromJsonString(Asked));

const split = (id: string) => {
  const at = Option.getOrElse(pipe(id, Str.indexOf(":")), () => -1);
  return at < 0
    ? { machine: null, id }
    : { machine: pipe(id, Str.slice(0, at)), id: pipe(id, Str.slice(at + 1)) };
};

export const toolRow = (name: string, args: string) => {
  const tool = pipe(name, Str.replace(/^mcp__collie__(collie_)?/, ""));
  const asked = Option.getOrElse(decodeAsked(args), () => {
    const returned: typeof Asked.Type = {};
    return returned;
  });
  const ids = Arr.flatMap([asked, ...(asked.actions ?? [])], ({ run, workspace }) =>
    Arr.map(Arr.filter([run, workspace], isString), split),
  );
  const machines = [
    ...new Set(Arr.flatMap(ids, ({ machine }) => (machine === null ? [] : [machine]))),
  ];
  const named = (thing: typeof Named.Type) =>
    Arr.map(Arr.filter([thing.run, thing.workspace], isString), (id) => split(id).id);
  const summary =
    asked.actions === undefined
      ? Arr.join([...named(asked), ...Arr.filter([asked.reason], isString)], " · ")
      : Arr.join(
          Arr.map(asked.actions, (action) => Arr.join([action.kind, ...named(action)], " ")),
          ", ",
        );
  return { tool, machine: machines.length === 0 ? null : Arr.join(machines, ", "), summary };
};

const Part = Schema.Union([
  Schema.Struct({ type: Schema.Literals(["text", "thinking"]), content: Schema.String }),
  AttachmentPart,
  Schema.Struct({
    type: Schema.Literal("tool-call"),
    id: Schema.String,
    name: Schema.String,
    arguments: Schema.String,
    state: Schema.Literal("complete"),
    output: Schema.optionalKey(Schema.String),
  }),
]);

export const ChatMessage = Schema.Struct({
  id: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  parts: Schema.Array(Part),
  metadata: Schema.optionalKey(Schema.Struct({ about: Schema.optionalKey(About) })),
});
export type ChatMessage = typeof ChatMessage.Type;

export const Questions = Schema.Struct({
  questions: Schema.Array(
    Schema.Struct({
      question: Schema.String,
      header: Schema.String,
      options: Schema.Array(
        Schema.Struct({ label: Schema.String, description: Schema.optionalKey(Schema.String) }),
      ),
      multiSelect: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
const decodeQuestions = Schema.decodeUnknownOption(Schema.fromJsonString(Questions));

export const questionsOf = (args: string) =>
  Option.match(decodeQuestions(args), { onNone: () => [], onSome: ({ questions }) => questions });
