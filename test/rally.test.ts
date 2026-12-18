import { Herdr } from "../src/herdr";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Layer } from "effect";
import { updateApproved } from "../src/verify-spec";
import { Rig } from "./support/recorder";
import { exec } from "./support/command";
import { runEffect as runShared } from "./support/effect";
import { overHost } from "./support/records";
import { agentsLayer } from "../src/agents";
import type { AgentHost } from "../src/agents";
import { Children, Host } from "../src/sdk";
import { evidenceDir, foundationLayer, loadEntry } from "../src/engine";
import { fixtures } from "./support/host";
import { appendVerification, collect, fingerprint, readVerifications } from "../src/verify";
import type { Verification } from "../src/verify";
import { Store } from "../src/store";
import { RunRecords } from "../src/run-records";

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
      // WARNING: a real repository, since a verification binds to the tree it ran on.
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

const rally = (runId: string, rounds: number) =>
  Effect.gen(function* () {
    const entry = yield* loadEntry(`${fixtures}/rally.workflow.ts`);
    const made = entry.make(`rally@${runId}`);
    const run = Effect.gen(function* () {
      const payload = {
        runId,
        input: { target: "the diff", cwd: rig.projectDir, rounds },
      };
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Loaded workflows erase the author-declared error schema; this test inspects the captured result.
      return yield* made.workflow.execute(payload).pipe(Effect.result);
    });
    return yield* run.pipe(Effect.provide(made.layer));
  }).pipe(
    Effect.provide(
      agentsLayer(hostOf()).pipe(
        Layer.provideMerge(
          Layer.succeed(Children)(
            Children.of({
              start: nothing,
              result: nothing,
            }),
          ),
        ),
        Layer.provideMerge(
          foundationLayer({
            dir,
            userDir: rig.userDir,
          }),
        ),
      ),
    ),
    Effect.scoped,
    Effect.orDie,
  );

const nothing = () => Effect.die("no children in this suite");

const said = (result: { readonly _tag: string; readonly success?: unknown }) =>
  result._tag === "Success" ? String(result.success) : "";

const blocker = (title: string) => ({
  severity: "blocker",
  title,
  file: "src/thing.ts",
  detail: "it goes wrong when the list is empty",
});

test("a rally that reviews clean stops there, with no fix and no second review", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([{ verdict: "clean" }]);
      const result = yield* rally("r-clean", 3);
      expect(said(result)).toBe("clean after 1 round(s), 0 non-blocking left");
      expect(Arr.filter(yield* rig.cmds(), (cmd) => cmd === "terminal.send")).toHaveLength(1);
    }),
  ));

test("findings drive one fix, and the review after it is what ends the rally", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([
        { verdict: "findings", findings: [blocker("empty list")] },
        { verdict: "clean", fixed: [{ title: "empty list", file: "src/thing.ts" }], checks: [] },
        { verdict: "clean" },
      ]);
      const result = yield* rally("r-fixed", 3);
      expect(said(result)).toBe("clean after 2 round(s), 0 non-blocking left");
    }),
  ));

test("a finding that says only what it is and how bad is still a finding", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([
        { verdict: "findings", findings: [{ severity: "minor", title: "a passing remark" }] },
      ]);
      const result = yield* rally("r-bare", 2);
      expect(said(result)).toBe("clean after 1 round(s), 1 non-blocking left");
    }),
  ));

test("a blocking finding the implementer disputed is the human's call, not another round", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([
        { verdict: "findings", findings: [blocker("empty list")] },
        {
          verdict: "clean",
          disputed: [blocker("empty list")],
          fixed: [],
          checks: [],
        },
        { verdict: "findings", findings: [blocker("empty list")] },
      ]);
      const result = yield* rally("r-disputed", 3);
      expect(said(result)).toContain("dispute_unresolved");
      expect(said(result)).toContain("stand unanswered");
    }),
  ));

