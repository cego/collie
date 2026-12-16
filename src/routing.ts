import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import {
  DEFAULT_MODEL,
  HARNESS_MODELS,
  chainEntry,
  knownModel,
  resolveWithRoom,
  said,
} from "./harness-choice";
import type { AgentChoice, MachineCatalogue, Preferences, Room } from "./harness-choice";
import { ROUTING_MODES, WORK_DOMAINS, isWorkDomain } from "./settings";
import type { RoutingMode, WorkDomain } from "./settings";
import { subscriptionOf } from "./usage-model";

export { ROUTING_MODES, WORK_DOMAINS, isWorkDomain };
export type { RoutingMode, WorkDomain };

export const ROUTING_SOURCES = ["auto", "role-override", "explicit", "default"] as const;
export type RoutingSource = (typeof ROUTING_SOURCES)[number];

export const ROUTED_ROLES = [
  "planner",
  "architect",
  "implementer",
  "reviewer",
  "investigator",
  "tuner",
  "retrospective",
  "renovate",
  "release",
  "generalist",
  "healer",
] as const;

const HIGH_EFFORT_ROLES = new Set([
  "planner",
  "architect",
  "reviewer",
  "investigator",
  "tuner",
  "retrospective",
]);

const GEMINI_FIRST_ROLES = new Set([
  "architect",
  "investigator",
  "tuner",
  "retrospective",
  "renovate",
  "release",
]);

export const defaultEffortForRole: (role: string) => "high" | "medium" = (role) =>
  HIGH_EFFORT_ROLES.has(role) ? "high" : "medium";

export const providerOf: (choice: Pick<AgentChoice, "harness" | "model">) => string = (choice) =>
  subscriptionOf(choice) ?? choice.harness;

interface CapabilityRule {
  readonly harness?: string;
  readonly modelIncludes?: string;
}

const CLAUDE_OPUS: CapabilityRule = { harness: "claude", modelIncludes: "opus" };
const CLAUDE_ANY: CapabilityRule = { harness: "claude" };
const AGY_CLAUDE_OPUS: CapabilityRule = { harness: "antigravity", modelIncludes: "claude-opus" };
const AGY_GEMINI_NEON: CapabilityRule = { harness: "antigravity", modelIncludes: "gemini-4-neon" };
const AGY_ANY: CapabilityRule = { harness: "antigravity" };
const CODEX_ASTRA: CapabilityRule = { harness: "codex", modelIncludes: "astra" };
const CODEX_ANY: CapabilityRule = { harness: "codex" };
const OPENCODE_DEEPSEEK: CapabilityRule = { harness: "opencode", modelIncludes: "deepseek" };
const OPENCODE_ANY: CapabilityRule = { harness: "opencode" };
const PI_ANY: CapabilityRule = { harness: "pi" };

const FRONTEND_RULES: ReadonlyArray<CapabilityRule> = [
  CLAUDE_OPUS,
  CLAUDE_ANY,
  AGY_CLAUDE_OPUS,
  AGY_GEMINI_NEON,
  CODEX_ANY,
  PI_ANY,
  OPENCODE_ANY,
];

const BACKEND_RULES: ReadonlyArray<CapabilityRule> = [
  AGY_GEMINI_NEON,
  CLAUDE_OPUS,
  CODEX_ANY,
  OPENCODE_DEEPSEEK,
  CLAUDE_ANY,
  AGY_ANY,
  PI_ANY,
  OPENCODE_ANY,
];

const DEVOPS_RULES: ReadonlyArray<CapabilityRule> = [
  AGY_GEMINI_NEON,
  OPENCODE_DEEPSEEK,
  CLAUDE_OPUS,
  CODEX_ANY,
  CLAUDE_ANY,
  AGY_ANY,
  PI_ANY,
  OPENCODE_ANY,
];

