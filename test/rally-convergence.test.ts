import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Layer } from "effect";
import { Herdr } from "../src/herdr";
import { foundationLayer, loadEntry } from "../src/engine";
import { agentsLayer } from "../src/agents";
import type { AgentHost } from "../src/agents";
import { Children } from "../src/sdk";
import { settleRound } from "../src/output";
import type { Finding, SeenRound } from "../src/output";
import { told } from "../workflows/reviewing.ts";
import { Rig } from "./support/recorder";
import { exec } from "./support/command";
import { fixtures } from "./support/host";
import { runEffect as runShared } from "./support/effect";
import { overHost } from "./support/records";

const finding = (title: string, file = "src/thing.ts", severity: Finding["severity"] = "major") =>
  ({
    severity,
    title,
    file,
    detail: "needs a fix",
  }) satisfies Finding;

test("settleRound detects A -> B -> A oscillation across full round history", () => {
  const a = finding("missing null guard", "src/a.ts");
  const b = finding("wrong error code", "src/b.ts");
  const history: Array<SeenRound> = [];

  const r1 = settleRound({ live: [a], disputed: [], at: 1, history });
  expect(r1.go).toBe("fix");
  if (r1.go === "fix") {
    history.push({ at: 1, keys: r1.keys, files: r1.files, count: r1.keys.length });
  }

  const r2 = settleRound({ live: [b], disputed: [], at: 2, history });
  expect(r2.go).toBe("fix");
  if (r2.go === "fix") {
    history.push({ at: 2, keys: r2.keys, files: r2.files, count: r2.keys.length });
  }

  const r3 = settleRound({ live: [a], disputed: [], at: 3, history });
  expect(r3).toMatchObject({
    go: "halt",
    halt: "no_progress",
  });
  if (r3.go === "halt") {
    expect(r3.reason).toContain("oscillated back");
    expect(r3.reason).toContain("review 1");
  }
});

test("settleRound halts on non-shrinking same-file finding sets while allowing shrinking sets", () => {
  const history: Array<SeenRound> = [];

  const r1 = settleRound({
    live: [finding("issue 1", "src/a.ts"), finding("issue 2", "src/a.ts")],
    disputed: [],
    at: 1,
    history,
  });
  expect(r1.go).toBe("fix");
  if (r1.go === "fix") {
    history.push({ at: 1, keys: r1.keys, files: r1.files, count: r1.keys.length });
  }

  const r2 = settleRound({
    live: [finding("issue 3", "src/a.ts"), finding("issue 4", "src/a.ts")],
    disputed: [],
    at: 2,
    history,
  });
  expect(r2.go).toBe("fix");
  if (r2.go === "fix") {
    history.push({ at: 2, keys: r2.keys, files: r2.files, count: r2.keys.length });
  }

  const r3 = settleRound({
    live: [finding("issue 5", "src/a.ts"), finding("issue 6", "src/a.ts")],
    disputed: [],
    at: 3,
    history,
  });
  expect(r3).toMatchObject({
    go: "halt",
    halt: "no_progress",
  });
  if (r3.go === "halt") {
    expect(r3.reason).toContain("src/a.ts");
    expect(r3.reason).toContain("non-shrinking");
  }

  const shrinking: Array<SeenRound> = [];
  const s1 = settleRound({
    live: [finding("a", "src/s.ts"), finding("b", "src/s.ts"), finding("c", "src/s.ts")],
    disputed: [],
    at: 1,
    history: shrinking,
  });
  expect(s1.go).toBe("fix");
  if (s1.go === "fix") {
    shrinking.push({ at: 1, keys: s1.keys, files: s1.files, count: s1.keys.length });
  }
  const s2 = settleRound({
    live: [finding("d", "src/s.ts"), finding("e", "src/s.ts")],
    disputed: [],
    at: 2,
    history: shrinking,
  });
  expect(s2.go).toBe("fix");
  if (s2.go === "fix") {
    shrinking.push({ at: 2, keys: s2.keys, files: s2.files, count: s2.keys.length });
  }
  const s3 = settleRound({
    live: [finding("f", "src/s.ts")],
    disputed: [],
    at: 3,
    history: shrinking,
  });
  expect(s3.go).toBe("fix");
});

test("settleRound settles cleanly on late-round minor-only findings", () => {
  const minor = finding("prefer const", "src/a.ts", "minor");
  const r3 = settleRound({
    live: [minor],
    disputed: [],
    at: 3,
    history: [
      { at: 1, keys: ["src/a.ts::missing guard"], files: ["src/a.ts"], count: 1 },
      { at: 2, keys: ["src/b.ts::race"], files: ["src/b.ts"], count: 1 },
    ],
  });
  expect(r3).toEqual({ go: "clean", remaining: [minor] });
});