test("the same blocking findings twice running is not progress, and the rally says so", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([
        { verdict: "findings", findings: [blocker("empty list")] },
        { verdict: "clean", fixed: [], checks: [] },
        { verdict: "findings", findings: [blocker("empty list")] },
      ]);
      const result = yield* rally("r-stuck", 4);
      expect(said(result)).toContain("no_progress");
      expect(said(result)).toContain("raised the same 1 blocking finding(s)");
    }),
  ));

test("the last fix's checks are read from the journal, not from what it said about them", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([
        { verdict: "findings", findings: [blocker("empty list")] },
        {
          verdict: "clean",
          fixed: [{ title: "empty list", file: "src/thing.ts" }],
          checks: [{ name: "unit" }],
        },
      ]);
      const claimed = yield* rally("r-claimed", 1);
      expect(said(claimed)).toContain("fix_unverified");
      expect(said(claimed)).toContain(`check "unit" has no verification record`);
    }),
  ));

test("a check that passed on this tree is what lets the last fix stand", () =>
  runEffect(
    Effect.gen(function* () {
      const runId = "r-proved";
      yield* collect(evidenceDir(dir, runId), {
        run: runId,
        name: "unit",
        executable: "true",
        argv: [],
        cwd: rig.projectDir,
        by: "agent",
      }).pipe(Effect.orDie);
      yield* rig.queueOutputs([
        { verdict: "findings", findings: [blocker("empty list")] },
        {
          verdict: "clean",
          fixed: [{ title: "empty list", file: "src/thing.ts" }],
          checks: [{ name: "unit" }],
        },
      ]);
      const result = yield* rally(runId, 1);
      expect(said(result)).toContain("exhausted after 1 round(s)");
      expect(said(result)).toContain("implementer-reported, not re-reviewed");
    }),
  ));

test("a verification that passed before the tree moved is left to the gate, not counted as proof of the tree it is on", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const runId = "r-stale";
      yield* collect(evidenceDir(dir, runId), {
        run: runId,
        name: "unit",
        executable: "true",
        argv: [],
        cwd: rig.projectDir,
        by: "agent",
      }).pipe(Effect.orDie);
      yield* fs.writeFileString(`${rig.projectDir}/thing.ts`, "export const moved = true;\n");
      yield* rig.queueOutputs([
        { verdict: "findings", findings: [blocker("empty list")] },
        {
          verdict: "clean",
          fixed: [{ title: "empty list", file: "src/thing.ts" }],
          checks: [{ name: "unit" }],
        },
      ]);
      const result = yield* rally(runId, 1);
      expect(said(result)).toContain("exhausted after 1 round(s)");
      expect(said(result)).toContain(
        "0 check(s) verified on this tree, 1 left to the gate on the final tree (unit)",
      );
    }),
  ));

