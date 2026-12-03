import * as Arr from "effect/Array";
import * as Struct from "effect/Struct";
import * as Option from "effect/Option";
import { pipe } from "effect/Function";
import * as Str from "effect/String";
import { afterAll, afterEach, beforeAll, beforeEach, setDefaultTimeout } from "bun:test";
import { Clock, Effect, Path, Schedule } from "effect";
// WARNING: Bun's preload mutates the environment inherited by tests; Config is read-only.
/* oxlint-disable effecttsgo/process-env */
// WARNING: The exit listener must finish cleanup synchronously; Effect FileSystem is asynchronous.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"; // oxlint-disable-line effecttsgo/node-builtin-import
const { dirname, join, relative } = Effect.runSync(Path.Path.pipe(Effect.provide(Path.layer)));
import { GIT_QUIET } from "./git-quiet";
import { alive, kill, MARKER, marked, rootBase } from "./sweep";
import { testBunfig } from "./packages";
import { stopLeftover, testStarted } from "./running";

// WARNING: Bun reads no default timeout from bunfig, and this overrides --timeout.
setDefaultTimeout(30_000);

// WARNING: cargo's toolchain (rustup, mise, mbx) lives under the operator's HOME, which makeRoot replaces.
process.env.COLLIE_TEST_OPERATOR_HOME ??= process.env.HOME;
const base = rootBase();
let root = "";
const makeRoot = () => {
  root = mkdtempSync(join(base, `collie-test-${process.pid}-`));
  process.env.TMPDIR = root;
  process.env[MARKER] = root;
  process.env.HOME = join(root, "home");
  mkdirSync(process.env.HOME);
  writeFileSync(join(process.env.HOME, ".bunfig.toml"), testBunfig);
  // WARNING: Git 2.47+ detaches the maintenance a commit starts, which writes into a test's repository while the test removes it.
  writeFileSync(
    join(process.env.HOME, ".gitconfig"),
    "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n",
  );
};
makeRoot();
// WARNING: Bun.main is the file running now, which is set per test when several files run in one process.
const nameTestFile = () => {
  process.env.COLLIE_TEST_FILE = relative(new URL("../..", import.meta.url).pathname, Bun.main);
};
nameTestFile();
Object.assign(process.env, GIT_QUIET);
process.env.COLLIE_HOST_WATCH_PID = String(process.pid);
// WARNING: Kept well inside settled below, so a host told to stop is gone before the check.
process.env.COLLIE_HOST_STOP_GRACE ??= "100 millis";
for (const key of Struct.keys(process.env)) {
  if (pipe(key, Str.startsWith("HERDR_"))) {
    delete process.env[key];
  }
}
delete process.env.COLLIE_USER_DIR;
delete process.env.COLLIE_STATE_DIR;
delete process.env.COLLIE_ROOT;
// WARNING: Never the human's core: a host a test starts keeps its board and chat terminals there.
process.env.HC_SOCKET = "/nonexistent/collie-test/hc.sock";
delete process.env.HC_SESSION;
process.env.COLLIE_RELEASES = "http://127.0.0.1:9";
delete process.env.COLLIE_CWD;
// WARNING: the operator's projects root: doctor and collie_installation would walk every checkout under it.
delete process.env.GITTE_CWD;
delete process.env.XDG_CONFIG_HOME;
process.env.BUN_INSTALL_CACHE_DIR = new URL(
  "../../.scratch/test-packages",
  import.meta.url,
).pathname;
const proc = new URL("../../.scratch/test-proc", import.meta.url).pathname;
mkdirSync(join(proc, "pressure"), { recursive: true });
writeFileSync(join(proc, "meminfo"), "MemTotal: 104857600 kB\nMemAvailable: 52428800 kB\n");
writeFileSync(
  join(proc, "pressure", "memory"),
  "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
);
process.env.COLLIE_PROC = proc;
// WARNING: never the real Machine's free disk: under a tenth free, every launch would wait for space.
writeFileSync(
  join(proc, "df"),
  "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/test 104857600 0 104857600 0% /\n",
);
process.env.COLLIE_DF = join(proc, "df");

