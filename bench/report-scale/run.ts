/* oxlint-disable effecttsgo/global-console, no-restricted-globals -- standalone benchmark driver run directly by `collie measure`. */
import { Database } from "bun:sqlite";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { DateTime, Effect, FileSystem, Layer, ManagedRuntime } from "effect";
import * as Str from "effect/String";
import * as Reactivity from "effect/reactivity/Reactivity";
import { encodeBlob } from "../../src/blob-codec";
import { readEnv } from "../../src/env";
import { connect } from "../../src/host";
import { stringifyJson } from "../../src/json";
import { reportFor } from "../../src/lifecycle";
import { platformLayer } from "../../src/platform";
import { DISPOSITION_JOURNAL, METRICS_JOURNAL, VERIFICATIONS_JOURNAL } from "../../src/run-records";
import { storeLayer } from "../../src/store";
import { epochMs } from "../../src/time";
import { stopHost } from "../../test/support/host";

const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const pad4 = (n: number) => Str.padStart(4, "0")(String(n));

const RUNS = 400;
const DAYS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
const END_MS = epochMs("2026-12-18T12:00:00.000Z");
const SINCE_7D_MS = END_MS - 7 * DAY_MS;
const SINCE_7D = isoAt(SINCE_7D_MS);
const START_MS = END_MS - DAYS * DAY_MS;
const root = new URL("../../", import.meta.url).pathname;

const TAIL_FILLER = Str.repeat(1400)("ok ");

