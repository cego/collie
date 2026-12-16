import { describe, expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import { Effect, FileSystem, Result, Schema, flow } from "effect";
import { agentName } from "../src/naming";
import { Registry, runDir } from "../src/engine";
import type { MachineCatalogue } from "../src/harness-choice";
import { readLaunches } from "../src/launches";
import type { DecisionTransport } from "../src/decision-classifier";
import implementPrompt from "../workflows/implement.md" with { type: "text" };
import planPrompt from "../workflows/plan.md" with { type: "text" };
import plannerPersona from "../personas/planner.md" with { type: "text" };
import { FakeBin } from "./support/bin";
import { installFakeSkills } from "./support/defs";
import { fastForward, runEffect } from "./support/effect";
import { FORGE_HOST, PROJECT } from "./support/forge";
import { Rig } from "./support/recorder";
import { commit, git, repo } from "./support/target-branch.fixture";
import { ROOT, until, watching } from "./support/watching";

const OWED = { writes: [], output: null, owed: true };
const CLEAN = {
  verdict: "clean",
  summary: "The change matches the plan.",
  findings: [],
  dropped: [],
  fixed: [],
  scope_met: true,
};
const json = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Json)), Result.getOrThrow);

const liveCatalogue: MachineCatalogue = {
  machine: "dev-box",
  harnesses: [
    {
      harness: "claude",
      table: null,
      entries: [
        { model: "opus", efforts: ["low", "medium", "high", "xhigh", "max"] },
        { model: "sonnet", efforts: ["low", "medium", "high", "xhigh", "max"] },
      ],
    },
    {
      harness: "codex",
      table: null,
      entries: [
        {
          model: "gpt-6.3-astra",
          efforts: ["low", "medium", "high", "xhigh"],
          isDefault: true,
        },
      ],
    },
    {
      harness: "antigravity",
      table: null,
      entries: [
        { model: "gemini-4-neon-high", efforts: ["none", "low", "medium", "high", "xhigh", "max"] },
        {
          model: "gemini-4-neon-medium",
          efforts: ["none", "low", "medium", "high", "xhigh", "max"],
        },
      ],
    },
    {
      harness: "opencode",
      table: null,
      entries: [{ model: "opencode/deepseek-v4.1-flash", efforts: [] }],
    },
  ],
};

const FULL_POOL = [
  "claude/opus",
  "codex",
  "antigravity/gemini-4-neon",
  "opencode/deepseek-v4.1-flash",
];

interface TicketSpec {
  readonly file: string;
  readonly title: string;
  readonly domain?: string;
  readonly blockedBy?: string;
}

const writePlan = (dir: string, tickets: ReadonlyArray<TicketSpec>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${dir}/issues`, { recursive: true });
    yield* fs.writeFileString(`${dir}/SPEC.md`, "# Test plan\n");
    for (const one of tickets) {
      const lines = [
        `# ${one.title}`,
        "",
        `**Blocked by:** ${one.blockedBy ?? "None"}`,
        "**Repo:** .",
        ...(one.domain === undefined ? [] : [`**Domain:** ${one.domain}`]),
        "**Checks:** unit",
        "**Status:** ready-for-agent",
        "",
      ];
      yield* fs.writeFileString(`${dir}/issues/${one.file}`, Arr.join(lines, "\n"));
    }
    return dir;
  });

const promptFor = (dir: string, run: string, step: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = `${dir}/agents/${run}/${step}.prompt.md`;
    return yield* until(
      () => fs.readFileString(file).pipe(Effect.orElseSucceed(() => "")),
      (text) => text !== "",
      400,
    ).pipe(
      Effect.catchCause(() =>
        Effect.gen(function* () {
          const current = yield* (yield* Registry).view(run);
          const prompts = yield* fs
            .readDirectory(`${dir}/agents/${run}`)
            .pipe(Effect.orElseSucceed(() => []));
          const launches = yield* readLaunches(run);
          const log = yield* fs
            .readFileString(`${dir}/agents/${run}/agents.log`)
            .pipe(Effect.orElseSucceed(() => ""));
          throw new Error(
            `No ${step} prompt for ${run}: ${json({
              status: current?.status ?? null,
              prompts,
              launches: Arr.map(launches, (l) => ({
                op: l.operation,
                agent: l.agent,
                harness: l.harness,
                model: l.model ?? null,
              })),
              log,
            })}`,
          );
        }),
      ),
    );
  });

