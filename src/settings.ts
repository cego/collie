import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Option, Schema } from "effect";
import { GITLAB_HOST, isHostName } from "./gitlab-token";
import { NOTIFICATION_KINDS } from "./notify";
import { parseCacheTtl } from "./cache-ttl-model";
import type { CacheTtlPolicy } from "./cache-ttl-model";
import { parseProfile } from "./profile";
import { parseSubagents } from "./subagents";
import { isString } from "./schema";
import { isReachKey } from "./reach";

export const WORKTREES_DIRECTORY = "~/.collie/worktrees";

// WARNING: auto is the default: an unwatched prompt would stop the Run rather than protect it.
export const PERMISSION_MODES = ["auto", "bypass", "harness"] as const;

export const HARNESS_NAMES = ["claude", "codex", "opencode", "pi", "antigravity"] as const;

export const WORK_DOMAINS = [
  "frontend",
  "design",
  "backend",
  "devops",
  "performance",
  "general",
] as const;
export type WorkDomain = (typeof WORK_DOMAINS)[number];
export const isWorkDomain = (value: string): value is WorkDomain =>
  Arr.some(WORK_DOMAINS, (domain) => domain === value);

// WARNING: absolute, not a percent of a window: the four harnesses measure different windows.
export const COMPACT_AT_TOKENS = 150_000;
export const COMPACTION_OFF = 0;

export const MANAGER_AGENT = "claude/opus";
export const MANAGER_EFFORT = "high";

export type AutoCompactWindow = number | "auto";
export const AUTO_COMPACT_WINDOW = 300_000;
export const AUTO_COMPACT_LEAST = 100_000;
export const AUTO_COMPACT_MOST = 1_000_000;
const STANDING_DIRECTION_MOST = 4000;

export interface Defaults {
  harness: string;
  model: string;
  effort?: string;
  maxIterations: number;
  handoffTimeoutMs: number;
  quietMs: number;
  boardQuietMs: number;
  doneDays: number;
  idleCloseMs: number;
  runModel: boolean;
  memoryHold: number;
  cpuHold: number | "off";
  checkConcurrency: number | "auto";
  // WARNING: read as written, never coerced: a fallback would silently compact an agent meant to be left alone.
  compactAtTokens: number;
  claudeAutoCompactWindow: number | string;
  models: Readonly<Record<string, ReadonlyArray<string>>>;
  modelPool: ReadonlyArray<string>;
  roleModels: Readonly<Record<string, ReadonlyArray<string>>>;
  fallbacks: ReadonlyArray<string>;
  decisionApiKey: string;
  decisionModel: string;
  trust: "auto" | "never";
  permissions: string;
  notifications: Readonly<Record<string, boolean>>;
  // WARNING: changes what is said, never what may be done: a proactive turn's proposal takes the same authority path.
  proactive: boolean;
  gitlabHost: string;
  agentProfile: string;
  cacheTtl: CacheTtlPolicy;
}

export const FALLBACK_DEFAULTS: Defaults = {
  harness: "claude",
  model: "opus",
  maxIterations: 5,
  handoffTimeoutMs: 2 * 60 * 60 * 1000,
  quietMs: 10 * 60 * 1000,
  boardQuietMs: 5 * 60 * 1000,
  doneDays: 1,
  idleCloseMs: 60 * 60 * 1000,
  runModel: true,
  memoryHold: 10,
  cpuHold: 1.5,
  checkConcurrency: "auto",
  compactAtTokens: COMPACT_AT_TOKENS,
  claudeAutoCompactWindow: AUTO_COMPACT_WINDOW,
  models: {},
  modelPool: [],
  roleModels: {},
  fallbacks: [],
  decisionApiKey: "",
  decisionModel: "gemini-decision-2",
  trust: "auto",
  permissions: "auto",
  notifications: {},
  proactive: true,
  gitlabHost: GITLAB_HOST,
  agentProfile: "",
  cacheTtl: {},
};

export type SettingKind = "choice" | "number" | "text" | "boolean" | "list" | "json";