test("a command nobody approved is refused, whatever a workflow asks the host for", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${rig.projectDir}/sub`, { recursive: true });
      yield* fs.makeDirectory(evidenceDir(dir, "r-perm"), { recursive: true });
      yield* updateApproved(evidenceDir(dir, "r-perm"), () => [
        { name: "unit", executable: "true", argv: [], cwd: "." },
        { name: "nested", executable: "true", argv: [], cwd: "sub" },
      ]);
      const asked = yield* Effect.gen(function* () {
        yield* (yield* Store).admit({
          request: "req-perm",
          run: "r-perm",
          workflow: "proof",
          project: rig.projectDir,
          input: {},
          provenance: {},
          options: {},
          generation: "proof@1",
          execution: "execution-r-perm",
          task: null,
          parent: null,
        });
        const host = yield* Host;
        const verify = (name: string, cwd = rig.projectDir) =>
          host.verify({ runId: "r-perm", name, cwd }).pipe(Effect.result);
        return {
          allowed: yield* verify("unit"),
          nested: yield* verify("nested"),
          refused: yield* verify("rm-rf"),
          elsewhere: yield* verify("unit", rig.root),
        };
      }).pipe(
        Effect.provide(foundationLayer({ dir, userDir: rig.userDir })),
        Effect.scoped,
        Effect.orDie,
      );
      expect(asked.allowed._tag).toBe("Success");
      expect(asked.nested._tag === "Success" && asked.nested.success.cwd).toBe(
        `${rig.projectDir}/sub`,
      );
      expect(asked.refused._tag === "Failure" && asked.refused.failure.reason).toContain(
        "is not among this Run's checks",
      );
      expect(asked.elsewhere._tag === "Failure" && asked.elsewhere.failure.reason).toContain(
        "is not inside run r-perm",
      );
    }),
  ));

const deltaRally = (runId: string, moves: boolean, upstream = false) =>
  Effect.gen(function* () {
    const base = Str.trim(
      (yield* exec(["git", "rev-parse", "HEAD"], { cwd: rig.projectDir })).stdout,
    );
    const entry = yield* loadEntry(`${fixtures}/delta-rally.workflow.ts`);
    const made = entry.make(`delta-rally@${runId}`);
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Loaded workflows erase the author-declared error schema; a failure fails the test.
    yield* made.workflow
      .execute({ runId, input: { cwd: rig.projectDir, base, moves, upstream } })
      .pipe(Effect.provide(made.layer), Effect.orDie);
    const fs = yield* FileSystem.FileSystem;
    const prompt = (operation: string) =>
      fs.readFileString(`${dir}/agents/${runId}/${operation}.prompt.md`);
    return {
      base,
      first: yield* prompt("review-1"),
      second: yield* prompt("review-2-1"),
      final: yield* prompt("review-5-1"),
    };
  }).pipe(
    Effect.provide(
      agentsLayer(hostOf()).pipe(
        Layer.provideMerge(
          Layer.succeed(Children)(Children.of({ start: nothing, result: nothing })),
        ),
        Layer.provideMerge(foundationLayer({ dir, userDir: rig.userDir })),
      ),
    ),
    Effect.scoped,
    Effect.orDie,
  );

const startedWithDelta = (runId: string) =>
  RunRecords.use((records) => records.put(runId, "features.json", `{"review_delta":true}`));

const DELTA = "Previous round's head:";

const twoRounds = () =>
  rig.queueOutputs([
    {
      verdict: "findings",
      summary: "two blockers",
      findings: [
        blocker("empty list"),
        blocker("null input"),
        { severity: "minor", title: "naming" },
      ],
    },
    {
      verdict: "clean",
      fixed: [{ title: "empty list", file: "src/thing.ts" }],
      disputed: [{ ...blocker("null input"), reason: "the caller never passes null" }],
      checks: [],
    },
    { verdict: "clean", summary: "settled" },
    { verdict: "clean", summary: "the whole change" },
  ]);

test("a round-2 reviewer is told the round-1 head, what changed since it and what is still open", () =>
  runEffect(
    Effect.gen(function* () {
      yield* startedWithDelta("r-delta");
      yield* twoRounds();
      const ran = yield* deltaRally("r-delta", true);
      const delta = Str.split(ran.second, DELTA)[1] ?? "";
      expect(ran.second).toContain(`${DELTA} ${ran.base}`);
      expect(delta).toContain(`git log -p --no-merges ${ran.base}..`);
      expect(delta).toContain("fix round 1");
      expect(delta).toContain("fixed-1.ts");
      expect(delta).toContain("[minor] naming");
      expect(delta).toContain("null input");
      expect(delta).not.toContain("empty list");
    }),
  ));

test("a round-2 reviewer is not pointed at what the default branch brought in between rounds", () =>
  runEffect(
    Effect.gen(function* () {
      yield* startedWithDelta("r-upstream");
      yield* twoRounds();
      const ran = yield* deltaRally("r-upstream", true, true);
      const delta = Str.split(ran.second, DELTA)[1] ?? "";
      expect(delta).toContain("fix round 1");
      expect(delta).toContain("fixed-1.ts");
      expect(delta).not.toContain("upstream moved");
      expect(delta).not.toContain("upstream.ts");
      expect(delta).not.toContain("Merge branch");
    }),
  ));

test("a round whose head did not move says so to its reviewer", () =>
  runEffect(
    Effect.gen(function* () {
      yield* startedWithDelta("r-unmoved");
      yield* twoRounds();
      const ran = yield* deltaRally("r-unmoved", false);
      expect(ran.second).toContain(`${DELTA} ${ran.base}`);
      expect(ran.second).toContain("The head has not moved since that round");
    }),
  ));

test("round 1 and the final review of the integrated tree read the whole change against its base, with no delta", () =>
  runEffect(
    Effect.gen(function* () {
      yield* startedWithDelta("r-whole");
      yield* twoRounds();
      const ran = yield* deltaRally("r-whole", true);
      for (const whole of [ran.first, ran.final]) {
        expect(whole).not.toContain(DELTA);
        expect(whole).toContain(`${ran.base}...HEAD`);
      }
    }),
  ));

const staticRally = <A>(
  runId: string,
  fixes: boolean,
  after: (ran: {
    readonly said: string;
    readonly asked: (operation: string) => Effect.Effect<boolean>;
    readonly prompt: (operation: string) => Effect.Effect<string>;
    readonly records: () => Effect.Effect<ReadonlyArray<Verification>, never, RunRecords>;
    readonly gate: () => Effect.Effect<Verification>;
  }) => Effect.Effect<A, never, RunRecords>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* (yield* Store).admit({
      request: `req-${runId}`,
      run: runId,
      workflow: "static-rally",
      project: rig.projectDir,
      input: {},
      provenance: {},
      options: {},
      generation: "static-rally@1",
      execution: `execution-${runId}`,
      task: null,
      parent: null,
    });
    yield* fs.makeDirectory(evidenceDir(dir, runId), { recursive: true });
    yield* updateApproved(evidenceDir(dir, runId), () => [
      {
        name: "static",
        executable: "test",
        argv: ["-f", "lint-ok"],
        cwd: ".",
        before_review: true,
      },
    ]);
    yield* RunRecords.use((records) =>
      records.put(runId, "features.json", `{"before_review":true}`),
    );
    const entry = yield* loadEntry(`${fixtures}/static-rally.workflow.ts`);
    const made = entry.make(`static-rally@${runId}`);
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Loaded workflows erase the author-declared error schema; this test inspects the captured result.
    const result = yield* made.workflow
      .execute({ runId, input: { cwd: rig.projectDir, fixes } })
      .pipe(Effect.provide(made.layer), Effect.result);
    const host = yield* Host;
    const agentFile = (operation: string) => `${dir}/agents/${runId}/${operation}.prompt.md`;
    return yield* after({
      said: said(result),
      asked: (operation) => fs.exists(agentFile(operation)).pipe(Effect.orDie),
      prompt: (operation) => fs.readFileString(agentFile(operation)).pipe(Effect.orDie),
      records: () => readVerifications(evidenceDir(dir, runId)).pipe(Effect.orDie),
      gate: () =>
        host
          .verify({ runId, name: "static", cwd: rig.projectDir, pass: "gate" })
          .pipe(Effect.orDie),
    });
  }).pipe(
    Effect.provide(
      agentsLayer(hostOf()).pipe(
        Layer.provideMerge(
          Layer.succeed(Children)(Children.of({ start: nothing, result: nothing })),
        ),
        Layer.provideMerge(foundationLayer({ dir, userDir: rig.userDir })),
      ),
    ),
    Effect.scoped,
    Effect.orDie,
  );

// WARNING: a fix that changed nothing also reads as a clean review.
const NOT_FIXED = {
  verdict: "clean",
  summary: "nothing changed",
  findings: [],
  fixed: [],
  checks: [],
};

test("a check marked to run before review that fails on the builder's tree goes back to the builder by name, and no reviewer starts", () =>
  runEffect(
    Effect.gen(function* () {
      yield* rig.queueOutputs([NOT_FIXED, NOT_FIXED, NOT_FIXED, NOT_FIXED]);
      yield* staticRally("r-static-fails", false, (ran) =>
        Effect.gen(function* () {
          const [failed] = yield* ran.records();
          expect(ran.said).toContain("before_review_failed");
          expect(ran.said).toContain(`"static"`);
          const fix = yield* ran.prompt("before-review-1-fix-1");
          expect(fix).toContain(`check "static" failed before review`);
          expect(fix).toContain(`verification:${failed!.id}`);
          expect(yield* ran.asked("review-1")).toBe(false);
        }),
      );
    }),
  ));

test("a check marked to run before review that passes opens the round, and the gate on the unmoved tree takes its record", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${rig.projectDir}/lint-ok`, "already\n");
      yield* rig.queueOutputs([NOT_FIXED]);
      yield* staticRally("r-static-passes", false, (ran) =>
        Effect.gen(function* () {
          expect(ran.said).toBe("settled");
          expect(yield* ran.asked("review-1")).toBe(true);
          const [passed, ...others] = yield* ran.records();
          expect([passed?.result, others]).toEqual(["pass", []]);
          expect((yield* ran.gate()).id).toBe(passed!.id);
          expect(yield* ran.records()).toHaveLength(1);
        }),
      );
    }),
  ));

