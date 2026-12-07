import { Clock, Effect, FileSystem, Layer } from "effect";
import type { Scope } from "effect";
import type { FetchLike } from "forges";
import { forgeHttpTest } from "../src/forge/http";
import type { ForgeHttp } from "../src/forge/http";
import type { PlatformServices } from "../src/platform";
import type { Records } from "../src/records";
import { buildBoard } from "../src/board";
import type { Runner } from "../src/mr";
import { readEnv } from "../src/env";
import { madeRun } from "./support/records";
import { runEffect } from "./support/effect";
import { fakeForge } from "./support/forge";
import type { FakeMr, ForgeModel } from "./support/forge";

export const GITLAB = "gitlab.cego.dk/mk/collie";

export const latest = new Map<
  "gitlab" | "github",
  { readonly run: Runner; readonly fetch: FetchLike }
>();

export function forge(
  name: "gitlab" | "github",
  over: Partial<ForgeModel>,
  log: Array<string> = [],
) {
  const fake = fakeForge(name, {
    installed: true,
    loggedIn: [name === "gitlab" ? "gitlab.cego.dk" : "github.com"],
    login: "mk",
    mrs: [],
    ...over,
  });
  const run: Runner = (cmd, args, cwd) =>
    Effect.tap(fake.run(cmd, args, cwd), () => Effect.sync(() => log.push(fake.calls.at(-1)!)));
  latest.set(name, {
    run,
    fetch: (input: string, init?: RequestInit) => {
      log.push(`${init?.method ?? "GET"} ${input}`);
      return fake.fetch(input, init);
    },
  });
  return run;
}

export const forgeHttp = forgeHttpTest(
  (cmd, args, cwd) => latest.get(cmd === "gh" ? "github" : "gitlab")!.run(cmd, args, cwd),
  (input, init) =>
    latest.get(new URL(input).host === "api.github.com" ? "github" : "gitlab")!.fetch(input, init),
);

export const runWithForge = <A, E>(
  effect: Effect.Effect<A, E, ForgeHttp | Scope.Scope | PlatformServices | Records>,
) =>
  runEffect(
    Clock.clockWith((real) =>
      effect.pipe(
        Effect.provide(Layer.fresh(forgeHttp)),
        Effect.provideService(Clock.Clock, {
          currentTimeMillisUnsafe: () => 0,
          currentTimeMillis: Effect.succeed(0),
          currentTimeNanosUnsafe: () => 0n,
          currentTimeNanos: Effect.succeed(0n),
          monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: real.monotonicTimeNanos,
          sleep: (duration) => real.sleep(duration),
        }),
      ),
    ),
  );

export const mr65: (over: Partial<FakeMr>) => FakeMr = (over) => ({
  project: GITLAB,
  iid: "65",
  state: "open",
  title: "Cards",
  ...over,
});

export const gitlab = (state: FakeMr["state"], log: Array<string> = []) =>
  forge("gitlab", { mrs: [mr65({ state })] }, log);

export const mrUrl = (iid: string) => `https://gitlab.cego.dk/mk/collie/-/merge_requests/${iid}`;
export const MR = mrUrl("65");

export const seeded = Effect.fn("merges.seeded")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-merges-" });
  const env = readEnv({ COLLIE_STATE_DIR: stateDir, COLLIE_CWD: "/project" });
  const run = yield* madeRun(stateDir, {
    state: "succeeded",
    mr: MR,
    created: "2026-09-17T09:00:00Z",
  });
  return {
    stateDir,
    run,
    board: (over: Omit<Parameters<typeof buildBoard>[0], "env" | "runs"> = {}) =>
      buildBoard({ env, runs: [run], ...over }),
  };
});
