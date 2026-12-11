// WARNING: The discipline is in the lines: `claimed:` keeps a claim from reading as a pass, and `missing` is always emitted.
import * as Str from "effect/String";
import { HAND_OVER_WORKFLOW, handOverLine } from "./task-hand-over";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { CommandLine } from "effect/process";
import type { Ref } from "./evaluator";
import { recipientOf } from "./actions";
import type { Action } from "./actions";

export type Tone = "plain" | "dim" | "bad" | "accent";

export interface Line {
  text: string;
  tone: Tone;
  depth: number;
}

export function refText(ref: Ref) {
  const where = Arr.join(
    Arr.map([ref.path, ref.line === undefined ? "" : `:${ref.line}`], (part) =>
      part === null || part === undefined ? "" : globalThis.String(part),
    ),
    "",
  );
  return Arr.join(
    Arr.filter([ref.kind, where === "" ? (ref.sha ?? "") : where], (part) => part !== ""),
    " ",
  );
}

// oxlint-disable-next-line effecttsgo/prefer-effect-string -- Effect repeat would remove RangeError validation for negative indentation.
export const asText = (entry: Line) => `${"  ".repeat(entry.depth)}${entry.text}`;

function everyNewRunIn(workspace: string) {
  return `what every new Run in workspace ${workspace} begins with`;
}

const commandLine = (command: {
  readonly executable: string;
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
}) => `${CommandLine.display([command.executable, ...command.argv])} (in ${command.cwd})`;

const named = (fields: Record<string, string>) =>
  Arr.map(Rec.toEntries(fields), ([name, value]) => `${name}=${value}`);

export function describeAction(action: Action) {
  switch (action.kind) {
    case "deliver":
      return `deliver to ${recipientOf(action)} (${action.mode}): ${action.text}`;
    case "update_intent":
      return `${action.change} on ${action.run}'s intent: ${action.patch}`;
    case "set_verification":
      return action.command === undefined
        ? `withdraw ${action.run}'s check ${action.name}`
        : `let Collie run ${action.name} for ${action.run}: ${commandLine(action.command)}`;
    case "remember_verification":
      return `keep ${action.run}'s checks for every later Run in its repository${action.replace === true ? ", replacing what is kept there" : ""}`;
    // WARNING: Always name the workspace: a line without it asks a yes to a change nobody could see.
    case "update_defaults":
      return action.change === "remove-constraint"
        ? `remove the constraint ${action.text} from ${everyNewRunIn(action.workspace)}`
        : `add to ${everyNewRunIn(action.workspace)}: ${action.text}`;
    case "fork_definition":
      return `fork ${action.what} ${action.name} as ${action.as} in the ${action.layer ?? "user"} layer`;
    case "home_cleanup":
      return "forget Tasks whose workspace is gone";
    case "cleanup":
      return "sweep now: remove what Collie made that nothing needs any more, as `collie cleanup` lists it";
    case "upgrade":
      return "upgrade this installation of Collie";
    case "onboard":
      return `onboard this Machine: install or repair what Collie needs here${action.skip?.length ? `, without ${Arr.join(action.skip, " and ")}` : ""}`;
    case "hold":
      return action.until === undefined
        ? `hold ${action.run}`
        : `hold ${action.run} until ${action.until}`;
    case "ask_human":
      return `ask you: ${action.question}`;
    case "none":
      return `do nothing: ${action.why}`;
    case "start": {
      const where =
        action.workspace === undefined
          ? "no workspace named, so it will be refused"
          : `workspace ${action.workspace}`;
      // WARNING: Inputs are shown too: a yes to a workflow name alone approves a plan nobody read.
      const on = named(action.inputs);
      const decided = named(action.decisions ?? {});
      const checks = Arr.map(action.verify ?? [], (spec) => `${spec.name}: ${commandLine(spec)}`);
      return Arr.join(
        [
          `start ${action.workflow} in ${where}`,
          ...(on.length === 0 ? [] : [`on ${Arr.join(on, ", ")}`]),
          ...(decided.length === 0 ? [] : [`with ${Arr.join(decided, ", ")} already decided`]),
          ...(checks.length === 0 ? [] : [`letting Collie run ${Arr.join(checks, "; ")}`]),
        ],
        " ",
      );
    }
    case "task_start": {
      const on = named(action.inputs ?? {});
      return Arr.join(
        [
          `${handOverLine(action.task, action.revision)} with ${action.workflow ?? HAND_OVER_WORKFLOW}`,
          `in ${action.workspace ?? "the checkout it planned in"}`,
          ...(on.length === 0 ? [] : [`on ${Arr.join(on, ", ")}`]),
        ],
        " ",
      );
    }
    default:
      return Str.trim(`${action.kind} ${"run" in action ? action.run : ""}`);
  }
}

export interface RunMarks {
  tryIt: boolean;
  drift: boolean;
  held: boolean;
  override: boolean;
  unattributed: boolean;
  proposal: boolean;
}

export type Marks = Readonly<Record<string, RunMarks>>;