const preReviewWith = <A>(
  runId: string,
  records: ReadonlyArray<Verification>,
  after: (ran: {
    readonly said: string;
    readonly asked: (operation: string) => Effect.Effect<boolean>;
    readonly prompt: (operation: string) => Effect.Effect<string>;
  }) => Effect.Effect<A, never, RunRecords>,
  extra?: { readonly builderChanged?: string },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* (yield* Store).admit({
      request: `req-${runId}`,
      run: runId,
      workflow: "static-rally",
      project: rig.projectDir,
      input: {},
      provenance: {},
      options: {},
      generation: "static-rally@1",
      execution: `execution-${runId}`,
      task: null,
      parent: null,
    });
    const ev = evidenceDir(dir, runId);
    yield* fs.makeDirectory(ev, { recursive: true });
    yield* updateApproved(ev, () => []);
    for (const one of records) {
      yield* appendVerification(ev, one);
    }
    yield* RunRecords.use((recs) => recs.put(runId, "features.json", `{"before_review":true}`));
    const entry = yield* loadEntry(`${fixtures}/static-rally.workflow.ts`);
    const made = entry.make(`static-rally@${runId}`);
    const input =
      extra?.builderChanged === undefined
        ? { cwd: rig.projectDir, fixes: false }
        : { cwd: rig.projectDir, fixes: false, builderChanged: extra.builderChanged };
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Loaded workflows erase the author-declared error schema; this test inspects the captured result.
    const result = yield* made.workflow
      .execute({ runId, input })
      .pipe(Effect.provide(made.layer), Effect.result);
    const agentFile = (operation: string) => `${dir}/agents/${runId}/${operation}.prompt.md`;
    return yield* after({
      said: said(result),
      asked: (operation) => fs.exists(agentFile(operation)).pipe(Effect.orDie),
      prompt: (operation) => fs.readFileString(agentFile(operation)).pipe(Effect.orDie),
    });
  }).pipe(
    Effect.provide(
      agentsLayer(hostOf()).pipe(
        Layer.provideMerge(
          Layer.succeed(Children)(Children.of({ start: nothing, result: nothing })),
        ),
        Layer.provideMerge(foundationLayer({ dir, userDir: rig.userDir })),
      ),
    ),
    Effect.scoped,
    Effect.orDie,
  );

