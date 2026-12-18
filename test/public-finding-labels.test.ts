import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { Rig } from "./support/recorder";
import { runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { exec } from "./support/command";
import type { FakeMr, ForgeModel } from "./support/forge";
import { ROOT, until, watching } from "./support/watching";
import { Registry, runDir } from "../src/engine";
import { Host } from "../src/sdk";
import { stringifyJson } from "../src/json";
import { findingsIn } from "../src/output";
import { leaksIn } from "../src/public-text";
import { Store } from "../src/store";
import { repliesTo } from "../workflows/reassessment";

const REVIEW_ENTRY = `${ROOT}workflows/review.workflow.ts`;

let rig: Rig;
let host: ReturnType<typeof watching>;

beforeEach(() =>
  runLive(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      host = watching(rig);
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
      );
      yield* installFakeSkills(rig.root);
    }),
  ),
);

afterEach(() => runLive(rig.close()));

const git = (args: ReadonlyArray<string>, cwd = rig.projectDir) =>
  exec(["git", "-c", "user.name=ann", "-c", "user.email=ann@example.com", ...args], {
    cwd,
  }).pipe(
    Effect.filterOrElse(
      (ran) => ran.exitCode === 0,
      (ran) => Effect.die(new Error(`git ${Arr.join(args, " ")}: ${ran.stderr}`)),
    ),
  );

const setupRepo = (project: string) =>
  Effect.gen(function* () {
    yield* git(["init", "-q", "--bare", `${rig.root}/origin.git`], rig.root);
    yield* git(["init", "-q", "-b", "main"]);
    yield* git(["remote", "add", "origin", `${rig.root}/origin.git`]);
    yield* git(["remote", "add", "upstream", `https://${project}.git`]);
    yield* git(["commit", "-q", "--allow-empty", "-m", "start"]);
    yield* git(["push", "-q", "origin", "main"]);
  });

const pushRef = (what: string, ref: string) =>
  Effect.gen(function* () {
    yield* git(["commit", "-q", "--allow-empty", "-m", what]);
    yield* git(["push", "-q", "--force", "origin", `HEAD:${ref}`]);
    return Str.trim((yield* git(["rev-parse", "HEAD"])).stdout);
  });

const notesOf = <E>(forge: { readonly model: () => Effect.Effect<ForgeModel, E> }) =>
  Effect.map(forge.model(), (got) => Rec.values(got.notes ?? {}).flat()).pipe(Effect.orDie);

const asked = (runId: string) => Store.pipe(Effect.flatMap((store) => store.asked(runId)));

const startReview = (
  runId: string,
  input: Readonly<Record<string, string>>,
  options?: Readonly<Record<string, string>>,
) =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    const generation = yield* registry.load(REVIEW_ENTRY);
    return yield* registry.start({
      generation,
      runId,
      request: `req-${runId}`,
      project: rig.projectDir,
      input,
      options,
      text: {},
      task: null,
    });
  });

const waitForPostChoice = (runId: string) =>
  until(
    () => asked(runId),
    (all) => Arr.some(all, (one) => one.decision === "post-1"),
  );

const answerPost = (runId: string, value = "Post") =>
  Registry.pipe(
    Effect.flatMap((registry) =>
      registry.answer({
        runId,
        decision: "post-1",
        value,
        request: `ans-${runId}-post-1`,
      }),
    ),
  );

const waitComplete = (runId: string) =>
  until(
    () => host.status(runId),
    (view) =>
      view !== null && (view.status.status === "complete" || view.status.status === "failed"),
  );

test("reply reassessment matches a human reply citing the short public label F1 as well as the full internal id", () => {
  const finding = {
    id: "run-0036fe24-F1",
    status: "open" as const,
    severity: "major",
    file: "src/a.ts",
    title: "Guard null response",
    note: "<!-- collie:run-0036fe24 round 1 at deadbeef by mk -->",
  };
  const reply = (id: string, body: string) => ({
    id,
    thread: null,
    author: "ann",
    body,
    run: null,
    at: "2026-12-18T00:00:00Z",
  });
  const shortLabel = reply("r-short", "F1 is intentional because empty responses return 204.");
  const fullId = reply("r-full", "Regarding run-0036fe24-F1, we handle that upstream.");
  const differentNumber = reply("r-f10", "F10 is tracked separately.");
  const differentRun = reply("r-other-run", "See run-99999999-F1 instead.");

  const matched = repliesTo(
    finding,
    [shortLabel, fullId, differentNumber, differentRun],
    "run-0036fe24",
  );
  expect(Arr.map(matched, (one) => one.id)).toEqual(["r-short", "r-full"]);
});

