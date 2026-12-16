import * as Arr from "effect/Array";
import { Effect } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { gitlabHostOf } from "../config";
import { FETCH_LIMIT, answered, failed, onPath, passed } from "../doctor-check";
import type { Check } from "../doctor-check";
import type { PluginEnv } from "../env";
import { forgeHere } from "../mr";
import type { Runner } from "../mr";
import { checkoutsUnder, projectsRoot } from "../projects";

const HOST = "github.com";

export const GITHUB_CLI = {
  cli: "gh",
  label: "GitHub",
  installFix: "install gh — https://cli.github.com",
  loginFix: `gh auth login --hostname ${HOST}`,
} as const;

export const githubChecks = Effect.fn("Doctor.githubChecks")(function* (
  env: PluginEnv,
  search: string,
  run: Runner<ChildProcessSpawner.ChildProcessSpawner>,
) {
  const gitlabHost = yield* gitlabHostOf(env);
  // WARNING: asked together: one git after another is a second per few dozen checkouts, on every doctor and every chat collie_installation.
  const forges = yield* Effect.forEach(
    yield* checkoutsUnder((yield* projectsRoot(env)).path),
    (checkout) => forgeHere(checkout, run, gitlabHost),
    { concurrency: 8 },
  );
  const used = Arr.filter(forges, (here) => here.ok && here.forge.name === "github").length;
  if (used === 0) {
    return [];
  }
  const by = `used by ${used} checkout${used === 1 ? "" : "s"}`;
  if ((yield* onPath(search, "gh")) === null) {
    return [
      {
        name: "gh",
        ...failed(
          `not installed; Runs on GitHub repositories cannot open or review pull requests (${by})`,
          "install gh — https://cli.github.com",
        ),
      },
    ] satisfies Array<Check>;
  }
  const auth = yield* answered(run("gh", ["auth", "status", "--hostname", HOST], env.pluginRoot));
  return [
    {
      name: "gh",
      ...(auth.code === 0
        ? passed(`logged in to ${HOST}, ${by}`)
        : auth.code === 124
          ? failed(
              `installed, but did not answer within ${FETCH_LIMIT}`,
              `gh auth status --hostname ${HOST}`,
            )
          : failed(
              `installed, but not logged in to ${HOST} (${by})`,
              `gh auth login --hostname ${HOST}`,
            )),
    },
  ] satisfies Array<Check>;
});