const bunRecord = (
  runId: string,
  id: string,
  tree: { readonly head_sha: string; readonly fingerprint: string },
  over: Partial<Verification> = {},
) =>
  ({
    id,
    run: runId,
    name: "bun test",
    executable: "/usr/bin/bun",
    asked: "bun",
    argv: ["test", "test/feature.test.ts"],
    cwd: rig.projectDir,
    start: tree,
    end: tree,
    exit: 0,
    seconds: 0.1,
    tail: { stdout: "", stderr: "1 pass\n0 fail\nRan 1 test across 1 file." },
    expect: "pass",
    result: "pass",
    at: "2026-12-18T15:00:00Z",
    by: "agent",
    ...over,
  }) satisfies Verification;

test("pre-review hands back to the builder when a bun test file has only an ENOENT prior failure, and never launches reviewers", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const earlier = yield* fingerprint(rig.projectDir);
      yield* fs.makeDirectory(`${rig.projectDir}/test`, { recursive: true });
      yield* fs.writeFileString(
        `${rig.projectDir}/test/feature.test.ts`,
        `import { expect, test } from "bun:test";\ntest("works", () => expect(1).toBe(1));\n`,
      );
      const final = yield* fingerprint(rig.projectDir);
      yield* rig.queueOutputs([NOT_FIXED, NOT_FIXED, NOT_FIXED, NOT_FIXED]);
      yield* preReviewWith(
        "r-rbg-enoent",
        [
          bunRecord("r-rbg-enoent", "v-enoent", earlier, {
            exit: 1,
            expect: "fail",
            result: "pass",
            at: "2026-12-18T14:59:00Z",
            tail: {
              stdout: "",
              stderr:
                "error: ENOENT: No such file or directory: test/feature.test.ts\n0 pass\n0 fail\nRan 0 tests across 0 files.",
            },
          }),
          bunRecord("r-rbg-enoent", "v-green", final),
        ],
        (ran) =>
          Effect.gen(function* () {
            expect(ran.said).toContain("before_review_failed");
            const fix = yield* ran.prompt("before-review-1-fix-1");
            expect(fix).toContain("Red-before-green proof is missing");
            expect(fix).toContain("ENOENT");
            expect(yield* ran.asked("review-1")).toBe(false);
          }),
      );
    }),
  ));

