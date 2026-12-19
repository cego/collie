import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import { Effect, FileSystem, Path, Result, Schema, flow } from "effect";
import { Registry, runDir } from "../src/engine";
import type { MachineCatalogue } from "../src/harness-choice";
import { planDirOf, planFiles } from "../src/task-hand-over";
import { ticketsInSpec } from "../src/task-spec";
import { TicketsReadingSchema } from "../workflows/slicing.ts";
import { FakeBin } from "./support/bin";
import { installFakeSkills } from "./support/defs";
import { fastForward, runEffect } from "./support/effect";
import { FORGE_HOST } from "./support/forge";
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
  ],
};

const promptFor = (dir: string, run: string, step: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = `${dir}/agents/${run}/${step}.prompt.md`;
    return yield* until(
      () => fs.readFileString(file).pipe(Effect.orElseSucceed(() => "")),
      (text) => text !== "",
      120,
    ).pipe(
      Effect.catchCause(() =>
        Effect.gen(function* () {
          const current = yield* (yield* Registry).view(run);
          const prompts = yield* fs
            .readDirectory(`${dir}/agents/${run}`)
            .pipe(Effect.orElseSucceed(() => []));
          return yield* Effect.die(
            new Error(
              `prompt ${step} missing for ${run}: status=${json(current?.status ?? null)} prompts=${json(prompts)}`,
            ),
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

test("TicketsReadingSchema decodes legacy array-shaped tickets.N journal entries and new { plan, tickets } entries", () =>
  runEffect(
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(TicketsReadingSchema);
      const sampleSlice = {
        file: "01-core.md",
        number: "01",
        title: "Core",
        domain: "backend" as const,
        blockedBy: [],
        checks: ["unit"],
        criteria: ["Done"],
        benchmark: null,
        prerequisites: [],
      };

      const legacy = yield* decode([sampleSlice]);
      expect("plan" in legacy).toBe(false);
      if (!("plan" in legacy)) {
        expect(legacy).toHaveLength(1);
        expect(legacy[0]!.file).toBe("01-core.md");
      }

      const current = yield* decode({ plan: "/tmp/runs/run-1/plan", tickets: [sampleSlice] });
      expect("plan" in current).toBe(true);
      if ("plan" in current) {
        expect(current.plan).toBe("/tmp/runs/run-1/plan");
        expect(current.tickets).toHaveLength(1);
        expect(current.tickets[0]!.file).toBe("01-core.md");
      }
    }),
  ));

test("a live Implement Run reads re-synced upcoming tickets from its own plan directory after a Spec amendment", () =>
  runEffect(
    fastForward(
      Effect.scoped(
        Effect.gen(function* () {
          const rig = yield* Rig.scoped();
          const host = watching(
            rig,
            undefined,
            {
              modelPool: ["claude/opus"],
              fallbacks: Effect.succeed([]),
              readings: Effect.succeed([]),
              catalogue: Effect.succeed(liveCatalogue),
              readyMs: 200,
              help: () => Effect.succeed(""),
              version: () => Effect.succeed("2.1.309 (Claude Code)"),
              env: rig.pluginEnv({ COLLIE_ROOT: ROOT }),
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
          const path = yield* Path.Path;
          const forge = yield* host.gitlab({
            installed: true,
            loggedIn: [FORGE_HOST.gitlab, "gitlab.cego.dk"],
            login: "tester",
            mrs: [],
          });
          yield* rig.queueOutputs([OWED, CLEAN, OWED, CLEAN, OWED, CLEAN, OWED]);

          yield* host.session(
            forge,
            Effect.gen(function* () {
              const registry = yield* Registry;
              yield* registry.load(`${ROOT}workflows/implement.workflow.ts`);
              const door = yield* host.door;
              const dir = host.dir();

              const [projAct] = yield* door.act({
                actions: [{ kind: "project_create", name: "LiveSync" }],
                request: "ls-proj",
              });
              const project = projAct?.project ?? "";
              const [taskAct] = yield* door.act({
                actions: [{ kind: "create_task", instruction: "Live sync test", project }],
                request: "ls-task",
              });
              const task = taskAct?.task ?? "";

              const specV1 = Arr.join(
                [
                  "# Live Sync Plan",
                  "",
                  "## Tickets",
                  "",
                  "### 01: Core",
                  "**Blocked by:** None",
                  "**Repo:** .",
                  "**Domain:** backend",
                  "**Checks:** unit",
                  "**Status:** ready-for-agent",
                  "- [ ] Core v1",
                  "",
                  "### 02: Widget API",
                  "**Blocked by:** 01",
                  "**Repo:** .",
                  "**Domain:** backend",
                  "**Checks:** unit",
                  "**Status:** ready-for-agent",
                  "- [ ] Expose GET /widgets",
                  "",
                  "### 03: Legacy XML",
                  "**Blocked by:** 02",
                  "**Repo:** .",
                  "**Domain:** backend",
                  "**Checks:** unit",
                  "**Status:** ready-for-agent",
                  "- [ ] Export XML",
                ],
                "\n",
              );

              const seedAsk = yield* door.threadAsk({
                to: "human",
                question: "Seed spec?",
                task,
                project,
                waitSeconds: 0,
                request: "ls-ask-0",
              });
              yield* door.threadReply({
                thread: seedAsk.thread,
                answer: "Seeded.",
                spec_revision: { text: specV1, expected: 0 },
                request: "ls-seed-1",
              });

              const frozen = planDirOf(dir, task, 1);
              for (const [rel, content] of planFiles(specV1, ticketsInSpec(specV1))) {
                const full = `${frozen}/${rel}`;
                yield* fs.makeDirectory(path.dirname(full), { recursive: true });
                yield* fs.writeFileString(full, content);
              }

              const { runId } = yield* door.start({
                project: rig.projectDir,
                task,
                request: "ls-start",
                id: "implement",
                input: {
                  plan: frozen,
                  // oxlint-disable-next-line unicorn/no-thenable -- implement's input selects post-MR action.
                  then: "finish",
                },
              });
              expect(runId).toBeString();

              const prompt01 = yield* promptFor(dir, runId, "01-core.md");
              expect(prompt01).toContain(`task-chats/${task}/plans/1`);

              const specV2 = Arr.join(
                [
                  "# Live Sync Plan",
                  "",
                  "## Tickets",
                  "",
                  "### 01: Core",
                  "**Blocked by:** None",
                  "**Repo:** .",
                  "**Domain:** backend",
                  "**Checks:** unit",
                  "**Status:** ready-for-agent",
                  "- [ ] Core v2 (already started)",
                  "",
                  "### 02: Widget API",
                  "**Blocked by:** 01",
                  "**Repo:** .",
                  "**Domain:** backend",
                  "**Checks:** unit",
                  "**Status:** ready-for-agent",
                  "- [ ] Expose GET /widgets with cursor pagination",
                  "",
                  "### 04: CSV Export",
                  "**Blocked by:** 02",
                  "**Repo:** .",
                  "**Domain:** backend",
                  "**Checks:** unit",
                  "**Status:** ready-for-agent",
                  "- [ ] Export CSV",
                ],
                "\n",
              );
              const amendAsk = yield* door.threadAsk({
                to: "human",
                question: "Swap XML for CSV?",
                task,
                project,
                waitSeconds: 0,
                request: "ls-ask-1",
              });
              yield* door.threadReply({
                thread: amendAsk.thread,
                answer: "Swapped XML for CSV and added pagination.",
                spec_revision: { text: specV2, expected: 1 },
                request: "ls-amend-1",
              });

              const view1 = (yield* registry.view(runId))!;
              yield* fs.writeFileString(`${view1.cwd}/change-1.txt`, "core\n");
              yield* git(view1.cwd, "add", "change-1.txt");
              yield* commit(view1.cwd, "Core");
              const head1 = yield* git(view1.cwd, "rev-parse", "HEAD");
              yield* door.publish({
                runId,
                pushOnly: true,
                file: "",
                title: "",
                request: "ls-push-1",
              });
              yield* report(prompt01, {
                changed: "Built 01-core.md",
                fixed_on_the_way: [],
                assumed: [],
                head: head1,
              });

              const prompt02 = yield* promptFor(dir, runId, "02-widget-api.md");
              const ownPlan = `${runDir(dir, runId)}/plan`;
              expect(prompt02).toContain(ownPlan);
              expect(yield* fs.readFileString(`${ownPlan}/issues/02-widget-api.md`)).toContain(
                "cursor pagination",
              );

              yield* fs.writeFileString(`${view1.cwd}/change-2.txt`, "api\n");
              yield* git(view1.cwd, "add", "change-2.txt");
              yield* commit(view1.cwd, "API");
              const head2 = yield* git(view1.cwd, "rev-parse", "HEAD");
              yield* door.publish({
                runId,
                pushOnly: true,
                file: "",
                title: "",
                request: "ls-push-2",
              });
              yield* report(prompt02, {
                changed: "Built 02-widget-api.md",
                fixed_on_the_way: [],
                assumed: [],
                head: head2,
              });

              const prompt04 = yield* promptFor(dir, runId, "04-csv-export.md");
              expect(prompt04).toContain(ownPlan);
              expect(yield* fs.exists(`${dir}/agents/${runId}/03-legacy-xml.md.prompt.md`)).toBe(
                false,
              );

              expect(yield* fs.exists(`${frozen}/issues/03-legacy-xml.md`)).toBe(true);
              expect(yield* fs.exists(`${frozen}/issues/04-csv-export.md`)).toBe(false);
            }),
          );
        }),
      ),
    ),
  ));