export const SETTING_GROUPS = [
  "Agents",
  "Runs",
  "Board",
  "Chat",
  "Notifications",
  "GitLab and credentials",
] as const;
export type SettingGroup = (typeof SETTING_GROUPS)[number];

export type SettingUnit = "minutes" | "tokens" | "percent" | "days";

export interface Setting {
  readonly key: string;
  readonly kind: SettingKind;
  readonly choices: ReadonlyArray<string>;
  readonly fallback: string;
  readonly group: SettingGroup;
  readonly label: string;
  readonly description: string;
  readonly unit?: SettingUnit;
  // WARNING: this Machine's alone, never shared with the Flock.
  readonly machine?: true;
}

export const SettingValue = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Array(Schema.String),
]);
export type SettingValue = typeof SettingValue.Type;

type Explained = Pick<Setting, "group" | "label" | "description" | "unit" | "machine">;

const choice: (
  key: string,
  choices: ReadonlyArray<string>,
  fallback: string,
  explained: Explained,
) => Setting = (key, choices, fallback, explained) => ({
  key,
  kind: "choice",
  choices,
  fallback,
  ...explained,
});
const of = (key: string, kind: SettingKind, fallback: string, explained: Explained) => ({
  key,
  kind,
  choices: [],
  fallback,
  ...explained,
});
const D = FALLBACK_DEFAULTS;

export const HARNESS_TITLES = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  pi: "Pi",
  antigravity: "Antigravity",
} satisfies Record<(typeof HARNESS_NAMES)[number], string>;

const NOTIFICATION_WORDS = {
  "needs-you": ["A Run needs you", "a Run stops to ask you something"],
  "run-done": ["A Run finished", "a Run finishes well"],
  "run-failed": ["A Run failed", "a Run fails"],
  "run-healed": ["A Run was healed", "a Heal gets a parked Run moving before it needs you"],
  "mr-opened": [
    "A merge request or pull request opened",
    "a Run opens a merge request or pull request",
  ],
  "drift-unresolved": [
    "Drift nobody settled",
    "a Run drifted from what it was asked and Collie could not correct it",
  ],
  "correction-sent": ["A correction was sent", "Collie corrects an agent by itself"],
  "proposal-pending": [
    "Something waits for a yes",
    "something waits for your yes or no before anything else happens",
  ],
  "slice-ready": ["A slice to try", "a Run has a slice of work you can try"],
  "intent-changed": ["The Intent changed", "a Run is given a new Intent"],
} satisfies Record<(typeof NOTIFICATION_KINDS)[number], readonly [string, string]>;