const REVIEWER_RULES: ReadonlyArray<CapabilityRule> = [
  CODEX_ASTRA,
  CODEX_ANY,
  CLAUDE_OPUS,
  AGY_GEMINI_NEON,
  CLAUDE_ANY,
  AGY_ANY,
  PI_ANY,
  OPENCODE_ANY,
];

const GENERAL_RULES: ReadonlyArray<CapabilityRule> = [
  CLAUDE_OPUS,
  AGY_GEMINI_NEON,
  CODEX_ANY,
  OPENCODE_DEEPSEEK,
  CLAUDE_ANY,
  AGY_ANY,
  PI_ANY,
  OPENCODE_ANY,
];

const rulesFor: (role: string, domain: WorkDomain) => ReadonlyArray<CapabilityRule> = (
  role,
  domain,
) => {
  if (role === "reviewer") {
    return REVIEWER_RULES;
  }
  if (role === "devops") {
    return DEVOPS_RULES;
  }
  if (role === "renovate" || role === "release") {
    return domain === "frontend" || domain === "design" ? FRONTEND_RULES : DEVOPS_RULES;
  }
  if (GEMINI_FIRST_ROLES.has(role)) {
    return domain === "frontend" || domain === "design"
      ? FRONTEND_RULES
      : domain === "devops"
        ? DEVOPS_RULES
        : BACKEND_RULES;
  }
  if (role === "implementer") {
    if (domain === "frontend" || domain === "design") {
      return FRONTEND_RULES;
    }
    if (domain === "devops") {
      return DEVOPS_RULES;
    }
    if (domain === "backend" || domain === "performance") {
      return BACKEND_RULES;
    }
    return GENERAL_RULES;
  }
  if (domain === "frontend" || domain === "design") {
    return FRONTEND_RULES;
  }
  return GENERAL_RULES;
};

const matchesRule = (choice: AgentChoice, rule: CapabilityRule) => {
  if (rule.harness !== undefined && choice.harness !== rule.harness) {
    return false;
  }
  if (
    rule.modelIncludes !== undefined &&
    !pipe(Str.toLowerCase(choice.model), Str.includes(rule.modelIncludes))
  ) {
    return false;
  }
  return true;
};

const tierSuffixes: (effort: string) => ReadonlyArray<string> = (effort) =>
  effort === "high" || effort === "xhigh" || effort === "max"
    ? ["-high", "-xhigh", "-max", "-medium", "-low"]
    : effort === "low"
      ? ["-low", "-medium", "-high"]
      : ["-medium", "-high", "-low"];

const effortFallbacks: (effort: string) => ReadonlyArray<string> = (effort) =>
  effort === "high" || effort === "xhigh" || effort === "max"
    ? [effort, "high", "xhigh", "medium", "max", "low"]
    : effort === "low"
      ? ["low", "medium", "high"]
      : [effort, "medium", "high", "low"];

