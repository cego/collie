import * as Arr from "effect/Array";
import { Effect } from "effect";
import { hostname } from "node:os";
import type { ConnectionId, ConnectionReading } from "./connection-model";
import { onPath } from "./doctor-check";
import type { PluginEnv } from "./env";
import { append as appendNews, newsPath, pending, read as readNews, supersede } from "./news";
import { machineHerd } from "./steering";
import type { Subscription, UsageReading } from "./usage-model";

export const ENVIRONMENT_NEWS_PREFIX = "env:";

export const harnessLoginNewsKey = (machine: string, harness: string) =>
  `${ENVIRONMENT_NEWS_PREFIX}harness-login:${machine}:${harness}`;

export type ForgeKind = "github" | "gitlab";

export const forgeCliNewsKey = (machine: string, forge: ForgeKind) =>
  `${ENVIRONMENT_NEWS_PREFIX}forge-cli:${machine}:${forge}`;

interface HarnessInfo {
  readonly harness: string;
  readonly label: string;
  readonly fix: string;
  readonly expiredOrRefused: (problem: string) => boolean;
}

const HARNESS_INFO: Readonly<Record<Subscription, HarnessInfo>> = {
  claude: {
    harness: "claude",
    label: "Claude Code",
    fix: "claude auth login",
    expiredOrRefused: (problem) => /login expired|refused .*login/i.test(problem),
  },
  chatgpt: {
    harness: "codex",
    label: "Codex",
    fix: "codex login",
    expiredOrRefused: (problem) =>
      !/not installed/i.test(problem) &&
      /not logged in|login expired|unauthorized|401|refused .*login|authentication/i.test(problem),
  },
  antigravity: {
    harness: "antigravity",
    label: "Antigravity",
    fix: "agy login",
    expiredOrRefused: (problem) =>
      !/not installed/i.test(problem) &&
      /not logged in|login expired|unauthorized|401|refused .*login|authentication/i.test(problem),
  },
};

const FORGE_INFO = {
  github: {
    cli: "gh",
    label: "GitHub",
    installFix: "install gh — https://cli.github.com",
    loginFix: "gh auth login --hostname github.com",
  },
  gitlab: {
    cli: "glab",
    label: "GitLab",
    installFix: "install glab — https://gitlab.com/gitlab-org/cli",
    loginFix: "glab auth login",
  },
} as const;

export const syncEnvironmentNews = Effect.fn("EnvironmentNews.sync")(function* (
  file: string,
  key: string,
  text: string | null,
) {
  if (text === null) {
    yield* supersede(file, (item) => item.key !== key);
    return false;
  }
  const existing = Arr.findFirst(
    pending(yield* readNews(file), "__env__", Number.MAX_SAFE_INTEGER).items,
    (item) => item.key === key,
  );
  if (existing._tag === "Some" && existing.value.text === text) {
    return false;
  }
  if (existing._tag === "Some") {
    yield* supersede(file, (item) => item.key !== key);
  }
  return yield* appendNews(file, {
    key,
    run: "",
    text,
    significance: "consequential",
  });
});

export const recordHarnessLoginNews = Effect.fn("EnvironmentNews.recordHarnessLogin")(function* (
  file: string,
  machine: string,
  readings: ReadonlyArray<UsageReading>,
) {
  for (const reading of readings) {
    const info = HARNESS_INFO[reading.subscription];
    const key = harnessLoginNewsKey(machine, info.harness);
    if (reading.problem === null) {
      yield* syncEnvironmentNews(file, key, null);
      continue;
    }
    if (info.expiredOrRefused(reading.problem)) {
      const text = `${info.label} login on ${machine} expired or was refused (${reading.problem}). Renew it on ${machine} with \`${info.fix}\`.`;
      yield* syncEnvironmentNews(file, key, text);
    }
  }
});

export const recordForgeCliNews = Effect.fn("EnvironmentNews.recordForgeCli")(function* (
  file: string,
  machine: string,
  forge: ForgeKind,
  reading: ConnectionReading,
  search: string,
) {
  const info = forge === "github" ? FORGE_INFO.github : FORGE_INFO.gitlab;
  const key = forgeCliNewsKey(machine, forge);
  if (reading.state === "ok") {
    yield* syncEnvironmentNews(file, key, null);
    return;
  }
  const installed = (yield* onPath(search, info.cli)) !== null;
  if (!installed) {
    const text = `${info.cli} is missing from PATH on ${machine}; ${info.label} reads and merge requests cannot run. Fix: ${info.installFix}.`;
    yield* syncEnvironmentNews(file, key, text);
    return;
  }
  if (reading.state !== "absent") {
    return;
  }
  const fix = reading.fix || info.loginFix;
  const text = `${info.cli} is not logged in on ${machine} (${info.label}: ${reading.detail}). Fix: \`${fix}\`.`;
  yield* syncEnvironmentNews(file, key, text);
});

export const recordHostHarnessLoginNews = (env: PluginEnv, readings: ReadonlyArray<UsageReading>) =>
  Effect.gen(function* () {
    const herd = yield* machineHerd(env);
    const file = yield* newsPath(env.stateDir, herd);
    yield* recordHarnessLoginNews(file, hostname(), readings);
  }).pipe(Effect.ignore({ log: "Warn" }));

export const recordHostForgeCliNews = (
  env: PluginEnv,
  forge: ForgeKind,
  reading: ConnectionReading,
) =>
  Effect.gen(function* () {
    const herd = yield* machineHerd(env);
    const file = yield* newsPath(env.stateDir, herd);
    yield* recordForgeCliNews(file, hostname(), forge, reading, env.raw.PATH ?? "");
  }).pipe(Effect.ignore({ log: "Warn" }));

export const recordHostConnectionNews = (
  env: PluginEnv,
  id: ConnectionId,
  reading: ConnectionReading,
) => (id === "github" || id === "gitlab" ? recordHostForgeCliNews(env, id, reading) : Effect.void);
