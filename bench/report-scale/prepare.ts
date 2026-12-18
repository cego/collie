const root = new URL("../../", import.meta.url).pathname;

if (!(await Bun.file(`${root}node_modules/effect/package.json`).exists())) {
  const ran = Bun.spawnSync(["bun", "install", "--frozen-lockfile"], {
    cwd: root,
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (ran.exitCode !== 0) {
    process.exit(ran.exitCode ?? 1);
  }
}
