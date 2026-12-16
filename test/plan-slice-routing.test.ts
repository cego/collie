import { describe, expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import { Effect, FileSystem, Result, Schema, flow } from "effect";
import { agentName } from "../src/naming";
import { Registry, runDir } from "../src/engine";
import type { MachineCatalogue } from "../src/harness-choice";
import { readLaunches } from "../src/launches";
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
      80,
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
}) =>
  Effect.gen(function* () {
    const rig = yield* Rig.scoped();
    const host = watching(
      rig,
      undefined,
      {
        routing: "auto",
        modelPool: options.modelPool,
        fallbacks: Effect.succeed([]),
        readings: Effect.succeed([]),
        catalogue: Effect.succeed(liveCatalogue),
        readyMs: 200,
        help: () => Effect.succeed(""),
        version: () => Effect.succeed("2.1.309 (Claude Code)"),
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
    // Each ticket needs 1 OWED (build) + 1 CLEAN (review), plus 1 OWED for mr.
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
  test("single-domain plan reuses one warm build conversation on the domain's best model", () =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          const { runId, launches, calls } = yield* runPlanImplement({
            modelPool: FULL_POOL,
            tickets: [
              { file: "01-schema.md", title: "Add schema", domain: "backend" },
              { file: "02-api.md", title: "Add API", domain: "backend", blockedBy: "01" },
            ],
          });
          const build = agentName(runId, "build", null, 1);
          const builders = Arr.filter(
            launches,
            (one) => one.role === "implementer" && one.operation !== "mr",
          );
          expect(
            Arr.map(builders, (one) => [one.operation, one.agent, one.harness, one.model]),
          ).toEqual([
            ["01-schema.md", build, "antigravity", "gemini-4-neon-medium"],
            ["02-api.md", build, "antigravity", "gemini-4-neon-medium"],
          ]);

          const spawned = Arr.filter(
            calls,
            (call) => call.cmd === "terminal.run" && call.params?.name === build,
          );
          expect(spawned).toHaveLength(1);

          const reviewers = Arr.filter(launches, (one) => one.role === "reviewer");
          expect(Arr.map(reviewers, (one) => [one.operation, one.harness, one.model])).toEqual([
            ["01-schema.review-1", "codex", "gpt-6.3-astra"],
            ["02-api.review-1", "codex", "gpt-6.3-astra"],
          ]);
        }),
        100,
      ),
    ));

  test("omitted ticket domains fall back to the repository stack domain with warm builder reuse", () =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          const { runId, launches, calls } = yield* runPlanImplement({
            modelPool: FULL_POOL,
            repoFiles: { "nuxt.config.ts": "export default defineNuxtConfig({});\n" },
            tickets: [
              { file: "01-card.md", title: "Add card" },
              { file: "02-grid.md", title: "Add grid", blockedBy: "01" },
            ],
          });
          const build = agentName(runId, "build", null, 1);
          const builders = Arr.filter(
            launches,
            (one) => one.role === "implementer" && one.operation !== "mr",
          );
          expect(
            Arr.map(builders, (one) => [one.operation, one.agent, one.harness, one.model]),
          ).toEqual([
            ["01-card.md", build, "claude", "opus"],
            ["02-grid.md", build, "claude", "opus"],
          ]);
          expect(
            Arr.filter(calls, (call) => call.cmd === "terminal.run" && call.params?.name === build),
          ).toHaveLength(1);
        }),
        100,
      ),
    ));

  test("multi-domain plan reuses warm builders within a domain, switches cleanly across domains, and routes cross-vendor reviews per slice", () =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          // Two-provider pool proves cross-vendor review tracks each slice's domain-scoped builder.
          const { runId, launches, calls } = yield* runPlanImplement({
            modelPool: ["claude/opus", "antigravity/gemini-4-neon"],
            tickets: [
              { file: "01-api.md", title: "Add API", domain: "backend" },
              { file: "02-db.md", title: "Add DB query", domain: "backend", blockedBy: "01" },
              { file: "03-ui.md", title: "Add UI view", domain: "frontend", blockedBy: "02" },
              { file: "04-styles.md", title: "Polish styles", domain: "frontend", blockedBy: "03" },
            ],
          });
          const buildBackend = agentName(runId, "build-backend", null, 1);
          const buildFrontend = agentName(runId, "build-frontend", null, 1);
          const builders = Arr.filter(
            launches,
            (one) => one.role === "implementer" && one.operation !== "mr",
          );
          expect(
            Arr.map(builders, (one) => [one.operation, one.agent, one.harness, one.model]),
          ).toEqual([
            ["01-api.md", buildBackend, "antigravity", "gemini-4-neon-medium"],
            ["02-db.md", buildBackend, "antigravity", "gemini-4-neon-medium"],
            ["03-ui.md", buildFrontend, "claude", "opus"],
            ["04-styles.md", buildFrontend, "claude", "opus"],
          ]);

          // Each domain-scoped builder is spawned exactly once and reused for consecutive slices.
          expect(
            Arr.filter(
              calls,
              (call) => call.cmd === "terminal.run" && call.params?.name === buildBackend,
            ),
          ).toHaveLength(1);
          expect(
            Arr.filter(
              calls,
              (call) => call.cmd === "terminal.run" && call.params?.name === buildFrontend,
            ),
          ).toHaveLength(1);

          // Backend builder is closed before the frontend builder starts.
          const backendTerminal = Option.getOrUndefined(
            Arr.findFirst(launches, (one) => one.agent === buildBackend),
          )?.terminalId;
          const killedBackend = Arr.findFirstIndex(
            calls,
            (call) =>
              call.cmd === "terminal.kill" &&
              backendTerminal !== undefined &&
              call.params?.terminal === backendTerminal,
          );
          const startedFrontend = Arr.findFirstIndex(
            calls,
            (call) => call.cmd === "terminal.run" && call.params?.name === buildFrontend,
          );
          expect(Option.isSome(killedBackend)).toBe(true);
          expect(Option.isSome(startedFrontend)).toBe(true);
          expect(Option.getOrThrow(killedBackend)).toBeLessThan(Option.getOrThrow(startedFrontend));

          // Cross-vendor review flips automatically between backend (antigravity -> claude) and frontend (claude -> antigravity).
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

  test("plan workflow prompt and planner persona instruct single-domain ticket splitting", () => {
    for (const text of [planPrompt, plannerPersona]) {
      expect(text).toContain("**Domain:**");
      expect(text).toContain("**Blocked by:**");
      expect(text).toContain("frontend");
      expect(text).toContain("backend");
      expect(text).toContain("micro-tickets");
    }
  });
});