test("a Review Run with authentic hex id run-0036fe24 posts Run-free F1/F2 initial and delta notes while keeping internal Run-scoped ids", () =>
  host.runEffect(
    Effect.gen(function* () {
      const project = "gitlab.cego.dk/spilnu/frontend/monorepo";
      const target = `mr:${project}!798`;
      const ref = "refs/merge-requests/798/head";
      yield* setupRepo(project);
      const firstHead = yield* pushRef("initial change", ref);
      const mr = (head: string) =>
        ({
          project,
          iid: "798",
          state: "open",
          head,
          author: "ann",
          sourceBranch: "feature",
          checks: [{ name: "test", state: "passed" }],
        }) satisfies FakeMr;
      const forge = yield* host.gitlab({
        installed: true,
        loggedIn: ["gitlab.cego.dk"],
        login: "mk",
        mrs: [mr(firstHead)],
      });
      const runId = "run-0036fe24";
      yield* rig.queueOutputs([
        {
          verdict: "findings",
          summary: "Two issues found.",
          public_summary: "Two issues found.",
          findings: [
            {
              severity: "major",
              file: "src/a.ts",
              line: 10,
              title: "Guard null response",
              detail: "Check for null before reading body.",
            },
            {
              severity: "minor",
              file: "src/b.ts",
              title: "Trim unused import",
            },
          ],
          dropped: [],
          fixed: [],
        },
        {
          verdict: "findings",
          summary: "F1 fixed, F2 still open, new F3.",
          public_summary: "One finding fixed, one remains open, and one new finding.",
          findings: [
            {
              id: `${runId}-F1`,
              status: "fixed",
              severity: "major",
              file: "src/a.ts",
              line: 10,
              title: "Guard null response",
              detail: "Check for null before reading body.",
              reason: "Now guarded on 204.",
            },
            {
              id: `${runId}-F2`,
              status: "open",
              severity: "minor",
              file: "src/b.ts",
              title: "Trim unused import",
            },
            {
              severity: "major",
              file: "src/c.ts",
              title: "Close the stream",
              detail: "Release the file descriptor in finally.",
            },
          ],
          dropped: [],
          fixed: [],
        },
      ]);

      yield* host.session(
        forge,
        Effect.gen(function* () {
          yield* startReview(runId, { target });
          yield* waitForPostChoice(runId);
          yield* answerPost(runId, "Post");
          const round1 = yield* waitComplete(runId);
          expect(round1?.status.status).toBe("complete");

          const notesAfterRound1 = yield* notesOf(forge);
          expect(notesAfterRound1).toHaveLength(1);
          const firstNote = notesAfterRound1[0]!;
          const firstBodyWithoutMarker = Str.replace(/\n\n<!-- collie:[^>]+ -->$/, "")(firstNote);
          expect(firstBodyWithoutMarker).toContain("F1: open —");
          expect(firstBodyWithoutMarker).toContain("F2: open —");
          expect(firstBodyWithoutMarker).not.toContain(runId);
          expect(leaksIn(firstNote)).toEqual([]);

          const fs = yield* FileSystem.FileSystem;
          const round1Ledger = yield* findingsIn(runDir(host.dir(), runId));
          expect(Arr.map(round1Ledger, (one) => one.id)).toEqual([`${runId}-F1`, `${runId}-F2`]);
          const round1Md = yield* fs.readFileString(`${runDir(host.dir(), runId)}/review.md`);
          expect(round1Md).toContain(`${runId}-F1`);
          expect(round1Md).toContain(`${runId}-F2`);

          const secondHead = yield* pushRef("fix first finding", ref);
          const current = yield* forge.model();
          yield* forge.set({ ...current, mrs: [mr(secondHead)] });

          const followUpId = "run-0036fe25";
          yield* startReview(followUpId, { target }, { previous: runId });
          yield* waitForPostChoice(followUpId);
          yield* answerPost(followUpId, "Post");
          const round2 = yield* waitComplete(followUpId);
          expect(round2?.status.status).toBe("complete");

          const notesAfterRound2 = yield* notesOf(forge);
          expect(notesAfterRound2).toHaveLength(2);
          const deltaNote = notesAfterRound2[1]!;
          const deltaBodyWithoutMarker = Str.replace(/\n\n<!-- collie:[^>]+ -->$/, "")(deltaNote);
          expect(deltaBodyWithoutMarker).toContain("F1: fixed — Now guarded on 204.");
          expect(deltaBodyWithoutMarker).toContain("F2: still open");
          expect(deltaBodyWithoutMarker).toContain("F3: open —");
          expect(deltaBodyWithoutMarker).not.toContain(runId);
          expect(deltaBodyWithoutMarker).not.toContain(followUpId);
          expect(leaksIn(deltaNote)).toEqual([]);

          const round2Ledger = yield* findingsIn(runDir(host.dir(), followUpId));
          expect(Arr.map(round2Ledger, (one) => one.id)).toEqual([
            `${runId}-F1`,
            `${runId}-F2`,
            `${followUpId}-F3`,
          ]);
        }),
      );
    }),
  ));