const report = (promptText: string, output: Schema.Json) =>
  Effect.gen(function* () {
    const path = /^OUTPUT_PATH: (.+)$/m.exec(promptText)?.[1];
    expect(path).toBeDefined();
    yield* (yield* FileSystem.FileSystem).writeFileString(path!, json(output));
  });

const publishFrom = (promptText: string) => {
  const command =
    /^collie run publish (\S+)(?: --onto (\S+))? --title "<title>" --file <file> --request-id <request>$/m.exec(
      promptText,
    );
  expect(command).not.toBeNull();
  return { runId: command![1]!, onto: command![2] };
};

const runPlanImplement = (options: {
  readonly tickets: ReadonlyArray<TicketSpec>;
  readonly modelPool: ReadonlyArray<string>;
  readonly repoFiles?: Readonly<Record<string, string>>;
  readonly runOptions?: Readonly<Record<string, string>>;
  readonly decisionTransport?: DecisionTransport;
  readonly decisionApiKey?: string;
}) =>
  Effect.gen(function* () {
    const rig = yield* Rig.scoped();
    const host = watching(
      rig,
      undefined,
      {
        modelPool: options.modelPool,
        fallbacks: Effect.succeed([]),
        readings: Effect.succeed([]),
        catalogue: Effect.succeed(liveCatalogue),
        readyMs: 200,
        help: () => Effect.succeed(""),
        version: () => Effect.succeed("2.1.309 (Claude Code)"),
        decisionTransport: options.decisionTransport,
        env: rig.pluginEnv(
          options.decisionApiKey === undefined
            ? { COLLIE_ROOT: ROOT }
            : { COLLIE_ROOT: ROOT, GEMINI_API_KEY: options.decisionApiKey },
        ),
      },
      false,
      "20 millis",
    );
    yield* rig.startCore();
    const bin = yield* Effect.acquireRelease(FakeBin.make(`${rig.root}/bin`), (made) =>
      made.restore(),
    );
    yield* bin.add("codex", "exit 1");
    yield* installFakeSkills(rig.root);
    yield* repo(rig, false, false);
    const fs = yield* FileSystem.FileSystem;
    if (options.repoFiles !== undefined) {
      for (const [rel, content] of Rec.toEntries(options.repoFiles)) {
        yield* fs.writeFileString(`${rig.projectDir}/${rel}`, content);
      }
      yield* git(rig.projectDir, "add", ".");
      yield* commit(rig.projectDir, "Add repo stack markers");
      yield* git(rig.projectDir, "push", "-q", "origin", "master");
    }
    const forge = yield* host.gitlab({
      installed: true,
      loggedIn: [FORGE_HOST.gitlab, "gitlab.cego.dk"],
      login: "tester",
      mrs: [],
    });
    const plan = yield* writePlan(`${rig.root}/plan`, options.tickets);
    yield* rig.queueOutputs([...Arr.flatMap(options.tickets, () => [OWED, CLEAN]), OWED]);

    return yield* host.session(
      forge,
      Effect.gen(function* () {
        const registry = yield* Registry;
        yield* registry.load(`${ROOT}workflows/implement.workflow.ts`);
        const door = yield* host.door;
        const dir = host.dir();
        const { runId } = yield* door.start({
          project: rig.projectDir,
          request: "start-routing",
          id: "implement",
          input: {
            plan,
            // oxlint-disable-next-line unicorn/no-thenable -- implement's input selects post-MR action.
            then: "finish",
          },
          options: options.runOptions,
        });

        let head = "";
        for (const [index, ticket] of options.tickets.entries()) {
          const buildPrompt = yield* promptFor(dir, runId, ticket.file);
          const view = (yield* registry.view(runId))!;
          const changedFile = `change-${index + 1}.txt`;
          yield* fs.writeFileString(`${view.cwd}/${changedFile}`, `${ticket.title}\n`);
          yield* git(view.cwd, "add", changedFile);
          yield* commit(view.cwd, ticket.title);
          head = yield* git(view.cwd, "rev-parse", "HEAD");
          yield* door.publish({
            runId,
            pushOnly: true,
            file: "",
            title: "",
            request: `push-${index + 1}`,
          });
          yield* report(buildPrompt, {
            changed: `Built ${ticket.file}`,
            fixed_on_the_way: [],
            assumed: [],
            head,
          });
        }

        const delivery = yield* promptFor(dir, runId, "mr");
        const view = (yield* registry.view(runId))!;
        const file = `${runDir(dir, runId)}/description.txt`;
        yield* fs.writeFileString(file, "Deliver the plan.");
        const opened = yield* door.publish({
          ...publishFrom(delivery),
          file,
          title: "Deliver the plan",
          request: "publish-delivery",
        });
        const model = yield* forge.model();
        const mr = Option.getOrUndefined(
          Arr.findFirst(model.mrs, (one) => one.sourceBranch === view.branch),
        );
        yield* forge.set({
          ...model,
          mrs: Arr.map(model.mrs, (one) =>
            one === mr
              ? {
                  ...one,
                  head,
                  mergeable: "yes",
                  checks: [{ name: "test", state: "passed" }],
                  checksUrl: `https://${PROJECT.gitlab}/-/pipelines/3100`,
                }
              : one,
          ),
        });
        yield* report(delivery, {
          verdict: "clean",
          findings: [],
          mr_url: opened.url,
          pushed: true,
        });
        expect(yield* registry.result(runId)).toBe(opened.url);
        const launches = yield* readLaunches(runId);
        const calls = yield* rig.calls();
        return { runId, launches, calls };
      }),
    );
  });