test("pre-review proceeds to review when a genuine earlier-tree bun test failure precedes the green pass", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const earlier = yield* fingerprint(rig.projectDir);
      yield* fs.makeDirectory(`${rig.projectDir}/test`, { recursive: true });
      yield* fs.writeFileString(
        `${rig.projectDir}/test/feature.test.ts`,
        `import { expect, test } from "bun:test";\ntest("works", () => expect(1).toBe(1));\n`,
      );
      const final = yield* fingerprint(rig.projectDir);
      yield* rig.queueOutputs([NOT_FIXED]);
      yield* preReviewWith(
        "r-rbg-genuine",
        [
          bunRecord("r-rbg-genuine", "v-red", earlier, {
            exit: 1,
            expect: "fail",
            result: "pass",
            at: "2026-12-18T14:59:00Z",
            tail: {
              stdout: "",
              stderr:
                'test/feature.test.ts:\nerror: expect(received).toContain("ENOENT")\n(fail) rejects ENOENT [1.00ms]\n 0 pass\n 1 fail\nRan 1 test across 1 file.',
            },
          }),
          bunRecord("r-rbg-genuine", "v-green", final),
        ],
        (ran) =>
          Effect.gen(function* () {
            expect(ran.said).toBe("settled");
            expect(yield* ran.asked("review-1")).toBe(true);
          }),
      );
    }),
  ));