export const resolvePoolEntry: (
  entry: string,
  desiredEffort: string,
  extraModels?: Readonly<Record<string, ReadonlyArray<string>>>,
  catalogue?: MachineCatalogue,
) => AgentChoice | null = (entry, desiredEffort, extraModels = {}, catalogue) => {
  const parsed = chainEntry(Str.trim(entry));
  const harness = parsed.harness;
  const adapter = HARNESS_MODELS[harness];
  if (adapter === undefined) {
    return null;
  }
  const extra = extraModels[harness] ?? [];
  const reported =
    catalogue === undefined
      ? undefined
      : Option.getOrUndefined(Arr.findFirst(catalogue.harnesses, (one) => one.harness === harness));
  if (catalogue !== undefined && reported === undefined) {
    return null;
  }
  const lists = reported !== undefined && reported.table === null;
  const defaultFromCatalogue = Option.getOrUndefined(
    Option.flatMap(Option.fromNullishOr(reported), (current) =>
      Option.map(
        Arr.findFirst(current.entries, (one) => one.isDefault === true),
        (one) => one.model,
      ),
    ),
  );
  let resolvedModel: string | null = null;
  if (parsed.model === undefined || parsed.model === DEFAULT_MODEL) {
    resolvedModel = adapter.defaultModel ?? defaultFromCatalogue ?? DEFAULT_MODEL;
  } else if (lists) {
    const exact =
      Arr.some(reported.entries, (one) => one.model === parsed.model) ||
      Arr.contains(extra, parsed.model);
    if (exact) {
      resolvedModel = parsed.model;
    } else {
      const tiered = Option.getOrUndefined(
        Arr.findFirst(
          Arr.map(tierSuffixes(desiredEffort), (suffix) => `${parsed.model}${suffix}`),
          (candidate) => Arr.some(reported.entries, (one) => one.model === candidate),
        ),
      );
      if (tiered !== undefined) {
        resolvedModel = tiered;
      } else {
        const prefixMatch = Option.getOrUndefined(
          Arr.findFirst(reported.entries, (one) =>
            pipe(one.model, Str.startsWith(`${parsed.model}-`)),
          ),
        );
        if (prefixMatch !== undefined) {
          resolvedModel = prefixMatch.model;
        } else {
          const qualified = `${harness}/${parsed.model}`;
          if (Arr.some(reported.entries, (one) => one.model === qualified)) {
            resolvedModel = qualified;
          } else {
            const suffixMatch = Option.getOrUndefined(
              Arr.findFirst(reported.entries, (one) =>
                pipe(one.model, Str.endsWith(`/${parsed.model}`)),
              ),
            );
            resolvedModel = suffixMatch === undefined ? null : suffixMatch.model;
          }
        }
      }
    }
  } else {
    if (knownModel(adapter, parsed.model, extra)) {
      resolvedModel = parsed.model;
    } else if (
      (harness === "opencode" || harness === "pi") &&
      !pipe(parsed.model, Str.includes("/")) &&
      knownModel(adapter, `${harness}/${parsed.model}`, extra)
    ) {
      resolvedModel = `${harness}/${parsed.model}`;
    }
  }
  if (resolvedModel === null) {
    return null;
  }
  const supportedEfforts: ReadonlyArray<string> = lists
    ? resolvedModel === DEFAULT_MODEL
      ? [...new Set(Arr.flatMap(reported.entries, (one) => one.efforts))]
      : (Option.getOrUndefined(
          Arr.findFirst(reported.entries, (one) => one.model === resolvedModel),
        )?.efforts ?? (Arr.contains(extra, resolvedModel) ? (adapter.efforts ?? []) : []))
    : (adapter.efforts ?? []);
  const effort =
    supportedEfforts.length === 0
      ? null
      : (Option.getOrUndefined(
          Arr.findFirst(effortFallbacks(desiredEffort), (candidate) =>
            Arr.contains(supportedEfforts, candidate),
          ),
        ) ?? null);
  return { harness, model: resolvedModel, effort };
};