describe("domain-keyed slice routing in implement", () => {
  test("single-domain plan routes every slice to the domain's best model with cross-vendor review", () =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          const { runId, launches } = yield* runPlanImplement({
            modelPool: FULL_POOL,
            tickets: [
              { file: "01-schema.md", title: "Add schema", domain: "backend" },
              { file: "02-api.md", title: "Add API", domain: "backend", blockedBy: "01" },
            ],
          });
          const build1 = agentName(runId, "build", null, 1);
          const build2 = agentName(runId, "build-02-api", null, 1);
          const builders = Arr.filter(
            launches,
            (one) => one.role === "implementer" && one.operation !== "mr",
          );
          expect(
            Arr.map(builders, (one) => [one.operation, one.agent, one.harness, one.model]),
          ).toEqual([
            ["01-schema.md", build1, "antigravity", "gemini-4-neon-medium"],
            ["02-api.md", build2, "antigravity", "gemini-4-neon-medium"],
          ]);

          const reviewers = Arr.filter(launches, (one) => one.role === "reviewer");
          expect(Arr.map(reviewers, (one) => [one.operation, one.harness, one.model])).toEqual([
            ["01-schema.review-1", "codex", "gpt-6.3-astra"],
            ["02-api.review-1", "codex", "gpt-6.3-astra"],
          ]);
        }),
        100,
      ),
    ));

  test("omitted ticket domains fall back to the repository stack domain", () =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          const { runId, launches } = yield* runPlanImplement({
            modelPool: FULL_POOL,
            repoFiles: { "nuxt.config.ts": "export default defineNuxtConfig({});\n" },
            tickets: [
              { file: "01-card.md", title: "Add card" },
              { file: "02-grid.md", title: "Add grid", blockedBy: "01" },
            ],
          });
          const build1 = agentName(runId, "build", null, 1);
          const build2 = agentName(runId, "build-02-grid", null, 1);
          const builders = Arr.filter(
            launches,
            (one) => one.role === "implementer" && one.operation !== "mr",
          );
          expect(
            Arr.map(builders, (one) => [one.operation, one.agent, one.harness, one.model]),
          ).toEqual([
            ["01-card.md", build1, "claude", "opus"],
            ["02-grid.md", build2, "claude", "opus"],
          ]);
        }),
        100,
      ),
    ));

  test("multi-domain plan routes each slice to its domain's best model, hands over cleanly across domains, and routes cross-vendor reviews per slice", () =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          const { runId, launches, calls } = yield* runPlanImplement({
            modelPool: ["claude/opus", "antigravity/gemini-4-neon"],
            tickets: [
              { file: "01-api.md", title: "Add API", domain: "backend" },
              { file: "02-db.md", title: "Add DB query", domain: "backend", blockedBy: "01" },
              { file: "03-ui.md", title: "Add UI view", domain: "frontend", blockedBy: "02" },
              { file: "04-styles.md", title: "Polish styles", domain: "frontend", blockedBy: "03" },
            ],
          });
          const build1 = agentName(runId, "build", null, 1);
          const build2 = agentName(runId, "build-02-db", null, 1);
          const build3 = agentName(runId, "build-03-ui", null, 1);
          const build4 = agentName(runId, "build-04-styles", null, 1);
          const builders = Arr.filter(
            launches,
            (one) => one.role === "implementer" && one.operation !== "mr",
          );
          expect(
            Arr.map(builders, (one) => [one.operation, one.agent, one.harness, one.model]),
          ).toEqual([
            ["01-api.md", build1, "antigravity", "gemini-4-neon-medium"],
            ["02-db.md", build2, "antigravity", "gemini-4-neon-medium"],
            ["03-ui.md", build3, "claude", "opus"],
            ["04-styles.md", build4, "claude", "opus"],
          ]);

          const dbTerminal = Option.getOrUndefined(
            Arr.findFirst(launches, (one) => one.agent === build2),
          )?.terminalId;
          const killedBackend = Arr.findFirstIndex(
            calls,
            (call) =>
              call.cmd === "terminal.kill" &&
              dbTerminal !== undefined &&
              call.params?.terminal === dbTerminal,
          );
          const startedFrontend = Arr.findFirstIndex(
            calls,
            (call) => call.cmd === "terminal.run" && call.params?.name === build3,
          );
          expect(Option.isSome(killedBackend)).toBe(true);
          expect(Option.isSome(startedFrontend)).toBe(true);
          expect(Option.getOrThrow(killedBackend)).toBeLessThan(Option.getOrThrow(startedFrontend));

          const reviewers = Arr.filter(launches, (one) => one.role === "reviewer");
          expect(Arr.map(reviewers, (one) => [one.operation, one.harness, one.model])).toEqual([
            ["01-api.review-1", "claude", "opus"],
            ["02-db.review-1", "claude", "opus"],
            ["03-ui.review-1", "antigravity", "gemini-4-neon-high"],
            ["04-styles.review-1", "antigravity", "gemini-4-neon-high"],
          ]);
        }),
        100,
      ),
    ));

  test("implement refuses a plan with an invalid ticket Domain before launching any agent", () =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          const rig = yield* Rig.scoped();
          const host = watching(rig, undefined, {}, false, "20 millis");
          yield* rig.startCore();
          yield* installFakeSkills(rig.root);
          yield* repo(rig, false, false);
          const forge = yield* host.gitlab({
            installed: true,
            loggedIn: [FORGE_HOST.gitlab, "gitlab.cego.dk"],
            login: "tester",
            mrs: [],
          });
          const plan = yield* writePlan(`${rig.root}/bad-plan`, [
            { file: "01-bad.md", title: "Bad domain", domain: "mobile" },
          ]);
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const registry = yield* Registry;
              yield* registry.load(`${ROOT}workflows/implement.workflow.ts`);
              const door = yield* host.door;
              const started = yield* door
                .start({
                  project: rig.projectDir,
                  request: "start-bad-domain",
                  id: "implement",
                  input: {
                    plan,
                    // oxlint-disable-next-line unicorn/no-thenable -- implement's input selects post-MR action.
                    then: "finish",
                  },
                })
                .pipe(Effect.result);
              expect(started._tag).toBe("Failure");
              if (started._tag === "Failure") {
                const text =
                  "reason" in started.failure
                    ? String(started.failure.reason)
                    : String(started.failure);
                expect(text).toContain('01-bad.md (Domain: "mobile")');
                expect(text).toContain("frontend, design, backend, devops, performance, general");
              }
            }),
          );
        }),
        100,
      ),
    ));

  test("plan workflow prompt, implement inline-plan prompt, and planner persona instruct single-domain ticket splitting", () => {
    for (const text of [planPrompt, plannerPersona, implementPrompt]) {
      expect(text).toContain("**Domain:**");
      expect(text).toContain("**Blocked by:**");
      expect(text).toContain("frontend");
      expect(text).toContain("backend");
    }
    for (const text of [planPrompt, plannerPersona]) {
      expect(text).toContain("micro-tickets");
    }
  });

  test("run-level domain option overrides repo detection while per-ticket Domain still wins", () =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          const { launches } = yield* runPlanImplement({
            modelPool: ["claude/opus", "antigravity/gemini-4-neon"],
            repoFiles: { "pnpm-workspace.yaml": "packages:\n  - apps/*\n" },
            runOptions: { domain: "backend" },
            tickets: [
              { file: "01-untagged.md", title: "Untagged backend work" },
              {
                file: "02-ui.md",
                title: "Explicit frontend work",
                domain: "frontend",
                blockedBy: "01",
              },
            ],
          });
          const builders = Arr.filter(
            launches,
            (one) => one.role === "implementer" && one.operation !== "mr",
          );
          expect(Arr.map(builders, (one) => [one.operation, one.harness, one.model])).toEqual([
            ["01-untagged.md", "antigravity", "gemini-4-neon-medium"],
            ["02-ui.md", "claude", "opus"],
          ]);
        }),
        100,
      ),
    ));

  test("an untagged legacy ticket in a monorepo reaches the decision classifier instead of being stamped general", () =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          let classified = 0;
          const { launches } = yield* runPlanImplement({
            modelPool: ["claude/opus", "antigravity/gemini-4-neon"],
            repoFiles: { "pnpm-workspace.yaml": "packages:\n  - apps/*\n" },
            decisionApiKey: "test-gemini-key",
            decisionTransport: () =>
              Effect.sync(() => {
                classified += 1;
                return { status: 200, body: json({ choice: "performance" }) };
              }),
            tickets: [{ file: "01-slow.md", title: "Eliminate N+1 query in board snapshot" }],
          });
          expect(classified).toBeGreaterThan(0);
          const builders = Arr.filter(
            launches,
            (one) => one.role === "implementer" && one.operation !== "mr",
          );
          expect(Arr.map(builders, (one) => [one.operation, one.harness, one.model])).toEqual([
            ["01-slow.md", "antigravity", "gemini-4-neon-high"],
          ]);
        }),
        100,
      ),
    ));

  test("implement refuses an invalid run-level domain option before starting", () =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          const rig = yield* Rig.scoped();
          const host = watching(rig, undefined, {}, false, "20 millis");
          yield* rig.startCore();
          yield* installFakeSkills(rig.root);
          yield* repo(rig, false, false);
          const forge = yield* host.gitlab({
            installed: true,
            loggedIn: [FORGE_HOST.gitlab, "gitlab.cego.dk"],
            login: "tester",
            mrs: [],
          });
          const plan = yield* writePlan(`${rig.root}/ok-plan`, [
            { file: "01-api.md", title: "API", domain: "backend" },
          ]);
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const registry = yield* Registry;
              yield* registry.load(`${ROOT}workflows/implement.workflow.ts`);
              const door = yield* host.door;
              const started = yield* door
                .start({
                  project: rig.projectDir,
                  request: "start-bad-opt-domain",
                  id: "implement",
                  input: {
                    plan,
                    // oxlint-disable-next-line unicorn/no-thenable -- implement's input selects post-MR action.
                    then: "finish",
                  },
                  options: { domain: "mobile" },
                })
                .pipe(Effect.result);
              expect(started._tag).toBe("Failure");
              if (started._tag === "Failure") {
                const text =
                  "reason" in started.failure
                    ? String(started.failure.reason)
                    : String(started.failure);
                expect(text).toContain('"mobile"');
                expect(text).toContain("frontend, design, backend, devops, performance, general");
              }
            }),
          );
        }),
        100,
      ),
    ));
});
