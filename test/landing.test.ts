import { Herdr } from "../src/herdr";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { ConfigProvider, DateTime, Effect, Fiber, FileSystem, Result, Schema } from "effect";
import { foundationLayer, Registry, registryLayer } from "../src/engine";
import { agentsLayer } from "../src/agents";
import { land, readLanding, takeOver, writeLanding } from "../src/landing";
import { retarget } from "../src/releasing";
import type { Landing } from "../src/landing";
import { forgeHttpTest } from "../src/forge/http";
import { WorkflowError } from "../src/sdk";
import { isString } from "../src/schema";
import { RunRecords } from "../src/run-records";
import { FakeBin } from "./support/bin";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import { FORGE_HOST, PROJECT, fakeForge, forgeOnPath, serveForges } from "./support/forge";
import type { FakeMr, ForgeModel } from "./support/forge";
import { Rig } from "./support/recorder";
import * as Layer from "effect/Layer";
import { stringifyJson } from "../src/json";

const HEAD = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";
const MERGED = "35ae2cea5e5848602729dbc0e8a87ed0d9049c46";
const URL_OF = {
  gitlab: `https://${PROJECT.gitlab}/-/merge_requests/30`,
  github: `https://${PROJECT.github}/pull/30`,
} as const;

const model: (
  forge: "gitlab" | "github",
  over?: Partial<FakeMr>,
  world?: Partial<ForgeModel>,
) => ForgeModel = (forge, over = {}, world = {}) => ({
  installed: true,
  loggedIn: [FORGE_HOST[forge]],
  login: "me",
  now: "2026-10-20T12:00:00Z",
  mrs: [
    {
      project: PROJECT[forge],
      iid: "30",
      state: "open",
      head: HEAD,
      targetBranch: "main",
      mergedSha: MERGED,
      ...over,
    },
  ],
  ...world,
});

const landing = Effect.fn("landing.landing")(function* (
  forge: "gitlab" | "github",
  over: Partial<FakeMr> = {},
  world: Partial<ForgeModel> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const runDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-landing-" });
  const fake = fakeForge(forge, model(forge, over, world));
  const seen: Array<Landing | null> = [];
  const services = yield* Effect.context<FileSystem.FileSystem | RunRecords>();
  const http = forgeHttpTest(fake.run, (input, init = {}) =>
    Effect.runPromiseWith(services)(
      Effect.gen(function* () {
        if (init.method === "PUT" && pipe_(input, Str.endsWith("/merge"))) {
          seen.push(yield* readLanding(runDir));
        }
        return yield* Effect.promise(() => fake.fetch(input, init));
      }),
    ),
  );
  const merge = (head = HEAD, mr: string | null = URL_OF[forge]) =>
    land({ runDir, mr, head, cwd: "/w", run: fake.run }).pipe(Effect.provide(http));
  return { runDir, fake, seen, merge };
});

const attempt: (forge: "gitlab" | "github", over?: Partial<Landing>) => Landing = (
  forge,
  over = {},
) => ({
  state: "attempt",
  mr: URL_OF[forge],
  head: HEAD,
  target: "main",
  at: "2026-10-20T11:00:00Z",
  ...over,
});

