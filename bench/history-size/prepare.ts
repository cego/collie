import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { Effect } from "effect";
import { connect } from "../../src/host";
import { stringifyJson } from "../../src/json";
import { runEffect } from "../../test/support/effect";
import { serveFakeHc } from "../../test/support/fake-hc";
import { stopHost } from "../../test/support/host";
import { refusal } from "../record-open/guards";
import { cloneHistory, seedLive } from "./seed";
import {
  builtBinary,
  enter,
  hash,
  keptOf,
  liveOf,
  make,
  readOr,
  root,
  waitFilled,
  worldOf,
} from "./world";

const SIZES = [1000, 10_000];
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

const run = (argv: ReadonlyArray<string>) => {
  const ran = Bun.spawnSync([...argv], { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
  if (ran.exitCode !== 0) {
    process.exit(ran.exitCode ?? 1);
  }
};

builtBinary();

const fixtureInputs = [
  "bench/history-size/seed.ts",
  "bench/history-size/world.ts",
  "bench/history-size/prepare.ts",
  "bench/history-size/workflows/bench-live.workflow.ts",
  "src/store.ts",
  "src/records.ts",
  "src/run-records.ts",
  "src/archive.ts",
];

const seed = (history: number) =>
  Effect.gen(function* () {
    const world = worldOf(liveOf(history));
    const refused = yield* refusal(
      { state: world.state, socket: `${world.state}/host.sock` },
      { home: homedir(), env: Bun.env },
    );
    if (refused !== null) {
      return yield* Effect.die(new Error(refused));
    }
    rmSync(world.live, { recursive: true, force: true });
    make(world);
    enter(world);
    const core = yield* serveFakeHc(
      world.core,
      `${world.live}/core-calls.jsonl`,
      yield* Effect.scope,
      world.queue,
    );
    yield* Effect.addFinalizer(() => stopHost(world.state));
    const seeded = yield* seedLive({
      client: yield* connect(world.state),
      core,
      state: world.state,
      project: world.project,
      queue: world.queue,
    });
    yield* stopHost(world.state);
    const runs = cloneHistory(world.state, seeded.template, history, -MONTH_MS);
    rmSync(`${world.state}/host.log`, { force: true });
    yield* connect(world.state);
    yield* waitFilled(world);
    yield* stopHost(world.state);
    writeFileSync(
      world.manifest,
      stringifyJson({ ...seeded, history: runs, terminals: core.held() }),
    );
    return world;
  }).pipe(Effect.scoped);

const asked = Bun.argv.slice(2).map(Number);
const sizes = asked.length === 0 ? SIZES : asked;
// WARNING: a seeding host takes this process's environment as it was when the first one entered its world, so each size seeds in a process of its own.
if (sizes.length > 1) {
  const children = sizes.map((history) =>
    Bun.spawn([process.execPath, import.meta.path, String(history)], {
      cwd: root,
      stdio: ["ignore", "inherit", "inherit"],
    }),
  );
  const codes = await Promise.all(children.map((child) => child.exited));
  const failed = codes.find((code) => code !== 0);
  process.exit(failed ?? 0);
}
for (const history of sizes) {
  const kept = keptOf(history);
  const stamp = hash([
    liveOf(history),
    ...fixtureInputs.map((file) => readFileSync(`${root}${file}`, "utf8")),
  ]);
  if (readOr(`${kept}.stamp`) === stamp) {
    console.error(`history-size: the ${history} History fixture is kept already`);
    continue;
  }
  const began = Date.now();
  const world = await runEffect(seed(history));
  rmSync(kept, { recursive: true, force: true });
  rmSync(`${world.state}/host.sock`, { force: true });
  run(["cp", "-a", world.live, kept]);
  rmSync(world.live, { recursive: true, force: true });
  writeFileSync(`${kept}.stamp`, stamp);
  console.error(
    `history-size: seeded ${history} History Runs in ${Math.round((Date.now() - began) / 1000)} s`,
  );
}