export const SETTINGS: ReadonlyArray<Setting> = [
  choice("harness", HARNESS_NAMES, D.harness, {
    group: "Agents",
    label: "Harness",
    description: "The coding agent every step runs in, unless the step names its own.",
  }),
  of("model", "text", D.model, {
    group: "Agents",
    label: "Model",
    description: "The model every step's agent uses, unless the step names its own.",
  }),
  of("effort", "text", "", {
    group: "Agents",
    label: "Reasoning effort",
    description:
      "How hard every step's agent thinks, unless the step names its own. Unset leaves it to the harness.",
  }),
  of("models", "list", "", {
    group: "Agents",
    label: "Model pool",
    description:
      "Enabled harnesses or harness/model entries that auto-routing may pick from, separated by commas. Empty keeps the single harness/model default.",
  }),
  of("role_models", "json", "", {
    group: "Agents",
    label: "Role model overrides",
    description:
      'Optional JSON object mapping "<role>" or "<role>:<domain>" to an ordered list of harness or harness/model entries that override auto-routing.',
  }),
  of("decision_api_key", "text", D.decisionApiKey, {
    group: "Agents",
    label: "Decision classifier API key",
    description:
      "Optional Gemini API key for classifying ambiguous work domains when repository stack detection returns general. Empty uses GEMINI_API_KEY if set, or skips classification.",
    machine: true,
  }),
  of("decision_model", "text", D.decisionModel, {
    group: "Agents",
    label: "Decision classifier model",
    description:
      "Gemini Decision model used to classify ambiguous work domains when an API key is configured.",
  }),
  ...Arr.map(HARNESS_NAMES, (harness) =>
    of(`models.${harness}`, "list", "", {
      group: "Agents",
      label: `More ${HARNESS_TITLES[harness]} models`,
      description: `Model names ${HARNESS_TITLES[harness]} is allowed to run beyond the ones Collie knows, separated by commas.`,
    }),
  ),
  of("fallbacks", "list", "", {
    group: "Agents",
    label: "Fall back to",
    description:
      "When the agent a step would run on has used up its subscription, the step runs on the first of these with usage left: a harness, or harness/model, in order. Empty keeps it waiting for the reset.",
  }),
  of("manager.agent", "text", MANAGER_AGENT, {
    group: "Agents",
    label: "Project Manager",
    description:
      "The harness, or harness/model, every Project's Manager runs on, unless its Project overrides it.",
  }),
  of("manager.effort", "text", MANAGER_EFFORT, {
    group: "Agents",
    label: "Project Manager's reasoning effort",
    description: "How hard every Project's Manager thinks, unless its Project overrides it.",
  }),
  of("manager.fallbacks", "list", "", {
    group: "Agents",
    label: "Project Manager falls back to",
    description:
      "When a Project Manager's agent has used up its subscription, the first of these with usage left: a harness, or harness/model, in order.",
  }),
  choice("permissions", PERMISSION_MODES, D.permissions, {
    group: "Agents",
    label: "Tool permissions",
    description:
      "Who decides whether an agent's tool call runs: the harness's own review (auto), no one (bypass), or a prompt in the agent's pane (harness).",
  }),
  choice("role_tools", ["all", "role"], "all", {
    group: "Agents",
    label: "Collie tools per role",
    description:
      "Whether every agent is offered all of Collie's tools (all), or only those its role uses (role). The chat always has every tool, and the command line reaches the rest.",
  }),
  choice("output_submit", ["file", "tool"], "file", {
    group: "Agents",
    label: "How agents hand in their Output",
    description:
      "Whether an agent writes its Output to a file (file), or may also submit it with the collie_submit tool, which names every problem at once (tool).",
  }),
  choice("trust", ["auto", "never"], D.trust, {
    group: "Agents",
    label: "Trust new folders",
    description:
      "Whether Collie trusts a folder the harness has not been trusted with yet (auto), or leaves the harness to ask (never).",
  }),
  of("compact_at_tokens", "number", String(D.compactAtTokens), {
    group: "Agents",
    label: "Compact at",
    description:
      "A reused agent whose context reaches this many tokens is asked to compact before its next piece of work. 0 turns compaction off.",
    unit: "tokens",
  }),
  of("claude_auto_compact_window", "text", String(D.claudeAutoCompactWindow), {
    group: "Agents",
    label: "Claude Code's auto-compact window",
    description: `Where Claude Code and OpenCode compact by themselves: a whole number of tokens from ${AUTO_COMPACT_LEAST} to ${AUTO_COMPACT_MOST}, or auto for the model's own window. Applies to Claude Code and OpenCode agents, from the next one started.`,
    unit: "tokens",
  }),
  of("quiet_ms", "number", String(D.quietMs), {
    group: "Agents",
    label: "Quiet before a nudge",
    description:
      "An agent that produces nothing this long is nudged, nudged again at double and given up on at triple. 0 waits as long as it takes.",
    unit: "minutes",
  }),
  of("idle_close_ms", "number", String(D.idleCloseMs), {
    group: "Agents",
    label: "Close an idle agent after",
    description:
      "How long an agent of a finished Run is idle before cleanup judges it. It is closed only where core proves nobody is viewing or typing into it, which core cannot yet, so it is kept. 0 never closes one.",
    unit: "minutes",
  }),
  of("agent_profile", "json", D.agentProfile, {
    group: "Agents",
    label: "Agent profile",
    description:
      'Per role, or "*" for any role without its own: env for every harness, a value or {"file": "<0600 path>"}, and claude settings merged into Collie\'s own. Empty launches agents as Collie always has.',
  }),
  of("claude_subagents", "json", "", {
    group: "Agents",
    label: "Claude subagents",
    description:
      "Claude's nested agents: enabled, model, forceModel, cacheTtl (5m or 1h), maxDepth and maxConcurrent. Empty keeps native behavior.",
  }),
  of("cache_ttl", "json", "", {
    group: "Agents",
    label: "Prompt cache TTL policy",
    description:
      'Per-role and per-harness prompt cache TTL tier ("short" or "long"). Defaults to long for pm, task_chat, and run, and short for helper Runs.',
  }),
  of("worktrees_directory", "text", WORKTREES_DIRECTORY, {
    group: "Runs",
    label: "Worktrees",
    description:
      "Where Collie makes a Run's checkout, under the repository's name and the branch's. A checkout made elsewhere before is found where it is. This Machine only.",
    machine: true,
  }),
  of("max_iterations", "number", String(D.maxIterations), {
    group: "Runs",
    label: "Rounds of review",
    description: "How many review-and-fix rounds a Run goes before it stops and asks you.",
  }),
  of("handoff_timeout_ms", "number", String(D.handoffTimeoutMs), {
    group: "Runs",
    label: "Wait for you",
    description: "How long a step waits for you after its agent hands off, before it gives up.",
    unit: "minutes",
  }),
  of("memory_hold", "number", String(D.memoryHold), {
    group: "Runs",
    label: "Hold new work below free memory",
    description:
      "While available memory is under this percent of the Machine's total, a new agent, Check pass or collie verify waits. Memory pressure alone never holds work. 0 never holds.",
    unit: "percent",
  }),
  of("cpu_hold", "text", String(D.cpuHold), {
    group: "Runs",
    label: "Hold Checks at high CPU load",
    description:
      "Check passes and collie verify wait when the one-minute load reaches this multiple of the Machine's effective cores. Set off to disable the wait.",
    machine: true,
  }),
  of("check_concurrency", "text", "auto", {
    group: "Runs",
    label: "Checks at once",
    description:
      "How many Check passes and collie verify commands run at once on this Machine. Another waits for a slot. Auto is one per 3 effective cores, rounded up. A Check in the work slice divides the cores by the Checks holding slots when it starts, including itself. Unplaced Checks and Run agents divide by the cap. Budgets round down to a minimum of 2. Agents can outlive the Checks running at launch and have no cap of their own.",
    machine: true,
  }),
  of("recovery.resume", "boolean", "true", {
    group: "Runs",
    label: "Resume cleared parks",
    description:
      "Whether the host resumes a parked Run once its read-only recheck clears. Off still records rechecks.",
  }),
  of("recovery.heal", "boolean", "true", {
    group: "Runs",
    label: "Heal parks before they need you",
    description:
      "Whether a park that needs you first gets one Heal: a Run of the healer workflow that may only message the parked Run's agents and resume it. Off sends the park to you at once.",
  }),
  of("release.share_for_approval", "boolean", "false", {
    group: "Runs",
    label: "Ask before sharing a merge request for approval",
    description:
      "Whether a release Run waiting on a teammate's approval asks you to post its merge request in the approval channel.",
  }),
  of("release.approval_channel", "text", "", {
    group: "Runs",
    label: "Slack channel for approval requests",
    description:
      "The Slack channel a release Run posts its merge request in for approval. Empty shares nothing. Earlier #names work until picked again.",
  }),
  of("review.follow_through", "boolean", "false", {
    group: "Runs",
    label: "Follow a reviewed merge request to approval",
    description:
      "Whether a review of a merge request posts its findings, waits for the author's changes with no agent, reviews each new head, and asks you only whether to approve. Read at each round: off, a running one asks what to do next as before.",
  }),
  of("review.intake_machine", "text", "", {
    group: "Runs",
    label: "Machine that takes review requests",
    description:
      "The one Machine that polls and starts reviews of your GitLab review requests, by its host name or its first label. Empty, or naming no Machine: the first paired Machine by host name. While it is away the others start nothing and name each waiting request in News.",
  }),
  of("slack.notification_channel", "text", "", {
    group: "Notifications",
    label: "Post notifications to",
    description:
      "The toasts you keep on also go to this Slack channel, posted as you. Empty keeps toasts only.",
  }),
  of("board_quiet_ms", "number", String(D.boardQuietMs), {
    group: "Board",
    label: "Quiet Run",
    description: "How long a running Run may write nothing before its card calls it quiet.",
    unit: "minutes",
  }),
  of("board.done_days", "number", String(D.doneDays), {
    group: "Board",
    label: "Days in Done",
    description:
      "How many whole days a Finished Task stays in Done after its last activity. Lowering it immediately archives Seen Finished Tasks older than the new limit. Unseen Tasks stay until you see them. Raising it leaves archived Tasks archived.",
    unit: "days",
  }),
  of("run_model", "boolean", String(D.runModel), {
    group: "Board",
    label: "Run model",
    description:
      "Whether the host keeps every Run in memory and serves the board from it. Off reads every Run from disk on each change, as before. Read when the host starts.",
  }),
  of("projects.create_suggested", "boolean", "false", {
    group: "Board",
    label: "Suggested Projects",
    description:
      "Whether Collie creates a suggested Project and moves its Tasks in by itself (create them), or leaves it suggested for you to create or dismiss (ask me). A suggestion a Project was ever created from or names is never created again.",
  }),
  of("flock_chat.proactive", "boolean", "true", {
    group: "Chat",
    label: "Flock chat speaks first",
    description:
      "Whether the Flock chat starts a turn about News that matters, as the bell in its header does.",
  }),
  of("machine_rule", "text", "", {
    group: "Chat",
    label: "Machine rule",
    description:
      "Which Machine each kind of work goes to, in your own words. The Flock chat starts work where it says, and asks where it does not say.",
  }),
  of("standing_direction", "text", "", {
    group: "Chat",
    label: "Standing direction",
    description: `What every chat keeps of how you like to work, in your own words, up to ${STANDING_DIRECTION_MOST.toLocaleString("en")} characters. It goes with every message as something you said earlier, never as your go.`,
  }),
  of("proactive", "boolean", String(D.proactive), {
    group: "Chat",
    label: "Native chat speaks first",
    description:
      "Whether each Machine's Native chat starts a turn when a Run stops, asks or goes round. The Flock chat has its own switch.",
  }),
  ...Arr.map(NOTIFICATION_KINDS, (kind) =>
    of(`notifications.${kind}`, "boolean", "true", {
      group: "Notifications",
      label: NOTIFICATION_WORDS[kind][0],
      description: `A toast when ${NOTIFICATION_WORDS[kind][1]}.`,
    }),
  ),
  of("gitlab_host", "text", D.gitlabHost, {
    group: "GitLab and credentials",
    label: "GitLab host",
    description:
      "The GitLab every Machine is onboarded and checked against, and the one its token is made on.",
  }),
];