test("a second Review Run run-bbbbbbbb on a ledger holding run-aaaaaaaa-F1 mints run-bbbbbbbb-F2 and renders F2 publicly", () =>
  host.runEffect(
    Effect.gen(function* () {
      const project = "gitlab.cego.dk/spilnu/frontend/monorepo";
      const target = `mr:${project}!801`;
      const ref = "refs/merge-requests/801/head";
      yield* setupRepo(project);
      const firstHead = yield* pushRef("first commit", ref);
      const mr = (head: string) =>
        ({
          project,
          iid: "801",
          state: "open",
          head,
          author: "ann",
          sourceBranch: "feature",
          checks: [{ name: "test", state: "passed" }],
        }) satisfies FakeMr;
      const forge = yield* host.gitlab({
        installed: true,
        loggedIn: ["gitlab.cego.dk"],
        login: "mk",
        mrs: [mr(firstHead)],
      });
      yield* rig.queueOutputs([
        {
          verdict: "findings",
          summary: "One finding.",
          public_summary: "One finding.",
          findings: [
            {
              severity: "major",
              file: "src/a.ts",
              title: "First issue",
              detail: "Missing guard.",
            },
          ],
          dropped: [],
          fixed: [],
        },
        {
          verdict: "findings",
          summary: "Second issue added.",
          public_summary: "Second issue added.",
          findings: [
            {
              id: "run-aaaaaaaa-F1",
              status: "open",
              severity: "major",
              file: "src/a.ts",
              title: "First issue",
              detail: "Missing guard.",
            },
            {
              severity: "major",
              file: "src/b.ts",
              title: "Second issue",
              detail: "Leaks socket.",
            },
          ],
          dropped: [],
          fixed: [],
        },
      ]);

      yield* host.session(
        forge,
        Effect.gen(function* () {
          yield* startReview("run-aaaaaaaa", { target });
          yield* waitForPostChoice("run-aaaaaaaa");
          yield* answerPost("run-aaaaaaaa", "Post");
          expect((yield* waitComplete("run-aaaaaaaa"))?.status.status).toBe("complete");

          const secondHead = yield* pushRef("second commit", ref);
          const current = yield* forge.model();
          yield* forge.set({ ...current, mrs: [mr(secondHead)] });

          yield* startReview("run-bbbbbbbb", { target }, { previous: "run-aaaaaaaa" });
          yield* waitForPostChoice("run-bbbbbbbb");
          yield* answerPost("run-bbbbbbbb", "Post");
          expect((yield* waitComplete("run-bbbbbbbb"))?.status.status).toBe("complete");

          const ledger = yield* findingsIn(runDir(host.dir(), "run-bbbbbbbb"));
          expect(Arr.map(ledger, (one) => one.id)).toEqual(["run-aaaaaaaa-F1", "run-bbbbbbbb-F2"]);
          const notes = yield* notesOf(forge);
          expect(notes).toHaveLength(2);
          const deltaBody = Str.replace(/\n\n<!-- collie:[^>]+ -->$/, "")(notes[1]!);
          expect(deltaBody).toContain("F2: open — [major] Second issue");
          expect(deltaBody).toContain("F1: still open");
          expect(deltaBody).not.toContain("run-aaaaaaaa");
          expect(deltaBody).not.toContain("run-bbbbbbbb");
        }),
      );
    }),
  ));