const seedDatabase = (stateDir: string, projectDir: string) => {
  const db = new Database(`${stateDir}/host.db`);
  const prompts: Array<{ readonly dir: string; readonly file: string; readonly text: string }> = [];
  try {
    db.exec("PRAGMA synchronous = OFF");
    db.exec("PRAGMA journal_mode = WAL");

    const insertRun = db.prepare(`
      INSERT INTO collie_runs (
        run, execution, request, generation, workflow, project, task, parent,
        input, admitted, accepted, checkout, placing, provenance, options
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertArchive = db.prepare(`
      INSERT INTO collie_archive (task, archived_at, ending)
      VALUES (?, ?, ?)
    `);
    const insertFact = db.prepare(`
      INSERT INTO collie_run_facts (run, name, data) VALUES (?, ?, ?)
    `);
    const insertDecision = db.prepare(`
      INSERT INTO collie_decisions (
        run, decision, prompt, options, asked, answer, answered, request
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertLaunch = db.prepare(`
      INSERT INTO collie_launches (run, stem, record, ordered, ordered_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    const insertLine = db.prepare(`
      INSERT INTO collie_run_lines (run, journal, seq, kind, key, line)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertBlob = db.prepare(`
      INSERT INTO collie_run_blobs (run, journal, seq, body)
      VALUES (?, ?, ?, ?)
    `);
    const insertDispLatest = db.prepare(`
      INSERT INTO collie_run_disposition_latest (run, seq, line)
      VALUES (?, ?, ?)
    `);

    let expected7d = 0;
    let expectedRounds = 0;
    let expectedMerged = 0;

    db.transaction(() => {
      for (let i = 0; i < RUNS; i++) {
        const tag = pad4(i);
        const runId = `run-bench-${tag}`;
        const execution = `exec-bench-${tag}`;
        const request = `req-bench-${tag}`;
        const task = `task-bench-${tag}`;
        const workflow = i % 4 === 0 ? "review" : "implement";
        const generation = `gen-bench-${workflow}`;
        const admittedMs = START_MS + Math.floor(((i + 1) / RUNS) * (END_MS - START_MS));
        const admitted = isoAt(admittedMs);
        const doneAt = isoAt(admittedMs + 120_000);
        if (admittedMs >= SINCE_7D_MS) {
          expected7d += 1;
        }

        const closesText =
          i % 3 === 0 ? `Fix bench item ${i}. Closes #${100 + i}` : `Bench item ${i}`;
        insertRun.run(
          runId,
          execution,
          request,
          generation,
          workflow,
          projectDir,
          task,
          null,
          stringifyJson({ goal: closesText }),
          admitted,
          admitted,
          projectDir,
          stringifyJson({}),
          stringifyJson({}),
          stringifyJson({}),
        );

        const failed = i % 10 === 0;
        insertArchive.run(task, admittedMs + 3_600_000, failed ? "failed" : "done");

        insertFact.run(
          runId,
          "terminal.json",
          stringifyJson(
            failed
              ? { status: "failed", reason: `bench failure ${i}`, entry: "" }
              : { status: "complete", value: `done ${i}` },
          ),
        );

        if (i % 2 === 0) {
          insertFact.run(runId, "merge-request", `https://github.com/cego/collie/pull/${1000 + i}`);
          insertDecision.run(
            runId,
            "go-1",
            "Proceed?",
            stringifyJson(["yes", "no"]),
            admitted,
            "yes",
            doneAt,
            `ans-${i}`,
          );
          const dispLine = stringifyJson({
            at: doneAt,
            kind: "merged",
            by: "human",
            ref: `https://github.com/cego/collie/pull/${1000 + i}`,
            note: null,
          });
          insertLine.run(runId, DISPOSITION_JOURNAL, 0, "merged", null, dispLine);
          insertDispLatest.run(runId, 0, dispLine);
          expectedMerged += 1;
        }

        const agentDir = `${stateDir}/agents/${runId}`;
        insertLaunch.run(
          runId,
          "build",
          stringifyJson({
            agent: `b-${i}`,
            output: `${agentDir}/build.out`,
            reused: false,
            runId,
            operation: "build",
            role: "builder",
            workflow,
            harness: "claude",
            at: admittedMs + 1000,
          }),
          0,
          admittedMs + 1000,
        );

        if (i % 2 === 0) {
          expectedRounds += 1;
          for (let round = 1; round <= 2; round++) {
            const stem = `review-${round}`;
            insertLaunch.run(
              runId,
              stem,
              stringifyJson({
                agent: `r-${i}-${round}`,
                output: `${agentDir}/${stem}.out`,
                reused: false,
                runId,
                operation: stem,
                role: "reviewer",
                workflow,
                harness: "claude",
                at: admittedMs + 10_000 * round,
                round,
                of: 3,
              }),
              round,
              admittedMs + 10_000 * round,
            );
            prompts.push({
              dir: agentDir,
              file: `${agentDir}/${stem}.prompt.md`,
              text: `# Review\n\nIteration ${round} of at most 3.\n\nReview changes for ${runId}.\n`,
            });
          }
        }

        const auditLines = [
          stringifyJson({
            at: admitted,
            operation: "start",
            request: `s-${i}`,
            actor: { origin: "cli-tty" },
            result: "ok",
          }),
          ...(i % 3 === 0
            ? [
                stringifyJson({
                  at: isoAt(admittedMs + 30_000),
                  operation: "steer",
                  request: `st-${i}`,
                  actor: { origin: "desktop" },
                  result: "ok",
                }),
              ]
            : []),
          ...(i % 5 === 0
            ? [
                stringifyJson({
                  at: isoAt(admittedMs + 55_000),
                  operation: "resume",
                  request: `rs-${i}`,
                  actor: { origin: "desktop" },
                  result: "ok",
                }),
              ]
            : []),
        ];
        for (let seq = 0; seq < auditLines.length; seq++) {
          insertLine.run(runId, "operations.jsonl", seq, null, null, "");
          insertBlob.run(runId, "operations.jsonl", seq, encodeBlob(auditLines[seq]!));
        }

        for (let v = 0; v < 3; v++) {
          const verAt = isoAt(admittedMs + 20_000 + v * 5000);
          const result = v === 0 && i % 4 === 0 ? "fail" : "pass";
          const brief = {
            id: `v-${i}-${v}`,
            at: verAt,
            name: v === 2 ? "bun" : `test-${v}`,
            executable: "/usr/bin/bun",
            argv: ["test", `file-${v}.test.ts`],
            cwd: projectDir,
            start: { head_sha: "abc123", fingerprint: `fp-${v}` },
            end: { head_sha: "abc123", fingerprint: `fp-${v}` },
            exit: result === "pass" ? 0 : 1,
            result,
            seconds: 1.2,
            by: v === 0 ? "collie" : "agent",
          };
          const full = { ...brief, tail: { stdout: TAIL_FILLER, stderr: "" } };
          insertLine.run(runId, VERIFICATIONS_JOURNAL, v, result, brief.name, stringifyJson(brief));
          insertBlob.run(runId, VERIFICATIONS_JOURNAL, v, encodeBlob(stringifyJson(full)));
        }

        const stepEvents = [
          { at: isoAt(admittedMs + 5000), kind: "enter", step: { id: "build" } },
          { at: isoAt(admittedMs + 45_000), kind: "leave", step: { id: "build" } },
          { at: isoAt(admittedMs + 65_000), kind: "enter", step: { id: "review" } },
          { at: isoAt(admittedMs + 95_000), kind: "leave", step: { id: "review" } },
        ];
        for (let seq = 0; seq < stepEvents.length; seq++) {
          insertLine.run(
            runId,
            "steps.jsonl",
            seq,
            stepEvents[seq]!.kind,
            null,
            stringifyJson(stepEvents[seq]!),
          );
        }

        const metricLines = [
          {
            at: isoAt(admittedMs + 15_000),
            kind: "context",
            subject: `b-${i}`,
            value: 40_000 + (i % 50) * 1000,
            note: "",
          },
          {
            at: isoAt(admittedMs + 20_000),
            kind: "verification",
            subject: `v-${i}-0`,
            value: 1,
            note: i % 4 === 0 ? "fail" : "pass",
          },
          {
            at: isoAt(admittedMs + 25_000),
            kind: "verification",
            subject: `v-${i}-1`,
            value: 0,
            note: "pass",
          },
          {
            at: isoAt(admittedMs + 30_000),
            kind: "round",
            subject: "review",
            value: i % 2 === 0 ? 2 : 1,
            note: "",
          },
          ...(i % 5 === 0
            ? [
                {
                  at: isoAt(admittedMs + 50_000),
                  kind: "halt",
                  subject: "build",
                  value: 0,
                  note: "waiting on check",
                  cause: "ci-job-absent",
                  park: `p-${i}`,
                },
                {
                  at: isoAt(admittedMs + 58_000),
                  kind: "recovery",
                  subject: "build",
                  value: 8000,
                  note: "",
                  cause: "ci-job-absent",
                  action: "resumed",
                  outcome: "resumed",
                  recoveryId: `rec-${i}`,
                  park: `p-${i}`,
                  since: isoAt(admittedMs + 50_000),
                },
              ]
            : []),
        ];
        for (let seq = 0; seq < metricLines.length; seq++) {
          insertLine.run(
            runId,
            METRICS_JOURNAL,
            seq,
            metricLines[seq]!.kind,
            null,
            stringifyJson(metricLines[seq]!),
          );
        }
      }
    })();

    return { expected7d, expectedRounds, expectedMerged, prompts };
  } finally {
    db.close();
  }
};

const runtime = ManagedRuntime.make(platformLayer);

try {
  const result = await runtime.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "crs-" });
        const stateDir = `${tmp}/state`;
        const userDir = `${tmp}/user`;
        const installDir = `${tmp}/install`;
        const homeDir = `${tmp}/home`;
        const projectDir = `${tmp}/project`;
        for (const dir of [stateDir, userDir, installDir, homeDir, projectDir]) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }

        Object.assign(Bun.env, {
          HOME: homeDir,
          COLLIE_ROOT: installDir,
          COLLIE_STATE_DIR: stateDir,
          COLLIE_USER_DIR: userDir,
          COLLIE_CWD: projectDir,
          COLLIE_HOST: stringifyJson([process.execPath, `${root}src/main.ts`]),
          COLLIE_HOST_WATCH_PID: String(process.pid),
          COLLIE_HOST_STOP_GRACE: "100 millis",
          COLLIE_RELEASES: "http://127.0.0.1:9",
        });
        delete Bun.env.OTEL_EXPORTER_OTLP_ENDPOINT;
        delete Bun.env.HC_SESSION;

        const sqlite = SqliteClient.layer({ filename: `${stateDir}/host.db` });
        yield* Effect.scoped(
          Layer.build(
            storeLayer(stateDir).pipe(
              Layer.provideMerge(sqlite),
              Layer.provideMerge(Reactivity.layer),
            ),
          ),
        );

        const expected = seedDatabase(stateDir, projectDir);
        const dirs = new Set<string>();
        for (const prompt of expected.prompts) {
          if (!dirs.has(prompt.dir)) {
            dirs.add(prompt.dir);
            yield* fs.makeDirectory(prompt.dir, { recursive: true });
          }
          yield* fs.writeFileString(prompt.file, prompt.text);
        }

        const env = readEnv({
          HOME: homeDir,
          COLLIE_ROOT: installDir,
          COLLIE_STATE_DIR: stateDir,
          COLLIE_USER_DIR: userDir,
          COLLIE_CWD: projectDir,
        });

        yield* Effect.addFinalizer(() => stopHost(stateDir).pipe(Effect.ignore));
        yield* Effect.scoped(connect(stateDir).pipe(Effect.orDie));

        const beganAll = performance.now();
        const reportAll = yield* reportFor(env, null);
        const report_all_ms = performance.now() - beganAll;
        if (!reportAll.ok) {
          return yield* Effect.die(new Error(`all report failed: ${reportAll.error.message}`));
        }
        if (reportAll.report.total !== RUNS) {
          return yield* Effect.die(
            new Error(`all report total ${reportAll.report.total} !== ${RUNS}`),
          );
        }
        if (reportAll.report.measures.rounds.runs.length !== expected.expectedRounds) {
          return yield* Effect.die(
            new Error(
              `rounds count ${reportAll.report.measures.rounds.runs.length} !== ${expected.expectedRounds}`,
            ),
          );
        }
        if (reportAll.report.measures.dispositions.merged.count !== expected.expectedMerged) {
          return yield* Effect.die(
            new Error(
              `merged count ${reportAll.report.measures.dispositions.merged.count} !== ${expected.expectedMerged}`,
            ),
          );
        }

        const began7d = performance.now();
        const report7d = yield* reportFor(env, SINCE_7D);
        const report_7d_ms = performance.now() - began7d;
        if (!report7d.ok) {
          return yield* Effect.die(new Error(`7d report failed: ${report7d.error.message}`));
        }
        if (report7d.report.total !== expected.expected7d) {
          return yield* Effect.die(
            new Error(`7d report total ${report7d.report.total} !== ${expected.expected7d}`),
          );
        }

        return {
          report_7d_ms: Number(report_7d_ms.toFixed(2)),
          report_all_ms: Number(report_all_ms.toFixed(2)),
          runs: reportAll.report.total,
        };
      }),
    ),
  );
  console.log(stringifyJson(result));
} finally {
  await runtime.dispose();
}