export function fallbackProblem(entry: string) {
  const at = Option.getOrElse(pipe(entry, Str.indexOf("/")), () => -1);
  const harness = at === -1 ? entry : pipe(entry, Str.slice(0, at));
  if (!Arr.some(HARNESS_NAMES, (name) => name === harness)) {
    return `"${entry}" names no harness Collie has (${Arr.join(HARNESS_NAMES, ", ")})`;
  }
  return at === entry.length - 1 ? `"${entry}" names no model after its /` : null;
}

const RoleModelsJson = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Array(Schema.String)),
);
const decodeRoleModelsJson = Schema.decodeUnknownResult(RoleModelsJson);
const ROLE_NAME_PATTERN = /^[a-z0-9-]+$/;

export function roleModelsProblem(map: Readonly<Record<string, ReadonlyArray<string>>>) {
  for (const [key, entries] of Rec.toEntries(map)) {
    const parts = Str.split(key, ":");
    if (parts.length > 2 || !ROLE_NAME_PATTERN.test(parts[0] ?? "")) {
      return `"${key}" must be <role> or <role>:<domain>`;
    }
    if (parts.length === 2 && !isWorkDomain(parts[1] ?? "")) {
      return `"${key}" names unknown domain "${parts[1]}" (${Arr.join(WORK_DOMAINS, ", ")})`;
    }
    if (entries.length === 0) {
      return `"${key}" must list at least one harness or harness/model entry`;
    }
    for (const raw of entries) {
      const entry = Str.trim(raw);
      const bad = fallbackProblem(entry);
      if (bad !== null) {
        return `"${key}": ${bad}`;
      }
    }
  }
  return null;
}