const dedupeChoices = (choices: ReadonlyArray<AgentChoice>) => {
  const seen = new Set<string>();
  const kept: Array<AgentChoice> = [];
  for (const choice of choices) {
    const key = `${choice.harness}/${choice.model}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    kept.push(choice);
  }
  const returned: ReadonlyArray<AgentChoice> = kept;
  return returned;
};

export const rankCandidates: (
  candidates: ReadonlyArray<AgentChoice>,
  role: string,
  domain: WorkDomain,
  avoidProvider?: string,
) => ReadonlyArray<AgentChoice> = (candidates, role, domain, avoidProvider) => {
  const rules = rulesFor(role, domain);
  const scored = Arr.map(dedupeChoices(candidates), (choice, index) => {
    const rank = Option.getOrElse(
      Arr.findFirstIndex(rules, (rule) => matchesRule(choice, rule)),
      () => rules.length,
    );
    return { choice, rank, index };
  });
  scored.sort((a, b) => a.rank - b.rank || a.index - b.index);
  const ordered = Arr.map(scored, ({ choice }) => choice);
  if (avoidProvider === undefined) {
    return ordered;
  }
  const other = Arr.filter(ordered, (choice) => providerOf(choice) !== avoidProvider);
  const same = Arr.filter(ordered, (choice) => providerOf(choice) === avoidProvider);
  return [...other, ...same];
};

export interface RoutePlanInput {
  readonly role: string;
  readonly domain?: WorkDomain;
  readonly routing: RoutingMode;
  readonly modelPool: ReadonlyArray<string>;
  readonly roleModels?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly avoidProvider?: string;
  readonly effortHint?: string;
  readonly extraModels?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly catalogue?: MachineCatalogue;
}

export interface RoutePlan {
  readonly role: string;
  readonly domain: WorkDomain;
  readonly source: RoutingSource;
  readonly primary: AgentChoice | null;
  readonly fallbacks: ReadonlyArray<AgentChoice>;
}

export const planRoute: (input: RoutePlanInput) => RoutePlan = (input) => {
  const domain = input.domain ?? "general";
  const desiredEffort = input.effortHint ?? defaultEffortForRole(input.role);
  const roleModels = input.roleModels ?? {};
  const overrideEntries = roleModels[`${input.role}:${domain}`] ?? roleModels[input.role];
  if (overrideEntries !== undefined && overrideEntries.length > 0) {
    const resolved = dedupeChoices(
      Arr.filter(
        Arr.map(overrideEntries, (entry) =>
          resolvePoolEntry(entry, desiredEffort, input.extraModels, input.catalogue),
        ),
        (one): one is AgentChoice => one !== null,
      ),
    );
    if (resolved.length > 0) {
      return {
        role: input.role,
        domain,
        source: "role-override",
        primary: resolved[0]!,
        fallbacks: resolved.slice(1),
      };
    }
  }
  if (input.routing === "default" || input.modelPool.length === 0) {
    return {
      role: input.role,
      domain,
      source: "default",
      primary: null,
      fallbacks: [],
    };
  }
  const resolved = Arr.filter(
    Arr.map(input.modelPool, (entry) =>
      resolvePoolEntry(entry, desiredEffort, input.extraModels, input.catalogue),
    ),
    (one): one is AgentChoice => one !== null,
  );
  if (resolved.length === 0) {
    return {
      role: input.role,
      domain,
      source: "default",
      primary: null,
      fallbacks: [],
    };
  }
  const ranked = rankCandidates(resolved, input.role, domain, input.avoidProvider);
  return {
    role: input.role,
    domain,
    source: "auto",
    primary: ranked[0]!,
    fallbacks: ranked.slice(1),
  };
};

export const entryString = (choice: Pick<AgentChoice, "harness" | "model">) =>
  choice.model === DEFAULT_MODEL ? choice.harness : `${choice.harness}/${choice.model}`;

export interface RouteEntry {
  readonly role: string;
  readonly domain: WorkDomain;
  readonly source: RoutingSource;
  readonly primary: AgentChoice | null;
  readonly selected: AgentChoice | null;
  readonly from: AgentChoice | null;
  readonly why: string | null;
  readonly chain: ReadonlyArray<AgentChoice>;
  readonly problem: string | null;
}

export interface RoutingReport {
  readonly machine: string | null;
  readonly routing: RoutingMode;
  readonly models: ReadonlyArray<string>;
  readonly roleModels: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly fallbacks: ReadonlyArray<string>;
  readonly routes: ReadonlyArray<RouteEntry>;
}

const defaultTargets: (onlyDomain?: WorkDomain) => ReadonlyArray<readonly [string, WorkDomain]> = (
  onlyDomain,
) => {
  if (onlyDomain !== undefined) {
    return Arr.map(ROUTED_ROLES, (role) => [role, onlyDomain] as const);
  }
  return [
    ...Arr.map(ROUTED_ROLES, (role) => [role, "general" as const] as const),
    ["implementer", "frontend"],
    ["implementer", "design"],
    ["implementer", "backend"],
    ["implementer", "devops"],
    ["implementer", "performance"],
  ];
};

export const inspectRoutes: (options: {
  readonly machine: string | null;
  readonly routing: RoutingMode;
  readonly modelPool: ReadonlyArray<string>;
  readonly roleModels: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly fallbacks: ReadonlyArray<string>;
  readonly configured: Preferences;
  readonly extraModels: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly catalogue?: MachineCatalogue;
  readonly room: Room;
  readonly domain?: WorkDomain;
}) => RoutingReport = (options) => {
  const routes = Arr.map(defaultTargets(options.domain), ([role, domain]) => {
    const plan = planRoute({
      role,
      domain,
      routing: options.routing,
      modelPool: options.modelPool,
      roleModels: options.roleModels,
      effortHint: options.configured.effort,
      extraModels: options.extraModels,
      catalogue: options.catalogue,
    });
    const baseLayer: Preferences =
      plan.primary === null
        ? options.configured
        : plan.primary.effort === null
          ? { harness: plan.primary.harness, model: plan.primary.model }
          : {
              harness: plan.primary.harness,
              model: plan.primary.model,
              effort: plan.primary.effort,
            };
    const combinedFallbacks = [
      ...Arr.map(plan.fallbacks, entryString),
      ...Arr.filter(
        options.fallbacks,
        (entry) => !Arr.some(plan.fallbacks, (one) => entryString(one) === entry),
      ),
    ];
    const resolved = resolveWithRoom(
      [baseLayer],
      combinedFallbacks,
      options.room,
      options.extraModels,
      options.catalogue,
    );
    if (!resolved.ok) {
      const failed: RouteEntry = {
        role,
        domain,
        source: plan.source,
        primary: plan.primary,
        selected: null,
        from: null,
        why: null,
        chain: plan.fallbacks,
        problem: resolved.problem,
      };
      return failed;
    }
    const primary = resolved.chosen.from ?? resolved.chosen.choice;
    const globalFallbackChoices = Arr.filter(
      Arr.map(options.fallbacks, (entry) =>
        resolvePoolEntry(
          entry,
          primary.effort ?? defaultEffortForRole(role),
          options.extraModels,
          options.catalogue,
        ),
      ),
      (one): one is AgentChoice => one !== null,
    );
    const chain = dedupeChoices([primary, ...plan.fallbacks, ...globalFallbackChoices]);
    const route: RouteEntry = {
      role,
      domain,
      source: plan.source,
      primary,
      selected: resolved.chosen.choice,
      from: resolved.chosen.from,
      why: resolved.chosen.why,
      chain,
      problem: null,
    };
    return route;
  });
  return {
    machine: options.machine,
    routing: options.routing,
    models: options.modelPool,
    roleModels: options.roleModels,
    fallbacks: options.fallbacks,
    routes,
  };
};

const PAD = 24;
const paddedLabel = (text: string) =>
  text.length >= PAD ? `${text} ` : pipe(text, Str.padEnd(PAD));

export const routingLines: (report: RoutingReport) => string = (report) => {
  const header = [
    `routing: ${report.routing}`,
    `models: ${report.models.length === 0 ? "(empty — single default)" : Arr.join(report.models, ", ")}`,
    ...(report.fallbacks.length === 0 ? [] : [`fallbacks: ${Arr.join(report.fallbacks, ", ")}`]),
  ];
  const rows = Arr.map(report.routes, (route) => {
    const label = route.domain === "general" ? route.role : `${route.role}:${route.domain}`;
    if (route.problem !== null) {
      return `${paddedLabel(label)}error: ${route.problem}`;
    }
    const chainText = Arr.join(Arr.map(route.chain, said), " -> ");
    const status =
      route.from !== null && route.selected !== null
        ? ` [active: ${said(route.selected)}; ${route.why ?? "fallback"}]`
        : route.why !== null
          ? ` [${route.why}]`
          : "";
    return `${paddedLabel(label)}${chainText} (${route.source})${status}`;
  });
  return Arr.join([...header, "", ...rows], "\n");
};