test.each([
  {
    label: "canonical Collie target",
    project: "github.com/cego/collie",
    forgeKind: "github" as const,
    target: "mr:github.com/cego/collie#42",
    iid: "42",
    ref: "refs/pull/42/head",
    releases: undefined,
  },
  {
    label: "bare mr:<iid> target resolved from workspace Forge",
    project: "gitlab.example.com/team/collie",
    forgeKind: "gitlab" as const,
    target: "mr:42",
    iid: "42",
    ref: "refs/merge-requests/42/head",
    releases: "https://gitlab.example.com/team/collie/releases",
  },
  {
    label: "configured release repository override",
    project: "gitlab.example.com/team/collie",
    forgeKind: "gitlab" as const,
    target: "mr:gitlab.example.com/team/collie!7",
    iid: "7",
    ref: "refs/merge-requests/7/head",
    releases: "https://gitlab.example.com/team/collie/releases",
  },
])(
  "own-repository exemption behaves identically across schema submission and host posting for $label",
  ({ project, forgeKind, target, iid, ref, releases }) =>
    host.runEffect(
      Effect.gen(function* () {
        if (releases !== undefined) {
          const basePluginEnv = rig.pluginEnv.bind(rig);
          rig.pluginEnv = (overrides) => basePluginEnv({ COLLIE_RELEASES: releases, ...overrides });
        }

        const forgeHost = Str.split(project, "/")[0];
        if (forgeKind === "gitlab") {
          yield* FileSystem.FileSystem.pipe(
            Effect.flatMap((fs) =>
              fs.writeFileString(
                `${rig.userDir}/config.json`,
                stringifyJson({ gitlab_host: forgeHost }),
              ),
            ),
            Effect.orDie,
          );
        }

        yield* setupRepo(project);
        const head = yield* pushRef("own repo change", ref);
        const forge = yield* host.gitlab(
          {
            installed: true,
            loggedIn: [forgeHost],
            login: "mk",
            mrs: [
              {
                project,
                iid,
                state: "open",
                head,
                author: "ann",
                sourceBranch: "feature",
                checks: [{ name: "test", state: "passed" }],
              },
            ],
          },
          forgeKind,
        );
        const runId = "run-0036fe99";
        yield* rig.queueOutputs([
          {
            verdict: "findings",
            summary: "Collie run-0036fe99 checked collie verify output.",
            public_summary: "Collie run-0036fe99 checked collie verify output.",
            findings: [
              {
                severity: "minor",
                file: "src/public-text.ts",
                title: "Keep Collie marker rule strict",
                detail: "Run collie verify before merging.",
              },
            ],
            dropped: [],
            fixed: [],
          },
        ]);

        yield* host.session(
          forge,
          Effect.gen(function* () {
            yield* startReview(runId, { target });
            yield* waitForPostChoice(runId);
            yield* answerPost(runId, "Post");
            expect((yield* waitComplete(runId))?.status.status).toBe("complete");

            const notes = yield* notesOf(forge);
            expect(notes).toHaveLength(1);
            expect(notes[0]).toContain("Collie run-0036fe99 checked collie verify output.");
          }),
        );
      }),
    ),
);

test("host.isOwnRepository resolves bare mr:<iid> from the workspace Forge for canonical Collie and non-Collie repos", () =>
  host.runEffect(
    Effect.gen(function* () {
      yield* setupRepo("github.com/cego/collie");
      const head = yield* pushRef("canonical bare target", "refs/pull/42/head");
      const forge = yield* host.github({
        installed: true,
        loggedIn: ["github.com"],
        login: "mk",
        mrs: [
          {
            project: "github.com/cego/collie",
            iid: "42",
            state: "open",
            head,
            author: "ann",
            sourceBranch: "feature",
            checks: [{ name: "test", state: "passed" }],
          },
        ],
      });
      yield* host.session(
        forge,
        Effect.gen(function* () {
          const api = yield* Host;
          expect(yield* api.isOwnRepository({ target: "mr:42", cwd: rig.projectDir })).toBe(true);
          expect(
            yield* api.isOwnRepository({
              target: "mr:gitlab.cego.dk/spilnu/frontend/monorepo!798",
              cwd: rig.projectDir,
            }),
          ).toBe(false);
        }),
      );
    }),
  ));