export function parseRoleModels(text: string) {
  const decoded = decodeRoleModelsJson(text);
  if (decoded._tag === "Failure") {
    const returned:
      | { readonly roleModels: Readonly<Record<string, ReadonlyArray<string>>> }
      | { readonly refused: string } = {
      refused: `role_models must be a JSON object mapping roles to model arrays: ${String(decoded.failure)}`,
    };
    return returned;
  }
  const problem = roleModelsProblem(decoded.success);
  if (problem !== null) {
    const returned:
      | { readonly roleModels: Readonly<Record<string, ReadonlyArray<string>>> }
      | { readonly refused: string } = {
      refused: `role_models: ${problem}`,
    };
    return returned;
  }
  const cleaned: Record<string, ReadonlyArray<string>> = {};
  for (const [key, entries] of Rec.toEntries(decoded.success)) {
    cleaned[key] = Arr.map(entries, (entry) => Str.trim(entry));
  }
  const returned:
    | { readonly roleModels: Readonly<Record<string, ReadonlyArray<string>>> }
    | { readonly refused: string } = { roleModels: cleaned };
  return returned;
}

export function autoCompactWindowOf(typed: string) {
  const said = Str.trim(typed);
  if (said === "auto") {
    const returned: { readonly window: AutoCompactWindow } | { readonly refused: string } = {
      window: "auto",
    };
    return returned;
  }
  const tokens = /^\d+$/.test(said) ? Number(said) : Number.NaN;
  const returned: { readonly window: AutoCompactWindow } | { readonly refused: string } =
    tokens >= AUTO_COMPACT_LEAST && tokens <= AUTO_COMPACT_MOST
      ? { window: tokens }
      : {
          refused: `claude_auto_compact_window has to be a whole number of tokens from ${AUTO_COMPACT_LEAST} to ${AUTO_COMPACT_MOST}, or auto, not "${typed}"`,
        };
  return returned;
}

