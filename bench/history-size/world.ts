import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Effect, Schedule } from "effect";
import { filledSinceStart } from "../record-open/guards";
import { GIT_QUIET } from "../../test/support/git-quiet";
import { testBunfig } from "../../test/support/packages";
import { stringifyJson } from "../../src/json";

export const root = new URL("../../", import.meta.url).pathname;
export const binary = `${root}bin/collie`;
export const keptOf = (history: number) => `${root}.scratch/history-size/h${history}`;
// WARNING: host.db keeps absolute paths, so a sample runs where its fixture was seeded; the host's socket is under it, so the path stays short.
const base = tmpdir();
export const liveOf = (history: number) =>
  `${base}/chs-${Bun.hash(root).toString(16).slice(0, 8)}-${history}`;

export const worldOf = (live: string) => ({
  live,
  install: `${live}/install`,
  user: `${live}/install/user/workflows`,
  config: `${live}/install/user`,
  state: `${live}/state`,
  home: `${live}/home`,
  project: `${live}/project`,
  bin: `${live}/bin`,
  core: `${live}/hc.sock`,
  queue: `${live}/home/outputs.json`,
  manifest: `${live}/manifest.json`,
});
export type World = ReturnType<typeof worldOf>;

const ran = (argv: ReadonlyArray<string>) => {
  const done = Bun.spawnSync([...argv], { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
  if (done.exitCode !== 0) {
    process.exit(done.exitCode ?? 1);
  }
};
const git = (argv: ReadonlyArray<string>) =>
  Bun.spawnSync(["git", ...argv], { cwd: root }).stdout.toString();
export const hash = (parts: ReadonlyArray<string>) => Bun.hash(parts.join("\0")).toString(16);
export const readOr = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

export const builtBinary = () => {
  if (!existsSync(`${root}node_modules/effect/package.json`)) {
    ran(["bun", "install", "--frozen-lockfile"]);
  }
  const tree = hash([
    git(["rev-parse", "HEAD"]),
    git(["diff", "HEAD"]),
    ...git(["ls-files", "--others", "--exclude-standard"])
      .split("\n")
      .filter((path) => path !== "")
      .map((path) => `${path}\0${readFileSync(`${root}${path}`, "utf8")}`),
  ]);
  const binaryStamp = `${root}.scratch/history-size/binary.stamp`;
  mkdirSync(`${root}.scratch/history-size`, { recursive: true });
  if (!existsSync(binary) || readOr(binaryStamp) !== tree) {
    ran(["bun", "run", "build"]);
    writeFileSync(binaryStamp, tree);
  }
  return tree;
};

const REFUSED = ["gh", "glab", "herdr", "codex", "opencode", "pi"];

export const make = (world: World) => {
  for (const dir of [world.user, world.state, world.home, world.project, world.bin]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(`${world.home}/.bunfig.toml`, testBunfig);
  writeFileSync(
    `${world.bin}/claude`,
    `#!/bin/sh\n[ "$1" = --help ] && echo "  --autocompact <auto|tokens>" && exit 0\nexit 1\n`,
    { mode: 0o755 },
  );
  for (const tool of REFUSED) {
    const body =
      tool === "gh"
        ? `#!/bin/sh\n[ "$1" = auth ] && echo "You are not logged into any GitHub hosts." >&2\nexit 1\n`
        : `#!/bin/sh\necho "history-size: ${tool} refused" >&2\nexit 1\n`;
    writeFileSync(`${world.bin}/${tool}`, body, {
      mode: 0o755,
    });
  }
  copyFileSync(
    `${root}bench/history-size/workflows/bench-live.workflow.ts`,
    `${world.user}/bench-live.workflow.ts`,
  );
  Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: world.project });
};

export const enter = (world: World, extra: Record<string, string> = {}) => {
  delete Bun.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  delete Bun.env.HC_SESSION;
  delete Bun.env.XDG_CONFIG_HOME;
  delete Bun.env.SHELL;
  Object.assign(Bun.env, {
    ...GIT_QUIET,
    TMPDIR: world.live,
    HOME: world.home,
    COLLIE_ROOT: world.install,
    COLLIE_STATE_DIR: world.state,
    COLLIE_USER_DIR: world.config,
    COLLIE_CWD: world.project,
    COLLIE_HOST: stringifyJson([binary]),
    COLLIE_HOST_WATCH_PID: String(process.pid),
    COLLIE_HOST_STOP_GRACE: "100 millis",
    COLLIE_HOST_LOG_FLUSH: "20 millis",
    HC_SOCKET: world.core,
    COLLIE_RELEASES: "http://127.0.0.1:9",
    PATH: `${world.bin}:${Bun.env.PATH ?? ""}`,
    ...extra,
  });
};

export const waitFilled = (world: World) =>
  Effect.sync(() => {
    const log = `${world.state}/host.log`;
    return existsSync(log) ? readFileSync(log, "utf8") : "";
  }).pipe(
    Effect.repeat({ until: filledSinceStart, schedule: Schedule.spaced("100 millis") }),
    Effect.timeout("30 minutes"),
  );
