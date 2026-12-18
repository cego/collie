/* oxlint-disable effecttsgo/global-console -- benchmark harness prints JSON metrics to stdout. */
import * as Arr from "effect/Array";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Reactivity from "effect/reactivity/Reactivity";
import { Effect, FileSystem, Layer, ManagedRuntime, Option } from "effect";
import { Artefacts, blob } from "../../src/artefacts";
import { sha256Hex } from "../../src/attachments";
import { stringifyJson } from "../../src/json";
import { platformLayer } from "../../src/platform";
import { recordsLayer } from "../../src/records";
import type { RunFacts } from "../../src/runs";
import { storeLayer } from "../../src/store";

const SIZES = [
  256 * 1024,
  1024 * 1024,
  4 * 1024 * 1024,
  8 * 1024 * 1024,
  16 * 1024 * 1024,
] as const;
const ROUNDS = 8;
const ACTOR = { origin: "cli", requestId: "bench" } as const;

const fillFixture = (size: number, seed: number) => {
  const chunk = new Uint8Array(4096);
  let state = (seed * 0x9e_37_79_b1) >>> 0;
  for (let i = 0; i < chunk.length; i++) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    chunk[i] = (state >>> 24) & 0xff;
  }
  const bytes = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size; offset += chunk.length) {
    const len = Math.min(chunk.length, size - offset);
    bytes.set(chunk.subarray(0, len), offset);
  }
  bytes[0] = seed & 0xff;
  bytes[size - 1] = (seed >>> 8) & 0xff;
  return bytes;
};

const makeRun = (stateDir: string) => {
  const id = "bench-artefact-single-read";
  const returned: RunFacts = {
    id,
    workflow: "implement",
    project: "/project",
    cwd: "/project",
    task: null,
    parent: null,
    outcome: "unspecified",
    created: "2026-09-14T10:00:00Z",
    finished: null,
    state: "running",
    settled: { inputs: {}, strategies: {}, sources: {} },
    branch: null,
    mr: null,
    landing: null,
    workspace: null,
    worktree: null,
    dir: `${stateDir}/runs/${id}`,
    evidence: `${stateDir}/evidence/${id}`,
    asking: [],
    answered: [],
    held: false,
    repo: null,
    parked: null,
    awaiting: null,
    undriven: false,
    note: null,
    summary: null,
  };
  return returned;
};

const records = recordsLayer.pipe(
  Layer.provideMerge(storeLayer()),
  Layer.provide(Layer.orDie(SqliteClient.layer({ filename: ":memory:" }))),
  Layer.provide(Reactivity.layer),
);

const runtime = ManagedRuntime.make(platformLayer);

const result = await runtime.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const catalogue = yield* Artefacts;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-bench-artefact-" });
      const run = makeRun(dir);
      const sourceDir = `${dir}/sources`;
      const planDir = `${run.dir}/plan`;
      yield* fs.makeDirectory(run.dir, { recursive: true });
      yield* fs.makeDirectory(run.evidence, { recursive: true });
      yield* fs.makeDirectory(sourceDir, { recursive: true });
      yield* fs.makeDirectory(planDir, { recursive: true });

      const registered: Array<{
        readonly path: string;
        readonly bytes: Buffer;
        readonly digest: string;
      }> = [];
      const planned: Array<{
        readonly name: string;
        readonly bytes: Buffer;
        readonly digest: string;
      }> = [];

      for (let i = 0; i < SIZES.length; i++) {
        const size = SIZES[i]!;
        const regBytes = fillFixture(size, i + 1);
        const regPath = `${sourceDir}/reg-${i}.bin`;
        yield* fs.writeFile(regPath, regBytes);
        registered.push({ path: regPath, bytes: regBytes, digest: sha256Hex(regBytes) });

        const planBytes = fillFixture(size, i + 101);
        const planName = `plan-${i}.bin`;
        yield* fs.writeFile(`${planDir}/${planName}`, planBytes);
        planned.push({ name: planName, bytes: planBytes, digest: sha256Hex(planBytes) });
      }

      let mismatches = 0;

      for (let round = 0; round < ROUNDS; round++) {
        for (let i = 0; i < registered.length; i++) {
          const entry = registered[i]!;
          const receipt = yield* catalogue.register(
            run,
            "bench",
            { path: entry.path },
            `reg-${round}-${i}`,
            ACTOR,
          );
          if (receipt.item.digest !== entry.digest || receipt.item.size !== entry.bytes.length) {
            mismatches += 1;
          }
        }
        const observed = yield* catalogue.observePlan(run);
        if (observed.length !== planned.length) {
          mismatches += 1;
        }
        for (let i = 0; i < planned.length; i++) {
          const entry = planned[i]!;
          const found = Option.getOrUndefined(
            Arr.findFirst(observed, (one) => one.ref === `plan:${entry.name}`),
          );
          if (
            found === undefined ||
            found.digest !== entry.digest ||
            found.size !== entry.bytes.length
          ) {
            mismatches += 1;
          }
        }
      }

      for (const entry of registered) {
        const retained = yield* fs.readFile(blob(run, entry.digest));
        if (Buffer.compare(retained, entry.bytes) !== 0 || sha256Hex(retained) !== entry.digest) {
          mismatches += 1;
        }
      }
      for (const entry of planned) {
        const retained = yield* fs.readFile(blob(run, entry.digest));
        if (Buffer.compare(retained, entry.bytes) !== 0 || sha256Hex(retained) !== entry.digest) {
          mismatches += 1;
        }
      }

      return {
        files: registered.length + planned.length,
        rounds: ROUNDS,
        mismatches,
      };
    }).pipe(Effect.provide(records)),
  ),
);

await runtime.dispose();
console.log(stringifyJson(result));