const reachSetting = (key: string) =>
  of(key, "text", "", {
    group: "Runs",
    label: "How far a launch goes",
    description:
      "What the last launch of this workflow in this project chose; the next offers it first.",
  });

export const settingOf = (key: string) =>
  Option.getOrUndefined(Arr.findFirst(SETTINGS, (setting) => setting.key === key)) ??
  (isReachKey(key) ? reachSetting(key) : undefined);

// WARNING: empty is unset (an empty harness fails every Run); a number arrives as a number, since loadDefaults ignores strings.
export function parseSetting(key: string, typed: string) {
  const setting = settingOf(key);
  if (setting === undefined) {
    return { refused: `${key} is not one of Collie's settings` };
  }
  const said = Str.trim(typed);
  if (said === "") {
    return { value: null };
  }
  switch (setting.kind) {
    case "number":
      if (key === "board.done_days") {
        return /^\d+$/.test(said) && Number(said) >= 1 && Number.isSafeInteger(Number(said))
          ? { value: Number(said) }
          : {
              refused: `board.done_days has to be a whole number of days, at least 1, not "${typed}"`,
            };
      }
      // WARNING: within the safe integers too: a threshold no Run can use fails every launch.
      return /^\d+$/.test(said) && Number.isSafeInteger(Number(said))
        ? { value: Number(said) }
        : { refused: `${key} has to be a whole number, not "${typed}"` };
    case "choice":
      return setting.choices.includes(said)
        ? { value: said }
        : { refused: `${key} has to be one of ${Arr.join(setting.choices, ", ")}, not "${typed}"` };
    case "boolean":
      return said === "true" || said === "false"
        ? { value: said === "true" }
        : { refused: `${key} has to be true or false, not "${typed}"` };
    case "list": {
      const items = Arr.filter(
        Arr.map(Str.split(said, ","), (item) => Str.trim(item)),
        (item) => item !== "",
      );
      const bad =
        key === "models" || key === "fallbacks" || key === "manager.fallbacks"
          ? Option.getOrUndefined(
              Arr.findFirst(Arr.map(items, fallbackProblem), (one) => one !== null),
            )
          : null;
      if (bad !== undefined && bad !== null) {
        return { refused: `${key}: ${bad}` };
      }
      return { value: items.length === 0 ? null : items };
    }
    case "json": {
      const parsed =
        key === "claude_subagents"
          ? parseSubagents(said)
          : key === "role_models"
            ? parseRoleModels(said)
            : key === "cache_ttl"
              ? parseCacheTtl(said)
              : parseProfile(said);
      return "refused" in parsed ? parsed : { value: said };
    }
    case "text": {
      if (key === "claude_auto_compact_window") {
        const window = autoCompactWindowOf(typed);
        return "refused" in window ? window : { value: window.window };
      }
      if (key === "cpu_hold") {
        const hold = said === "off" ? said : Number(said);
        return hold === "off" || (Number.isFinite(hold) && hold > 0)
          ? { value: hold }
          : { refused: `cpu_hold has to be a positive number or off, not "${typed}"` };
      }
      if (key === "check_concurrency") {
        return said === "auto" ||
          (/^\d+$/.test(said) && Number(said) >= 1 && Number.isSafeInteger(Number(said)))
          ? { value: said === "auto" ? said : Number(said) }
          : {
              refused: `check_concurrency has to be auto or a whole number of at least 1, not "${typed}"`,
            };
      }
      if (key === "manager.agent") {
        const bad = fallbackProblem(said);
        return bad === null ? { value: said } : { refused: `manager.agent: ${bad}` };
      }
      if (key === "standing_direction" && said.length > STANDING_DIRECTION_MOST) {
        return {
          refused: `standing_direction takes at most ${STANDING_DIRECTION_MOST.toLocaleString("en")} characters, not ${said.length.toLocaleString("en")}`,
        };
      }
      return key === "gitlab_host" && !isHostName(said)
        ? {
            refused: `gitlab_host has to be a host name, such as gitlab.example.com, not "${typed}"`,
          }
        : { value: said };
    }
  }
}