test("pre-review leaves non-parseable test runners reviewer-checked", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${rig.projectDir}/test`, { recursive: true });
      yield* fs.writeFileString(
        `${rig.projectDir}/test/feature.test.ts`,
        `import { expect, test } from "bun:test";\ntest("works", () => expect(1).toBe(1));\n`,
      );
      const final = yield* fingerprint(rig.projectDir);
      yield* rig.queueOutputs([NOT_FIXED]);
      yield* preReviewWith(
        "r-rbg-pytest",
        [
          bunRecord("r-rbg-pytest", "v-pytest", final, {
            name: "pytest tests",
            executable: "/usr/bin/pytest",
            asked: "pytest",
            argv: ["tests"],
            tail: { stdout: "1 passed", stderr: "" },
          }),
        ],
        (ran) =>
          Effect.gen(function* () {
            expect(ran.said).toBe("settled");
            expect(yield* ran.asked("review-1")).toBe(true);
          }),
      );
    }),
  ));

test("pre-review blocks when bun test files change and no bun test verification was recorded", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${rig.projectDir}/test`, { recursive: true });
      yield* fs.writeFileString(
        `${rig.projectDir}/test/feature.test.ts`,
        `import { expect, test } from "bun:test";\ntest("works", () => expect(1).toBe(1));\n`,
      );
      const final = yield* fingerprint(rig.projectDir);
      yield* rig.queueOutputs([NOT_FIXED, NOT_FIXED, NOT_FIXED, NOT_FIXED]);
      yield* preReviewWith(
        "r-rbg-no-bun-test",
        [
          bunRecord("r-rbg-no-bun-test", "v-tc", final, {
            name: "typecheck",
            executable: "/usr/bin/bun",
            asked: "bun",
            argv: ["run", "typecheck"],
            tail: { stdout: "", stderr: "" },
          }),
        ],
        (ran) =>
          Effect.gen(function* () {
            expect(ran.said).toContain("before_review_failed");
            expect(yield* ran.asked("review-1")).toBe(false);
          }),
      );
    }),
  ));

test("pre-review hands back to the builder when builder Output claims new tests without red-before-green proof", () =>
  runEffect(
    Effect.gen(function* () {
      const final = yield* fingerprint(rig.projectDir);
      yield* rig.queueOutputs([NOT_FIXED, NOT_FIXED, NOT_FIXED, NOT_FIXED]);
      yield* preReviewWith(
        "r-rbg-claimed",
        [
          bunRecord("r-rbg-claimed", "v-green", final, {
            argv: ["test"],
          }),
        ],
        (ran) =>
          Effect.gen(function* () {
            expect(ran.said).toContain("before_review_failed");
            expect(yield* ran.asked("review-1")).toBe(false);
          }),
        { builderChanged: "Added unit tests for parser" },
      );
    }),
  ));

test("pre-review does not block when builder Output states no new tests were needed", () =>
  runEffect(
    Effect.gen(function* () {
      const final = yield* fingerprint(rig.projectDir);
      yield* rig.queueOutputs([NOT_FIXED, NOT_FIXED, NOT_FIXED, NOT_FIXED]);
      yield* preReviewWith(
        "r-rbg-no-new-tests",
        [bunRecord("r-rbg-no-new-tests", "v-green", final, { argv: ["test"] })],
        (ran) =>
          Effect.gen(function* () {
            expect(ran.said).toBe("settled");
            expect(yield* ran.asked("review-1")).toBe(true);
          }),
        { builderChanged: "No new tests were needed; existing coverage holds." },
      );
    }),
  ));

test("pre-review clears a new-tests claim when the fixer explicitly explains no new tests were added", () =>
  runEffect(
    Effect.gen(function* () {
      const final = yield* fingerprint(rig.projectDir);
      yield* rig.queueOutputs([
        {
          ...NOT_FIXED,
          fixed: [
            {
              title: "new or modified bun tests lack red-before-green verification",
              note: "No new tests were added; existing coverage holds.",
            },
          ],
        },
        NOT_FIXED,
        NOT_FIXED,
        NOT_FIXED,
      ]);
      yield* preReviewWith(
        "r-rbg-disclaimed",
        [bunRecord("r-rbg-disclaimed", "v-green", final, { argv: ["test"] })],
        (ran) =>
          Effect.gen(function* () {
            expect(ran.said).toBe("settled");
            expect(yield* ran.asked("review-1")).toBe(true);
          }),
        { builderChanged: "Added unit tests for parser" },
      );
    }),
  ));