test("fresh Slice reviewer receives compact prior-round settled and disputed finding ledger", () => {
  const inputs = told(
    {
      alone: true,
      target: "",
      plan: "/plan",
      proves: "feature",
      previous: "",
      answered: "/run/fix-1.json",
      risks: "",
      at: 2,
      of: 5,
      disputed: [],
      priorLedger: [
        { round: 1, status: "settled", file: "src/a.ts", title: "missing null guard" },
        {
          round: 1,
          status: "disputed",
          file: "src/b.ts",
          title: "keep legacy name",
          reason: "the user ruled for the builder",
        },
      ],
    },
    { dir: "/run", id: "r-slice" },
  );
  expect(inputs.previous.review).toContain("Prior-round finding ledger");
  expect(inputs.previous.review).toContain("[R1 settled] src/a.ts — missing null guard");
  expect(inputs.previous.review).toContain("[R1 disputed] src/b.ts — keep legacy name");
  expect(inputs.previous.review).toContain("the user ruled for the builder");
});

let rig: Rig;
let dir: string;
const runEffect = <A, E>(effect: Parameters<typeof runShared<A, E>>[0]) =>
  runShared(effect.pipe(overHost(() => dir)));

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* rig.startCore();
      const fs = yield* FileSystem.FileSystem;
      dir = `${rig.root}/host`;
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.makeDirectory(rig.projectDir, { recursive: true });
      for (const args of [
        ["init", "-q"],
        ["config", "user.email", "t@example.com"],
        ["config", "user.name", "t"],
      ]) {
        yield* exec(["git", ...args], { cwd: rig.projectDir });
      }
      yield* fs.writeFileString(`${rig.projectDir}/thing.ts`, "export const one = 1;\n");
      yield* exec(["git", "add", "-A"], { cwd: rig.projectDir });
      yield* exec(["git", "commit", "-qm", "first"], { cwd: rig.projectDir });
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

const hostOf: () => AgentHost = () => ({
  dir,
  env: rig.pluginEnv(),
  herdr: new Herdr(rig.pluginEnv()),
  harness: "claude",
  model: "opus",
  permissions: "auto",
  compactAtTokens: 0,
  pollMs: 20,
  collectMs: 400,
});

const nothing = () => Effect.die("no children in this suite");

test("a hosted rally halts on A -> B -> A oscillation at round 3 instead of churning to MAX_ROUNDS", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([
        {
          verdict: "findings",
          findings: [
            { title: "issue A", file: "src/a.ts", severity: "blocker", detail: "issue A" },
          ],
        },
        { verdict: "clean", fixed: [{ title: "issue A", file: "src/a.ts" }], checks: [] },
        {
          verdict: "findings",
          findings: [
            { title: "issue B", file: "src/b.ts", severity: "blocker", detail: "issue B" },
          ],
        },
        { verdict: "clean", fixed: [{ title: "issue B", file: "src/b.ts" }], checks: [] },
        {
          verdict: "findings",
          findings: [
            { title: "issue A", file: "src/a.ts", severity: "blocker", detail: "issue A" },
          ],
        },
      ]);
      const entry = yield* loadEntry(`${fixtures}/rally.workflow.ts`);
      const made = entry.make("rally@r-oscillate");
      const workflowLayer = made.layer.pipe(
        Layer.provideMerge(agentsLayer(hostOf())),
        Layer.provideMerge(
          Layer.succeed(Children)(Children.of({ start: nothing, result: nothing })),
        ),
        Layer.provideMerge(foundationLayer({ dir, userDir: rig.userDir })),
      );
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Loaded workflows erase the author-declared error schema; this test inspects the captured result.
      const result = yield* made.workflow
        .execute({
          runId: "r-oscillate",
          input: { target: "the diff", cwd: rig.projectDir, rounds: 5 },
        })
        .pipe(Effect.result, Effect.provide(workflowLayer), Effect.scoped, Effect.orDie);
      expect(result._tag).toBe("Success");
      if (result._tag === "Success") {
        expect(String(result.success)).toContain("no_progress");
        expect(String(result.success)).toContain("oscillated back");
      }
      expect(Arr.filter(yield* rig.cmds(), (cmd) => cmd === "terminal.send")).toHaveLength(5);
    }),
  ));