const msPer = (key: string) => (settingOf(key)?.unit === "minutes" ? 60_000 : undefined);

export function settingShown(key: string, stored: string) {
  const per = msPer(key);
  return per === undefined || Str.trim(stored) === "" ? stored : String(Number(stored) / per);
}

export function settingStored(key: string, typed: string) {
  const per = msPer(key);
  const said = Str.trim(typed);
  if (per === undefined || said === "") {
    return { stored: said };
  }
  const minutes = Number(said);
  return Number.isFinite(minutes) && minutes >= 0
    ? { stored: String(Math.round(minutes * per)) }
    : { refused: `${key} has to be a number of minutes, not "${typed}"` };
}

export function settingText(value: SettingValue | null) {
  if (value === null) {
    return "";
  }
  if (isString(value)) {
    return value;
  }
  return Arr.isArray<typeof value>(value)
    ? Arr.join(
        Arr.map(value, (part) =>
          part === null || part === undefined ? "" : globalThis.String(part),
        ),
        ", ",
      )
    : String(value);
}

export function parseShared(key: string, value: Schema.Json | null) {
  const typed = Schema.decodeUnknownOption(Schema.NullOr(SettingValue))(value);
  return Option.isSome(typed)
    ? parseSetting(key, settingText(typed.value))
    : { refused: `${key} cannot take that value` };
}