for (const forge of ["gitlab", "github"] as const) {
  test(`${forge}: the attempt is written before the forge is asked, and landed on its merge`, () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { runDir, seen, merge } = yield* landing(forge);
        expect(yield* merge()).toEqual({ _tag: "Merged", sha: MERGED });
        expect(seen).toEqual([attempt(forge, { at: expect.any(String) })]);
        expect(yield* readLanding(runDir)).toEqual({ ...seen[0]!, state: "landed", sha: MERGED });
        expect(Str.split(yield* fs.readFileString(`${runDir}/log.txt`), "\n")).toEqual([
          `landing: attempting to merge ${URL_OF[forge]} at ${HEAD}`,
          `landing: merged ${URL_OF[forge]} at ${HEAD} as ${MERGED}`,
          "",
        ]);
      }),
    ));

  test(`${forge}: a refusal and a moved head withdraw the attempt`, () =>
    runEffect(
      Effect.gen(function* () {
        const refused = yield* landing(forge, { mergeable: "conflict" });
        const answer = yield* refused.merge();
        expect(answer._tag).toBe("Refused");
        expect(yield* readLanding(refused.runDir)).toMatchObject({
          state: "withdrawn",
          why: answer._tag === "Refused" ? answer.reason : "",
        });

        const moved = yield* landing(forge);
        expect(yield* moved.merge("0ld")).toEqual({ _tag: "HeadMoved", head: HEAD });
        expect(yield* readLanding(moved.runDir)).toMatchObject({
          state: "withdrawn",
          head: "0ld",
          why: `the head moved to ${HEAD}`,
        });
      }),
    ));

  test(`${forge}: a merge request someone else merged first answers merged outside this Run`, () =>
    runEffect(
      Effect.gen(function* () {
        const { runDir, merge } = yield* landing(forge, {
          state: "merged",
          mergedBy: "alice",
          mergedAt: "2026-10-20T11:30:00Z",
        });
        expect(yield* merge()).toEqual({
          _tag: "MergedOutside",
          sha: MERGED,
          by: "alice",
          at: "2026-10-20T11:30:00Z",
        });
        expect(yield* readLanding(runDir)).toMatchObject({
          state: "withdrawn",
          why: "merged outside this Run by alice",
        });
      }),
    ));

  test(`${forge}: a replay of a landed merge answers its recorded merge, and asks the forge nothing`, () =>
    runEffect(
      Effect.gen(function* () {
        const { runDir, seen, merge } = yield* landing(forge);
        yield* merge();
        const landed = yield* readLanding(runDir);
        expect(yield* merge()).toEqual({ _tag: "Merged", sha: MERGED });
        expect(seen).toHaveLength(1);
        expect(yield* readLanding(runDir)).toEqual(landed);
      }),
    ));

  test(`${forge}: a replay cannot spend a landing for another target even at the same head`, () =>
    runEffect(
      Effect.gen(function* () {
        const { runDir, fake } = yield* landing(forge, {
          state: "merged",
          mergedBy: "me",
          mergedAt: "2026-10-20T11:01:00Z",
        });
        for (const saved of [attempt(forge), attempt(forge, { state: "landed", sha: MERGED })]) {
          yield* writeLanding(runDir, saved);
          const result = yield* land({
            runDir,
            mr: URL_OF[forge],
            head: HEAD,
            target: "other",
            cwd: "/w",
            run: fake.run,
          }).pipe(Effect.provide(fake.layer));
          expect(result._tag).toBe("MergedOutside");
          expect(fake.model().merges ?? []).toEqual([]);
        }
      }),
    ));

  test(`${forge}: a replay after a restart settles the attempt it left by the rule, merging only an open one`, () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const mine = yield* landing(forge, {
          state: "merged",
          mergedBy: "me",
          mergedAt: "2026-10-20T11:01:00Z",
        });
        yield* writeLanding(mine.runDir, attempt(forge));
        expect(yield* mine.merge()).toEqual({ _tag: "Merged", sha: MERGED });
        expect(yield* readLanding(mine.runDir)).toEqual(
          attempt(forge, { state: "landed", sha: MERGED }),
        );
        expect(mine.seen).toEqual([]);

        const theirs = yield* landing(forge, {
          state: "merged",
          mergedBy: "alice",
          mergedAt: "2026-10-20T11:01:00Z",
        });
        yield* writeLanding(theirs.runDir, attempt(forge));
        expect((yield* theirs.merge())._tag).toBe("MergedOutside");
        expect((yield* readLanding(theirs.runDir))?.state).toBe("withdrawn");
        expect(theirs.seen).toEqual([]);

        const open = yield* landing(forge);
        yield* writeLanding(open.runDir, attempt(forge));
        expect(yield* open.merge()).toEqual({ _tag: "Merged", sha: MERGED });
        expect(open.seen).toEqual([attempt(forge, { at: expect.any(String) })]);
        expect((yield* readLanding(open.runDir))?.state).toBe("landed");
        expect(
          Str.split(yield* fs.readFileString(`${open.runDir}/log.txt`), "\n").slice(1, 3),
        ).toEqual([
          `landing: withdrew the merge of ${URL_OF[forge]} at ${HEAD}: left unanswered by an earlier host`,
          `landing: attempting to merge ${URL_OF[forge]} at ${HEAD}`,
        ]);
      }),
    ));
}