let spawned = false;
// oxlint-disable-next-line anti-slop/no-unknown-parameters, quality/no-unknown-returns -- Bun overloads have different argument/result types; the forwarding shim treats them as opaque.
type Spawn = (first: unknown, options?: { env?: unknown }) => unknown;
const inherit = <F extends typeof Bun.spawn | typeof Bun.spawnSync>(spawn: F) => {
  // WARNING: only Bun's spawn functions enter this adapter, with their original receiver-free arguments.
  const call = spawn as Spawn;
  // WARNING: each overload's result is returned unchanged; only the default environment is replaced.
  // oxlint-disable-next-line anti-slop/no-unknown-parameters
  return ((first: unknown, options?: { env?: unknown }) => {
    spawned = true;
    // WARNING: each overload's first argument is either an argv array or an options object.
    return Arr.isArray(first)
      ? call(first, { ...options, env: options?.env ?? process.env })
      : call({ ...(first as object), env: (first as { env?: unknown }).env ?? process.env });
  }) as F;
};
Bun.spawn = inherit(Bun.spawn);
Bun.spawnSync = inherit(Bun.spawnSync);

// WARNING: Scans each live host's lock under this root, not the process table, which is too slow to read after every test.
const hosts = () =>
  entries().length === 0
    ? []
    : Arr.flatMap(
        [
          ...new Bun.Glob("**/host.lock").scanSync({
            cwd: root,
            dot: true,
            absolute: true,
          }),
        ],
        (lock) => {
          const pid = Number(
            Option.getOrUndefined(
              Option.map(
                Option.fromNullishOr(/"pid":\s*(\d+)/.exec(readFileSync(lock, "utf8"))),
                (present) => present[1],
              ),
            ) ?? 0,
          );
          return pid > 0 && pid !== process.pid && alive(pid)
            ? [
                {
                  pid,
                  dir: dirname(lock),
                },
              ]
            : [];
        },
      );

const entries = () => Arr.filter(readdirSync(root), (name) => name !== "home");

// WARNING: Settle well inside a hook's own timeout, so what is left is reported rather than timed out.
const settled = <A>(find: () => ReadonlyArray<A>) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + 2500;
    return yield* Effect.sync(find).pipe(
      Effect.repeat({
        until: (left) => left.length === 0,
        schedule: Schedule.spaced(100).pipe(Schedule.while(({ now }) => now < deadline)),
      }),
    );
  });

beforeAll(() => {
  spawned = false;
  if (!existsSync(root)) {
    makeRoot();
  }
});

let before = new Set<string>();
beforeEach(() => {
  testStarted();
  nameTestFile();
  before = new Set(entries());
});

// WARNING: a timed-out test's work is stopped first, or its late cleanup changes the next test's environment.
afterEach(() =>
  stopLeftover().then(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        const left = yield* settled(hosts);
        for (const one of left) {
          kill(one.pid);
        }
        const made = Arr.filter(entries(), (name) => !before.has(name));
        for (const name of made) {
          rmSync(join(root, name), { recursive: true, force: true });
        }
        const problems = [
          ...Arr.map(left, (one) => `host pid ${one.pid} on ${one.dir}`),
          ...Arr.map(made, (name) => `directory ${join(root, name)}`),
        ];
        if (problems.length > 0) {
          return yield* Effect.die(
            new Error(
              `The test left ${problems.length} thing(s) behind: ${Arr.join(problems, "; ")}`,
            ),
          );
        }
      }),
    ),
  ),
);

afterAll(() =>
  Effect.runPromise(
    Effect.gen(function* () {
      const left = spawned ? yield* settled(() => marked(root)) : [];
      for (const one of left) {
        kill(one.pid);
      }
      const made = entries();
      rmSync(root, { recursive: true, force: true });
      const problems = [
        ...Arr.map(left, (one) => `process pid ${one.pid} (${one.command})`),
        ...Arr.map(made, (name) => `directory ${join(root, name)}`),
      ];
      if (problems.length > 0) {
        return yield* Effect.die(
          new Error(
            `The file left ${problems.length} thing(s) behind: ${Arr.join(problems, "; ")}`,
          ),
        );
      }
    }),
  ),
);

process.on("exit", () => {
  for (const one of hosts()) {
    kill(one.pid);
  }
  rmSync(root, { recursive: true, force: true });
});