test("standalone review post-fix pre-review gate ignores pre-existing MR tests the review Run never wrote", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* exec(["git", "branch", "-M", "master"], { cwd: rig.projectDir });
      yield* exec(["git", "update-ref", "refs/remotes/origin/master", "HEAD"], {
        cwd: rig.projectDir,
      });
      yield* exec(["git", "checkout", "-qb", "feature/mr-with-test"], { cwd: rig.projectDir });
      yield* fs.makeDirectory(`${rig.projectDir}/test`, { recursive: true });
      yield* fs.writeFileString(
        `${rig.projectDir}/test/mr.test.ts`,
        `import { expect, test } from "bun:test";\ntest("mr test", () => expect(1).toBe(1));\n`,
      );
      yield* exec(["git", "add", "-A"], { cwd: rig.projectDir });
      yield* exec(["git", "commit", "-qm", "add mr test"], { cwd: rig.projectDir });

      const runId = "r-review-mr-test";
      yield* rig.queueOutputs([
        {
          verdict: "findings",
          summary: "1 blocker",
          findings: [blocker("fix thing")],
          fixed: [],
          disputed: [],
          dropped: [],
        },
        {
          verdict: "clean",
          findings: [],
          fixed: [{ title: "fix thing", note: "Updated thing.ts without adding tests." }],
          disputed: [],
          checks: [],
        },
        {
          verdict: "clean",
          summary: "Clean",
          findings: [],
          fixed: [],
          disputed: [],
          dropped: [],
        },
      ]);

      const reviewEntry = new URL("../workflows/review.workflow.ts", import.meta.url).pathname;
      const prompts: Array<string> = [];
      const saidText = yield* Effect.gen(function* () {
        yield* (yield* Store).admit({
          request: `req-${runId}`,
          run: runId,
          workflow: "review",
          project: rig.projectDir,
          input: { target: "branch" },
          provenance: {},
          options: {},
          generation: "review@1",
          execution: `execution-${runId}`,
          task: null,
          parent: null,
        });
        yield* RunRecords.use((records) =>
          records.put(runId, "features.json", `{"before_review":true}`),
        );
        const entry = yield* loadEntry(reviewEntry);
        const made = entry.make(`review@${runId}`);
        // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Loaded workflows erase the author-declared error schema; this test inspects the captured result.
        const result = yield* made.workflow
          .execute({ runId, input: { target: "branch" } })
          .pipe(Effect.provide(made.layer), Effect.result);
        return said(result);
      }).pipe(
        Effect.provide(
          Layer.effect(Host)(
            Effect.map(Host, (baseHost) =>
              Host.of({
                ...baseHost,
                checkoutReviewed: () =>
                  Effect.succeed({ cwd: rig.projectDir, branch: "feature/mr-with-test" }),
                asking: (_id, question) => {
                  prompts.push(question.prompt);
                  return Effect.succeed(question.name === "post-1" ? "Fix findings" : "Don't post");
                },
              }),
            ),
          ).pipe(
            Layer.provideMerge(agentsLayer(hostOf())),
            Layer.provideMerge(
              Layer.succeed(Children)(Children.of({ start: nothing, result: nothing })),
            ),
            Layer.provideMerge(foundationLayer({ dir, userDir: rig.userDir })),
          ),
        ),
        Effect.scoped,
        Effect.orDie,
      );
      const joinedPrompts = Arr.join(prompts, "\n");
      expect(joinedPrompts).not.toContain("before_review_failed");
      expect(joinedPrompts).toContain("nothing blocking is left");
      expect(saidText).toContain("0 finding(s)");
    }),
  ));