const FAILURES = {
  github: {
    transient: [
      { status: 502, message: "Bad Gateway" },
      { status: 405, message: "Base branch was modified. Review and try the merge again." },
    ],
    refused: { status: 405, message: "Pull Request is not mergeable" },
  },
  gitlab: {
    transient: [
      { status: 502, message: "Bad Gateway" },
      { status: 422, message: "Branch cannot be merged" },
    ],
    refused: { status: 405, message: "Method Not Allowed" },
  },
} as const;

for (const forge of ["gitlab", "github"] as const) {
  test(`${forge}: a merge failure a retry can clear withdraws the attempt as transient, and any other is refused`, () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const failure of FAILURES[forge].transient) {
          const { runDir, merge } = yield* landing(forge, {}, { mergeFailures: [failure] });
          const answer = yield* merge();
          expect(answer._tag).toBe("Transient");
          const reason = answer._tag === "Transient" ? answer.reason : "";
          expect(reason).toContain(
            `answered ${failure.status}: ${failure.status} ${failure.message}`,
          );
          expect(Str.split(yield* fs.readFileString(`${runDir}/log.txt`), "\n").at(-2)).toBe(
            `landing: withdrew the merge of ${URL_OF[forge]} at ${HEAD}: ${reason}`,
          );
          expect(yield* merge()).toEqual({ _tag: "Merged", sha: MERGED });
        }
        const refused = yield* landing(forge, {}, { mergeFailures: [FAILURES[forge].refused] });
        expect((yield* refused.merge())._tag).toBe("Refused");
      }),
    ));

  test(`${forge}: a failed merge the forge applied anyway settles by who merged it`, () =>
    runEffect(
      Effect.gen(function* () {
        const failed = { status: 502, message: "Bad Gateway" };
        const now = DateTime.formatIso(yield* DateTime.now);
        const mine = yield* landing(
          forge,
          {},
          { now, mergeFailures: [{ ...failed, applied: true }] },
        );
        expect(yield* mine.merge()).toEqual({ _tag: "Merged", sha: MERGED });
        expect(yield* readLanding(mine.runDir)).toMatchObject({ state: "landed", sha: MERGED });

        const theirs = yield* landing(
          forge,
          { state: "merged", mergedBy: "alice", mergedAt: "2026-10-20T11:30:00Z" },
          { mergeFailures: [failed] },
        );
        expect(yield* theirs.merge()).toEqual({
          _tag: "MergedOutside",
          sha: MERGED,
          by: "alice",
          at: "2026-10-20T11:30:00Z",
        });
        expect(yield* readLanding(theirs.runDir)).toMatchObject({
          state: "withdrawn",
          why: "merged outside this Run by alice",
        });
      }),
    ));
}

test("github: a merge whose every call answers 502 is transient, from how the repository merges on", () =>
  runEffect(
    Effect.gen(function* () {
      const { merge } = yield* landing("github", {}, { httpFault: { status: 502 } });
      expect((yield* merge())._tag).toBe("Transient");
    }),
  ));

for (const [when, after, queued] of [
  ["the landing check", "statusCheckRollup", false],
  ["the landing check", "statusCheckRollup", true],
  ["queue lookup", "mergeQueue(", false],
  ["queue lookup", "mergeQueue(", true],
] as const) {
  test(`github: a retarget after ${when} prevents ${queued ? "enqueue" : "direct merge"}`, () =>
    runEffect(
      Effect.gen(function* () {
        const queues = { mergeQueues: queued ? ["main", "other"] : [] };
        const { runDir, fake } = yield* landing("github", {}, queues);
        const http = forgeHttpTest(fake.run, (input, init) =>
          fake.fetch(input, init).then((response) => {
            if (isString(init?.body) && pipe_(init.body, Str.includes(after))) {
              fake.set(model("github", { targetBranch: "other" }, queues));
            }
            return response;
          }),
        );
        const merging = yield* Effect.forkScoped(
          land({
            runDir,
            mr: URL_OF.github,
            head: HEAD,
            target: "main",
            cwd: "/w",
            run: fake.run,
          }).pipe(Effect.provide(http)),
        );
        yield* Effect.yieldNow.pipe(
          Effect.repeat({
            until: () => merging.pollUnsafe() !== undefined || !!fake.model().enqueued,
          }),
        );
        expect(fake.model().enqueued ?? []).toEqual([]);
        expect(fake.model().merges ?? []).toEqual([]);
        expect(yield* Fiber.join(merging)).toEqual({ _tag: "TargetMoved", target: "other" });
        expect((yield* readLanding(runDir))?.state).toBe("withdrawn");
      }),
    ));
}

test("the watcher cannot move a request while its proved head is in the merge queue", () =>
  runEffect(
    Effect.gen(function* () {
      const { runDir, fake } = yield* landing("github", {}, { mergeQueues: ["main"] });
      yield* Effect.forkScoped(
        land({
          runDir,
          mr: URL_OF.github,
          head: HEAD,
          target: "main",
          cwd: "/w",
          run: fake.run,
        }).pipe(Effect.provide(fake.layer)),
      );
      yield* Effect.yieldNow.pipe(
        Effect.repeat({ until: () => fake.model().mrs[0]?.queued === HEAD }),
      );
      const moved = yield* retarget({
        ref: { project: PROJECT.github, iid: "30" },
        from: "main",
        onto: "other",
        projects: [],
        cwd: "/w",
        run: fake.run,
      }).pipe(Effect.provide(fake.layer));
      expect(moved.ok).toBe(false);
      expect(fake.model().retargets ?? []).toEqual([]);
    }),
  ));

test("github: an attempt left while queued settles as landed once the queue merges it at its head", () =>
  runEffect(
    Effect.gen(function* () {
      const queued = yield* landing("github", {
        state: "merged",
        mergedBy: "github-merge-queue",
        mergedAt: "2026-10-20T11:40:00Z",
      });
      yield* writeLanding(queued.runDir, attempt("github"));
      expect(yield* queued.merge()).toEqual({ _tag: "Merged", sha: MERGED });
      expect(yield* readLanding(queued.runDir)).toEqual(
        attempt("github", { state: "landed", sha: MERGED }),
      );
      expect(queued.seen).toEqual([]);
    }),
  ));

test("gitlab: an attempt left settles as merged outside the Run when a user named as GitHub's queue merged it", () =>
  runEffect(
    Effect.gen(function* () {
      const named = yield* landing("gitlab", {
        state: "merged",
        mergedBy: "github-merge-queue",
        mergedAt: "2026-10-20T11:40:00Z",
      });
      yield* writeLanding(named.runDir, attempt("gitlab"));
      expect((yield* named.merge())._tag).toBe("MergedOutside");
      expect(yield* readLanding(named.runDir)).toMatchObject({
        state: "withdrawn",
        why: "merged outside this Run by github-merge-queue",
      });
    }),
  ));

test("a landing an older build kept is read from its Run's records", () =>
  runEffect(
    Effect.gen(function* () {
      const { target: _, ...kept } = attempt("gitlab", { state: "landed", sha: MERGED });
      yield* RunRecords.use((records) =>
        records.put("r-kept", "landing.json", stringifyJson(kept)),
      );
      expect(yield* readLanding("/state/runs/r-kept")).toEqual(kept);
    }),
  ));

test("a Run that recorded no merge request is refused, and the forge is not asked", () =>
  runEffect(
    Effect.gen(function* () {
      const { runDir, fake, merge } = yield* landing("github");
      const answer = yield* merge(HEAD, null).pipe(Effect.result);
      expect(Result.isFailure(answer)).toBe(true);
      if (Result.isFailure(answer)) {
        expect(Schema.is(WorkflowError)(answer.failure)).toBe(true);
        expect(answer.failure.reason).toBe("this Run has recorded no merge request to merge");
      }
      expect(fake.calls).toEqual([]);
      expect(yield* readLanding(runDir)).toBeNull();
    }),
  ));

const lander = (
  forge: "gitlab" | "github",
  runId: string,
  ended: { readonly succeeded: boolean; readonly failure: string } | null,
  over: Partial<Landing> = {},
) => ({
  runId,
  landing: attempt(forge, { state: "landed", sha: MERGED, ...over }),
  ended,
});

for (const forge of ["gitlab", "github"] as const) {
  test(`${forge}: a release that failed after its merge is taken over by the Run recovering it`, () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { runDir, fake } = yield* landing(forge, {
          state: "merged",
          mergedBy: "me",
          mergedAt: "2026-10-20T11:01:00Z",
        });
        const failed = { succeeded: false, failure: "v1.2.0 is not on origin" };
        const runs = [
          lander(
            forge,
            "r-old",
            { succeeded: false, failure: "older" },
            { at: "2026-10-19T00:00:00Z" },
          ),
          lander(forge, "r-failed", failed),
          lander(forge, "r-other", null, { mr: `${URL_OF[forge]}0` }),
        ];
        const took = yield* takeOver({
          runDir,
          mr: URL_OF[forge],
          runs,
          cwd: "/w",
          run: fake.run,
        }).pipe(Effect.provide(fake.layer));
        expect(took).toEqual({
          _tag: "TakenOver",
          from: "r-failed",
          sha: MERGED,
          head: HEAD,
          failure: failed.failure,
        });
        expect(yield* readLanding(runDir)).toMatchObject({
          state: "landed",
          mr: URL_OF[forge],
          head: HEAD,
          target: "main",
          sha: MERGED,
          from: "r-failed",
        });
        expect(yield* fs.readFileString(`${runDir}/log.txt`)).toBe(
          `landing: took over the merge of ${URL_OF[forge]} at ${HEAD} as ${MERGED} from r-failed\n`,
        );
        expect(
          yield* takeOver({ runDir, mr: URL_OF[forge], runs, cwd: "/w", run: fake.run }).pipe(
            Effect.provide(fake.layer),
          ),
        ).toEqual(took);
      }),
    ));

  test(`${forge}: nothing is taken over from a Run that succeeded, still runs, or merged another commit or target`, () =>
    runEffect(
      Effect.gen(function* () {
        const why = (runs: ReadonlyArray<ReturnType<typeof lander>>, sha = MERGED) =>
          Effect.gen(function* () {
            const { runDir, fake } = yield* landing(forge, { state: "merged", mergedSha: sha });
            const took = yield* takeOver({
              runDir,
              mr: URL_OF[forge],
              runs,
              cwd: "/w",
              run: fake.run,
            }).pipe(Effect.provide(fake.layer));
            expect(yield* readLanding(runDir)).toBeNull();
            return took._tag === "Refused" ? took.why : took._tag;
          });
        expect(yield* why([])).toBe(
          `${URL_OF[forge]} was merged outside a Release Run: no Run on this host landed it`,
        );
        expect(yield* why([lander(forge, "r-done", { succeeded: true, failure: "" })])).toBe(
          `${URL_OF[forge]} was already released by r-done`,
        );
        expect(yield* why([lander(forge, "r-busy", null)])).toBe(
          `${URL_OF[forge]} is still being released by r-busy`,
        );
        expect(
          yield* why([lander(forge, "r-failed", { succeeded: false, failure: "x" })], "c0ffee"),
        ).toBe(`${URL_OF[forge]} was merged at c0ffee, not at the ${MERGED} r-failed landed`);
        expect(
          yield* why([
            lander(forge, "r-failed", { succeeded: false, failure: "x" }, { target: "other" }),
          ]),
        ).toContain("other");
      }),
    ));
}

let rig: Rig;
beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
    }),
  ),
);
afterEach(() => runEffect(rig.close()));

const withMachine = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provide(
      registryLayer(rig.stateDir, {
        userDir: rig.userDir,
      }).pipe(
        Layer.provideMerge(
          agentsLayer({
            dir: rig.stateDir,
            env: rig.pluginEnv(),
            herdr: new Herdr(rig.pluginEnv()),
            harness: "claude",
            model: "opus",
            permissions: "auto",
            compactAtTokens: 0,
            help: () => Effect.succeed("--autocompact"),
          }),
        ),
        Layer.provideMerge(
          foundationLayer({
            dir: rig.stateDir,
            userDir: rig.userDir,
          }),
        ),
      ),
    ),
    Effect.scoped,
  );

test("the host merges the merge request a Run recorded, and its landing is a fact of the Run", () =>
  runEffect(
    Effect.gen(function* () {
      expect((yield* exec(["git", "init", "--quiet", rig.projectDir])).exitCode).toBe(0);
      const bin = yield* FakeBin.make(`${rig.root}/bin`);
      try {
        const fake = yield* forgeOnPath(bin, "github", model("github"));
        const forgeApi = yield* serveForges(fake);
        yield* Effect.gen(function* () {
          const registry = yield* Registry;
          const generation = yield* registry.load(
            new URL("./fixtures/workflows/merges.workflow.ts", import.meta.url).pathname,
          );
          const landed = yield* registry.start({
            generation,
            request: "lands",
            project: rig.projectDir,
            input: { mr: URL_OF.github, head: HEAD },
            handsOver: true,
          });
          expect(yield* registry.result(landed.runId)).toEqual({ _tag: "Merged", sha: MERGED });
          expect((yield* registry.view(landed.runId))?.landing).toMatchObject({
            state: "landed",
            mr: URL_OF.github,
            head: HEAD,
            sha: MERGED,
          });

          const none = yield* registry.start({
            generation,
            request: "none",
            project: rig.projectDir,
            input: { mr: "", head: HEAD },
            handsOver: true,
          });
          const refused = yield* registry.result(none.runId).pipe(Effect.result);
          expect(Result.isFailure(refused)).toBe(true);
          if (Result.isFailure(refused)) {
            expect(refused.failure.reason).toContain("no merge request");
          }
          expect((yield* registry.view(none.runId))?.landing).toBeNull();
        }).pipe(
          withMachine,
          Effect.provide(
            ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ COLLIE_FORGE_API: forgeApi })),
          ),
        );
        expect((yield* fake.model()).merges).toHaveLength(1);
      } finally {
        yield* bin.restore();
      }
    }),
  ));

test("gitlab: an in-flight locked merge keeps landing.json as attempt and settles without re-merging", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const runDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-landing-locked-" });
      const now = DateTime.formatIso(yield* DateTime.now);
      const fake = fakeForge("gitlab", model("gitlab", {}, { now }));
      let phase: "locked" | "merged" = "locked";
      let mergePuts = 0;
      const services = yield* Effect.context<never>();
      const http = forgeHttpTest(fake.run, (input, init = {}) =>
        Effect.runPromiseWith(services)(
          Effect.gen(function* () {
            if (init.method === "PUT" && pipe_(input, Str.endsWith("/merge"))) {
              mergePuts++;
              return new Response(
                stringifyJson({
                  iid: 30,
                  state: "locked",
                  sha: HEAD,
                  target_branch: "main",
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            const res = yield* Effect.promise(() => fake.fetch(input, init));
            if (phase === "locked" && pipe_(input, Str.includes("/merge_requests/30"))) {
              const text = yield* Effect.promise(() => res.text());
              return new Response(
                pipe_(text, Str.replaceAll('"state":"opened"', '"state":"locked"')),
                {
                  status: res.status,
                  headers: res.headers,
                },
              );
            }
            if (
              phase === "merged" &&
              pipe_(input, Str.endsWith("/merge_requests/30")) &&
              (init.method ?? "GET") === "GET"
            ) {
              return new Response(
                stringifyJson({
                  iid: 30,
                  state: "merged",
                  sha: HEAD,
                  target_branch: "main",
                  merge_commit_sha: MERGED,
                  merge_user: { username: "me" },
                  merged_at: now,
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return res;
          }),
        ),
      );
      const call = () =>
        land({ runDir, mr: URL_OF.gitlab, head: HEAD, cwd: "/w", run: fake.run }).pipe(
          Effect.provide(http),
        );

      const first = yield* call();
      expect(first._tag).toBe("Transient");
      if (first._tag === "Transient") {
        expect(first.inFlight).toBe(true);
      }
      const saved = yield* readLanding(runDir);
      expect(saved?.state).toBe("attempt");
      expect(mergePuts).toBe(1);

      const second = yield* call();
      expect(second._tag).toBe("Transient");
      if (second._tag === "Transient") {
        expect(second.inFlight).toBe(true);
      }
      expect(yield* readLanding(runDir)).toEqual(saved);
      expect(mergePuts).toBe(1);

      phase = "merged";
      expect(yield* call()).toEqual({ _tag: "Merged", sha: MERGED });
      expect((yield* readLanding(runDir))?.state).toBe("landed");
      expect(mergePuts).toBe(1);
    }),
  ));
