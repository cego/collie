import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect } from "bun:test";
import { shardedTest } from "./support/sharded";
import { Deferred, Effect, Exit, Fiber, FileSystem, Result, Schema } from "effect";
import type { Path } from "effect";
import { TestClock } from "effect/testing";
import { Rig } from "./support/recorder";
import { runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { exec } from "./support/command";
import { serveForges } from "./support/forge";
import type { FakeMr, ForgeModel } from "./support/forge";
import { fixtures } from "./support/host";
import { ROOT, until, watching } from "./support/watching";
import { HOLD, Registry, STOP, runDir } from "../src/engine";
import { Host } from "../src/sdk";
import { Store } from "../src/store";
import { HostRefused, sectionOf } from "../src/board-model";
import { readMetrics } from "../src/metrics";
import { append as appendNews, newsPath, read as readNews } from "../src/news";
import { answerIntake } from "../src/review-requests";
import type { IntakeAnswer } from "../src/review-requests";
import { machineHerd } from "../src/steering";
import { fakeSlack, signedInToSlack } from "./support/slack";
import { slackApi } from "../src/slack";
import { findingsIn } from "../src/output";
import { writeTask } from "../src/task";
import { registerAgent, scopeFor } from "../src/registry";
import { isJsonObject, isString } from "../src/schema";
import { stringifyJson } from "../src/json";
import { readWatchJournal } from "../src/watch-journal";
import { readDispositions, recordDisposition } from "../src/disposition";
import type { WatchEvent } from "../src/watch-journal";

export const SHARES = 4;

export const register = (share: number) => {
  const test = shardedTest(share, SHARES);

  const PROJECT = "gitlab.cego.dk/mk/collie";
  const TARGET = `https://${PROJECT}/-/merge_requests/7`;
  const KEY = `${PROJECT}!7`;
  const MR_REF = "refs/merge-requests/7/head";

  let rig: Rig;
  let host: ReturnType<typeof watching>;
  let slack: ReturnType<typeof fakeSlack>;

  beforeEach(() =>
    runLive(
      Effect.gen(function* () {
        rig = yield* Rig.make();
        slack = fakeSlack();
        host = watching(rig, (token) => slackApi(token, slack.client));
        yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
        );
        yield* installFakeSkills(rig.root);
      }),
    ),
  );

  afterEach(() => runLive(rig.close()));

  const mr: (head: string, over?: Partial<FakeMr>) => FakeMr = (head, over = {}) => ({
    project: PROJECT,
    iid: "7",
    state: "open",
    head,
    author: "ann",
    sourceBranch: "feature",
    checks: [{ name: "test", state: "passed" }],
    ...over,
  });

  const model = (head: string, over: Partial<ForgeModel> = {}) => ({
    installed: true,
    loggedIn: ["gitlab.cego.dk"],
    login: "mk",
    mrs: [mr(head)],
    ...over,
  });

  const git = (args: ReadonlyArray<string>, cwd = rig.projectDir) =>
    exec(["git", "-c", "user.name=ann", "-c", "user.email=ann@example.com", ...args], {
      cwd,
    }).pipe(
      Effect.filterOrElse(
        (ran) => ran.exitCode === 0,
        (ran) => Effect.die(new Error(`git ${Arr.join(args, " ")}: ${ran.stderr}`)),
      ),
    );

  const repository = Effect.gen(function* () {
    yield* git(["init", "-q", "--bare", `${rig.root}/origin.git`], rig.root);
    yield* git(["init", "-q", "-b", "main"]);
    yield* git(["remote", "add", "origin", `${rig.root}/origin.git`]);
    yield* git(["config", `url.${rig.root}/origin.git.insteadOf`, `https://${PROJECT}.git`]);
    yield* git(["commit", "-q", "--allow-empty", "-m", "start"]);
    yield* git(["push", "-q", "origin", "main"]);
  });

  const pushed = (what: string, ref = MR_REF) =>
    Effect.gen(function* () {
      yield* git(["commit", "-q", "--allow-empty", "-m", what]);
      yield* git(["push", "-q", "--force", "origin", `HEAD:${ref}`]);
      return Str.trim((yield* git(["rev-parse", "HEAD"])).stdout);
    });

  const entryOf = (id: string) =>
    Effect.gen(function* () {
      if (id === "review") {
        return `${ROOT}workflows/review.workflow.ts`;
      }
      const fs = yield* FileSystem.FileSystem;
      const entry = `${rig.userDir}/workflows/${id}.workflow.ts`;
      yield* fs.makeDirectory(`${rig.userDir}/workflows`, { recursive: true });
      yield* fs.writeFileString(
        entry,
        Arr.join(
          [
            `import shipped from "${ROOT}workflows/review.workflow.ts";`,
            `import { defineWorkflow } from "collie";`,
            `export default defineWorkflow({ ...shipped, id: "${id}", title: "${id}" });`,
            "",
          ],
          "\n",
        ),
      );
      return entry;
    }).pipe(Effect.orDie);

  const F1 = {
    id: "F1",
    severity: "major",
    file: "src/a.ts",
    title: "guard the input",
  };
  const F2 = {
    id: "F2",
    severity: "major",
    file: "src/b.ts",
    title: "close the handle",
  };
  const review = (findings: ReadonlyArray<Schema.Json>) => ({
    verdict: findings.length === 0 ? "clean" : "findings",
    summary: "It guards the input.",
    findings,
    dropped: [],
    fixed: [],
  });

  const notesOf = <E>(forge: { readonly model: () => Effect.Effect<ForgeModel, E> }) =>
    Effect.map(forge.model(), (got) => Rec.values(got.notes ?? {}).flat()).pipe(Effect.orDie);

  const asked = (runId: string) => Store.pipe(Effect.flatMap((store) => store.asked(runId)));

  const watchMarks = (journal: ReadonlyArray<WatchEvent>) =>
    Arr.flatMap(journal, (event) =>
      event._tag === "started" || event._tag === "completed"
        ? [Arr.join([event._tag, event.name], " ")]
        : [],
    );

  const configured = (on: boolean) =>
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) =>
        fs.writeFileString(
          `${rig.userDir}/config.json`,
          stringifyJson({
            review: { follow_through: on },
            projects: { root: rig.root },
            gitlab_host: "gitlab.cego.dk",
          }),
        ),
      ),
      Effect.orDie,
    );

  const loaded = Effect.gen(function* () {
    const entry = yield* entryOf("review");
    return yield* Registry.pipe(Effect.flatMap((registry) => registry.load(entry)));
  }).pipe(Effect.orDie);

  const runsHere = Registry.pipe(Effect.flatMap((registry) => registry.views(null)));

  const listings = (forge: { readonly requests: () => ReadonlyArray<{ readonly url: string }> }) =>
    Arr.filter(forge.requests(), (one) => Str.includes("reviewer_username=mk")(one.url));

  const requesting = (head: string) =>
    model(head, {
      mrs: [
        mr(head, { reviewers: ["mk"], title: "Guard the input" }),
        mr(head, { iid: "8", author: "mk", reviewers: ["mk"] }),
      ],
    });

  test("a GitLab review request starts one Follow-through, never for the login's own, and a round lists once", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        const forge = yield* host.gitlab(requesting(head));
        yield* configured(true);
        yield* rig.queueOutputs([review([F1])]);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            yield* loaded;
            yield* host.mergeWatched;
            const [started] = yield* until(
              () => runsHere,
              (views) => views.length > 0,
            );
            const runId = started!.runId;
            yield* until(
              () => host.watchOf(runId, TARGET),
              (row) => row?.name === "follow-1",
            );
            const listed = listings(forge).length;
            yield* until(
              () => Effect.sync(() => listings(forge).length),
              (count) => count === listed + 1,
            );
            const from = forge.requests().length;
            yield* until(
              () => Effect.sync(() => listings(forge).length),
              (count) => count === listed + 2,
            );
            const round = Arr.filter(
              forge.requests().slice(from),
              (one) => !/\/merge_requests\/7(?:[/?]|$)/.test(decodeURIComponent(one.url)),
            );
            expect(Arr.map(round, (one) => one.url)).toEqual([
              expect.stringContaining(
                "/merge_requests?scope=all&state=opened&reviewer_username=mk",
              ),
            ]);
            const views = yield* runsHere;
            expect(Arr.map(views, (view) => view.runId)).toEqual([runId]);
            expect(views[0]?.input).toMatchObject({ target: `mr:${KEY}` });
            const byHand = yield* host.started(yield* entryOf("review"), "by-hand", {
              target: TARGET,
            });
            expect(byHand.runId).toBe(runId);
          }),
        );
      }),
    ));

  const otherMachine = Effect.gen(function* () {
    const other = yield* Rig.scoped();
    yield* git(["clone", "-q", `${rig.root}/origin.git`, other.projectDir], rig.root);
    yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`], other.projectDir);
    yield* git(
      ["config", `url.${rig.root}/origin.git.insteadOf`, `https://${PROJECT}.git`],
      other.projectDir,
    );
    yield* FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) =>
        fs.writeFileString(
          `${other.userDir}/config.json`,
          stringifyJson({
            review: { follow_through: true, intake_machine: "vm-mk" },
            projects: { root: other.root },
            gitlab_host: "gitlab.cego.dk",
          }),
        ),
      ),
      Effect.orDie,
    );
    return watching(other);
  });

  const intakeOn = (setting: string) =>
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) =>
        fs.writeFileString(
          `${rig.userDir}/config.json`,
          stringifyJson({
            review: { follow_through: true, intake_machine: setting },
            projects: { root: rig.root },
            gitlab_host: "gitlab.cego.dk",
          }),
        ),
      ),
      Effect.orDie,
    );

  const vm = { installation: "b", host: "vm-mk.cegohost.dk" };
  const laptop = { installation: "a", host: "mk-laptop" };
  const peer = (installation: string, name: string, state: "live" | "away" = "live") => ({
    installation,
    name,
    state,
    since: state === "away" ? `2026-12-01T10:0${name.length}:00.000Z` : null,
  });
  const answering = (answer: () => Effect.Effect<IntakeAnswer, HostRefused>) => () => answer();
  const notices = Effect.gen(function* () {
    const news = yield* newsPath(host.dir(), yield* machineHerd(host.env()));
    return Arr.filterMap(yield* readNews(news), (line) =>
      line.kind === "item" && line.text !== "filler" ? Result.succeed(line.text) : Result.failVoid,
    );
  });

  test("two paired Machines given one review request start one review, on the intake Machine", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        yield* intakeOn("vm-mk");
        const other = yield* otherMachine;
        yield* rig.queueOutputs([review([F1])]);
        const laptopForge = yield* other.gitlab(requesting(head));
        yield* other.session(
          laptopForge,
          Effect.gen(function* () {
            yield* loaded;
            const round = other.reviewRound({
              me: laptop,
              peers: Effect.succeed([peer("b", "vm")]),
              ask: answering(() =>
                Effect.succeed({ claimed: false, named: "vm-mk", host: vm.host }),
              ),
            });
            yield* round;
            yield* round;
            expect(yield* runsHere).toEqual([]);
          }),
        );
        expect(listings(laptopForge)).toEqual([]);
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            const round = host.reviewRound({
              me: vm,
              peers: Effect.succeed([peer("a", "laptop")]),
              ask: answering(() =>
                Effect.succeed({ claimed: false, named: "vm-mk", host: laptop.host }),
              ),
            });
            yield* round;
            yield* round;
            const views = yield* runsHere;
            expect(Arr.map(views, (view) => view.input)).toEqual([{ target: `mr:${KEY}` }]);
          }),
        );
      }),
    ));

  test("the intake Machine starts nothing a live peer has claimed, sees another setting for, or cannot answer for", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        yield* intakeOn("vm-mk");
        yield* rig.queueOutputs([review([F1])]);
        let answer: Effect.Effect<IntakeAnswer, HostRefused> = Effect.fail(
          new HostRefused({ reason: "unreachable" }),
        );
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            const round = host.reviewRound({
              me: vm,
              peers: Effect.succeed([peer("a", "laptop")]),
              ask: answering(() => answer),
            });
            yield* round;
            answer = Effect.succeed({ claimed: false, named: "", host: laptop.host });
            yield* round;
            expect(yield* runsHere).toEqual([]);
            answer = Effect.succeed({ claimed: false, named: "vm-mk", host: laptop.host });
            yield* round;
            const views = yield* runsHere;
            expect(Arr.map(views, (view) => view.input)).toEqual([{ target: `mr:${KEY}` }]);
          }),
        );
      }),
    ));

  test("while the intake Machine is away another names each waiting request once, however often the link drops", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        yield* intakeOn("vm-mk");
        const forge = yield* host.gitlab(requesting(head));
        yield* host.session(
          forge,
          Effect.gen(function* () {
            yield* loaded;
            const away = (name: string) =>
              host.reviewRound({
                me: laptop,
                peers: Effect.succeed([peer("b", name, "away")]),
                ask: answering(() => Effect.fail(new HostRefused({ reason: "away" }))),
              });
            yield* host.reviewRound({
              me: laptop,
              peers: Effect.succeed([peer("b", "vm")]),
              ask: answering(() =>
                Effect.succeed({ claimed: false, named: "vm-mk", host: vm.host }),
              ),
            });
            expect(listings(forge)).toEqual([]);
            yield* away("vm");
            yield* away("vm-mk");
            const said = yield* notices;
            expect(said).toHaveLength(1);
            expect(said[0]).toContain("merge_requests/7");
            expect(said[0]).toContain("takes your GitLab review requests and is away");
            const news = yield* newsPath(host.dir(), yield* machineHerd(host.env()));
            for (const n of Arr.range(1, 201)) {
              yield* appendNews(news, { key: `filler:${n}`, run: "", text: "filler" });
            }
            yield* away("vm");
            expect(yield* notices).toEqual([]);
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));

  test("a Machine named the intake Machine while the last one is away waits for it, then starts only what it did not", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        yield* intakeOn("vm-mk");
        yield* rig.queueOutputs([review([F1])]);
        let answer: Effect.Effect<IntakeAnswer, HostRefused> = Effect.succeed({
          claimed: false,
          named: "vm-mk",
          host: vm.host,
        });
        let state: "live" | "away" = "live";
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            const round = host.reviewRound({
              me: laptop,
              peers: Effect.sync(() => [peer("b", "vm", state)]),
              ask: answering(() => answer),
            });
            yield* round;
            state = "away";
            answer = Effect.fail(new HostRefused({ reason: "away" }));
            yield* intakeOn("mk-laptop");
            yield* round;
            expect(yield* runsHere).toEqual([]);
            const said = yield* notices;
            expect(said).toHaveLength(1);
            expect(said[0]).toContain("merge_requests/7");
            state = "live";
            answer = Effect.succeed({ claimed: false, named: "mk-laptop", host: vm.host });
            yield* round;
            const views = yield* runsHere;
            expect(Arr.map(views, (view) => view.input)).toEqual([{ target: `mr:${KEY}` }]);
          }),
        );
      }),
    ));

  test("a Machine handed the intake back while the last intake Machine is away waits for it", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        const head = yield* pushed("review this");
        yield* intakeOn("vm-mk");
        yield* rig.queueOutputs([review([F1])]);
        let state: "live" | "away" = "live";
        let answer: Effect.Effect<IntakeAnswer, HostRefused> = Effect.succeed({
          claimed: false,
          named: "vm-mk",
          host: laptop.host,
        });
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            const round = host.reviewRound({
              me: vm,
              peers: Effect.sync(() => [peer("a", "laptop", state)]),
              ask: answering(() => answer),
            });
            yield* round;
            yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
            yield* intakeOn("mk-laptop");
            yield* host.reviewAnswer("");
            yield* intakeOn("vm-mk");
            state = "away";
            answer = Effect.fail(new HostRefused({ reason: "away" }));
            yield* round;
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));

  test("the intake Machine starts nothing a peer said it started, once that peer is away or forgotten", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        yield* intakeOn("vm-mk");
        yield* rig.queueOutputs([review([F1])]);
        let peers = [peer("a", "laptop")];
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            const round = host.reviewRound({
              me: vm,
              peers: Effect.sync(() => peers),
              ask: (_, claim) =>
                Effect.succeed({ claimed: claim !== "", named: "vm-mk", host: laptop.host }),
            });
            yield* round;
            peers = [peer("a", "laptop", "away")];
            yield* round;
            peers = [];
            yield* round;
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));

  test("a peer that said it started a request holds it back though it later says it did not", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        yield* intakeOn("vm-mk");
        yield* rig.queueOutputs([review([F1])]);
        let claimed = true;
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            const round = host.reviewRound({
              me: vm,
              peers: Effect.succeed([peer("a", "laptop")]),
              ask: (_, claim) =>
                Effect.succeed({
                  claimed: claim !== "" && claimed,
                  named: "vm-mk",
                  host: laptop.host,
                }),
            });
            yield* round;
            claimed = false;
            yield* round;
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));

  test("a peer's started answer is kept though the poll that heard it is cut short before the next peer answers", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        yield* intakeOn("vm-mk");
        yield* rig.queueOutputs([review([F1])]);
        let peers = [peer("a", "laptop"), peer("c", "other")];
        const cut = yield* Deferred.make<void>();
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            const round = host.reviewRound({
              me: vm,
              peers: Effect.sync(() => peers),
              ask: (name, claim) =>
                name === "other" && claim !== ""
                  ? Effect.andThen(Deferred.succeed(cut, undefined), Effect.never)
                  : Effect.succeed({
                      claimed: claim !== "",
                      named: "vm-mk",
                      host: name === "other" ? "other" : laptop.host,
                    }),
            });
            yield* Effect.raceFirst(round, Deferred.await(cut));
            peers = [];
            yield* round;
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));

  test("an intake Machine paired with an earlier-named Machine during its last claim check starts nothing", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        yield* intakeOn("");
        yield* rig.queueOutputs([review([F1])]);
        let peers: ReadonlyArray<ReturnType<typeof peer>> = [];
        let checks = 0;
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            yield* host.reviewRound(
              {
                me: vm,
                peers: Effect.sync(() => peers),
                ask: () => Effect.succeed({ claimed: false, named: "", host: laptop.host }),
              },
              Effect.sync(() => {
                if (++checks === 2) {
                  peers = [peer("a", "laptop")];
                }
              }),
            );
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));

  test("a peer's claim on a request not yet placed still holds it back once that peer is forgotten", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        const head = yield* pushed("review this");
        yield* intakeOn("vm-mk");
        yield* rig.queueOutputs([review([F1])]);
        let peers = [peer("a", "laptop")];
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            const round = host.reviewRound({
              me: vm,
              peers: Effect.sync(() => peers),
              ask: (_, claim) =>
                Effect.succeed({ claimed: claim !== "", named: "vm-mk", host: laptop.host }),
            });
            yield* round;
            peers = [];
            yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
            yield* round;
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));

  test("an intake Machine paired with an earlier-named Machine while it polls starts nothing", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        yield* intakeOn("");
        yield* rig.queueOutputs([review([F1])]);
        let rosters = 0;
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            yield* host.reviewRound({
              me: vm,
              peers: Effect.sync(() => (rosters++ === 0 ? [] : [peer("a", "laptop")])),
              ask: () => Effect.succeed({ claimed: false, named: "", host: laptop.host }),
            });
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));

  test("an intake Machine whose setting moves while it asks its peers starts nothing", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        yield* intakeOn("mk-laptop");
        yield* rig.queueOutputs([review([F1])]);
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | Store>();
            yield* host.reviewRound({
              me: laptop,
              peers: Effect.succeed([peer("b", "vm")]),
              ask: (_, claim) =>
                claim === ""
                  ? Effect.succeed({ claimed: false, named: "mk-laptop", host: vm.host })
                  : Effect.gen(function* () {
                      yield* intakeOn("vm-mk");
                      yield* host.reviewAnswer("");
                      return { claimed: false, named: "mk-laptop", host: vm.host };
                    }).pipe(Effect.provideContext(services)),
            });
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));

  test("a peer's started answer is kept though the poll is stopped while it waits to record it", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        yield* intakeOn("vm-mk");
        yield* rig.queueOutputs([review([F1])]);
        let peers = [peer("a", "laptop")];
        const locked = yield* Deferred.make<void>();
        const hold = yield* Deferred.make<boolean>();
        const asked = yield* Deferred.make<void>();
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | Store>();
            const round = host.reviewRound({
              me: vm,
              peers: Effect.sync(() => peers),
              ask: (_, claim) =>
                claim === ""
                  ? Effect.succeed({ claimed: false, named: "vm-mk", host: laptop.host })
                  : Effect.gen(function* () {
                      yield* Effect.forkDetach(
                        answerIntake(
                          host.env(),
                          () =>
                            Effect.andThen(
                              Deferred.succeed(locked, undefined),
                              Deferred.await(hold),
                            ),
                          "",
                          "here",
                        ).pipe(Effect.provideContext(services)),
                      );
                      yield* Deferred.await(locked);
                      yield* Deferred.succeed(asked, undefined);
                      return { claimed: true, named: "vm-mk", host: laptop.host };
                    }),
            });
            const first = yield* Effect.forkChild(round);
            yield* Deferred.await(asked);
            for (const _ of Arr.range(1, 10)) {
              yield* Effect.yieldNow;
            }
            const stopping = yield* Effect.forkChild(Fiber.interrupt(first));
            yield* Effect.yieldNow;
            yield* Deferred.succeed(hold, false);
            yield* Fiber.join(stopping);
            peers = [];
            yield* round;
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));

  test("an intake Machine whose setting moves while it prepares a start starts nothing", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        yield* intakeOn("vm-mk");
        yield* rig.queueOutputs([review([F1])]);
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | Store>();
            yield* host.reviewRound(
              {
                me: vm,
                peers: Effect.succeed([peer("a", "laptop")]),
                ask: () => Effect.succeed({ claimed: false, named: "vm-mk", host: laptop.host }),
              },
              Effect.void,
              intakeOn("mk-laptop").pipe(Effect.provideContext(services)),
            );
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));

  test("an intake Machine whose roster changes while it prepares a start starts it on the next round", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        yield* intakeOn("vm-mk");
        yield* rig.queueOutputs([review([F1])]);
        let peers = [peer("a", "laptop")];
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            const round = host.reviewRound(
              {
                me: vm,
                peers: Effect.sync(() => peers),
                ask: () => Effect.succeed({ claimed: false, named: "vm-mk", host: laptop.host }),
              },
              Effect.void,
              Effect.sync(() => {
                peers = [];
              }),
            );
            yield* round;
            expect(yield* runsHere).toEqual([]);
            yield* round;
            const views = yield* runsHere;
            expect(Arr.map(views, (view) => view.input)).toEqual([{ target: `mr:${KEY}` }]);
          }),
        );
      }),
    ));

  test("an unplaced or ambiguous review request says why once and starts after it is resolved", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        const head = yield* pushed("review this");
        const forge = yield* host.gitlab(requesting(head));
        yield* configured(true);
        yield* rig.queueOutputs([review([F1])]);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const news = yield* newsPath(host.dir(), yield* machineHerd(host.env()));
            const notices = () =>
              Effect.map(readNews(news), (lines) =>
                Arr.filter(lines, (line) => line.kind === "item"),
              );
            yield* loaded;
            yield* host.mergeWatched;
            yield* until(notices, (lines) => lines.length > 0);
            yield* until(
              () => Effect.sync(() => listings(forge).length),
              (count) => count >= 2,
            );
            expect(yield* runsHere).toEqual([]);
            const unplaced = yield* notices();
            expect(unplaced).toHaveLength(1);
            expect(unplaced[0]?.text).toContain("clone it there");

            const fork = yield* entryOf("second-look");
            yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
            const ambiguous = yield* until(notices, (lines) => lines.length === 2);
            expect(ambiguous[1]?.text).toContain("review, second-look");
            expect(yield* runsHere).toEqual([]);
            yield* Effect.sleep("30 seconds");
            expect(yield* notices()).toHaveLength(2);

            const fs = yield* FileSystem.FileSystem;
            yield* fs.remove(fork);
            const [started] = yield* until(
              () => runsHere,
              (views) => views.length > 0,
            );
            yield* until(
              () => host.watchOf(started!.runId, TARGET),
              (row) => row !== null,
            );
            expect(yield* runsHere).toHaveLength(1);
            expect(yield* host.agentStarts).toHaveLength(1);
          }),
        );
      }),
    ));

  test("idle review-request rounds list for the account glab switched to", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* configured(true);
        const head = yield* pushed("review this");
        const forge = yield* host.gitlab(model(head));
        yield* host.session(
          forge,
          Effect.gen(function* () {
            yield* host.mergeWatched;
            yield* until(
              () => Effect.sync(() => listings(forge).length),
              (count) => count >= 1,
            );
            // WARNING: The old token is refused and ForgeHttp retries with the new one, so no round sees a 401.
            yield* forge.set({ ...(yield* forge.model()), token: "ann-token", login: "ann" });
            yield* until(
              () =>
                Effect.sync(() =>
                  Arr.filter(forge.requests(), (one) =>
                    Str.includes("reviewer_username=ann")(one.url),
                  ),
                ),
              (listed) => listed.length > 0,
            );
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));

  test("with following off, no review request is listed and nothing starts", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`]);
        const head = yield* pushed("review this");
        const forge = yield* host.gitlab(requesting(head));
        yield* configured(false);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            yield* loaded;
            yield* host.mergeWatched;
            yield* Effect.sleep("1 minute");
            expect(listings(forge)).toEqual([]);
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));

  test("!482: a signed fixed claim without a push reassesses only its finding", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        const head = yield* pushed("review this");
        const forge = yield* host.gitlab(model(head));
        yield* host.settingOn(true);
        yield* rig.queueOutputs([
          review([F1, F2]),
          { findings: [{ id: "F1", status: "open", reason: "The guard is still missing." }] },
        ]);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const { runId } = yield* host.started(yield* entryOf("review"), "reply-482", {
              target: TARGET,
            });
            yield* host.mergeWatched;
            yield* until(
              () => host.watchOf(runId, TARGET),
              (row) => row !== null,
            );
            const now = yield* forge.model();
            yield* forge.set({
              ...now,
              mrs: [
                mr(head, {
                  comments: [
                    {
                      id: 482,
                      author: "ann",
                      at: "2026-11-11T10:00:00Z",
                      body: `F1: Fixed in \`${head}\`.\n\nPosted by Collie's Run run-author on vm-author.`,
                    },
                  ],
                }),
              ],
            });
            yield* TestClock.adjust("6 minutes");
            const reassessed = yield* until(
              () => host.watchOf(runId, TARGET),
              (row) => row?.name === "follow-2",
            ).pipe(Effect.timeoutOption("3 minutes"));
            expect(Option.isSome(reassessed)).toBe(true);
            const fs = yield* FileSystem.FileSystem;
            const files = yield* fs.readDirectory(`${host.dir()}/agents/${runId}`);
            const prompts = yield* Effect.forEach(
              Arr.filter(files, (file) => Str.endsWith(".prompt.md")(file)),
              (file) => fs.readFileString(`${host.dir()}/agents/${runId}/${file}`),
            );
            const prompt = Arr.findFirst(prompts, Str.includes("Reassess these findings")).pipe(
              Option.getOrElse(() => ""),
            );
            expect(prompt).toContain("Collie-signed by run-author · @ann · 482");
            expect(prompt).toContain("- F1: open");
            expect(prompt).not.toContain("- F2: ");
            expect(yield* host.agentStarts).toHaveLength(2);
            expect(
              Arr.filter(forge.requests(), (one) => Str.endsWith("/approve")(one.url)),
            ).toHaveLength(0);
            expect(yield* notesOf(forge)).toHaveLength(1);
          }),
        );
      }),
    ));

  for (const id of ["review", "second-look"]) {
    for (const choice of ["Keep", "Drop"]) {
      test(`${id}: a maintained dispute gets one rebuttal and ${choice} is the human's decision`, () =>
        host.runEffect(
          Effect.gen(function* () {
            const { first, forge, entry } = yield* begun(id, [
              review([F1]),
              {
                findings: [
                  {
                    id: "F1",
                    status: "disputed",
                    reason: "An empty input still reaches the handler.",
                  },
                ],
              },
              review([{ ...F1, status: "fixed" }]),
            ]);
            yield* host.session(
              forge,
              Effect.gen(function* () {
                const { runId } = yield* host.started(entry, "dispute", { target: TARGET });
                yield* host.mergeWatched;
                yield* until(
                  () => host.watchOf(runId, TARGET),
                  (row) => row !== null,
                );
                const dispute = {
                  id: 482,
                  author: "ann",
                  at: "2026-11-11T10:00:00Z",
                  body: "F1: I dispute this; the caller validates it.",
                };
                let now = yield* forge.model();
                yield* forge.set({ ...now, mrs: [mr(first, { comments: [dispute] })] });
                yield* TestClock.adjust("6 minutes");
                yield* until(
                  () => host.watchOf(runId, TARGET),
                  (row) => row?.name === "follow-2",
                );
                const notes = yield* notesOf(forge);
                expect(notes).toHaveLength(2);
                expect(notes[1]).toContain("An empty input still reaches the handler.");
                now = yield* forge.model();
                yield* forge.set({
                  ...now,
                  mrs: [
                    mr(first, {
                      comments: [
                        dispute,
                        {
                          ...dispute,
                          id: 483,
                          body: "F1: I still dispute it.\n\nPosted by Collie's Run run-author on vm-author.",
                        },
                      ],
                    }),
                  ],
                });
                yield* TestClock.adjust("6 minutes");
                const pending = yield* until(
                  () => asked(runId),
                  (rows) => Arr.some(rows, (one) => Str.startsWith("dispute-")(one.decision)),
                ).pipe(Effect.timeoutOption("6 minutes"));
                expect(Option.isSome(pending)).toBe(true);
                const decision = Arr.findFirst(Option.getOrThrow(pending), (one) =>
                  Str.startsWith("dispute-")(one.decision),
                ).pipe(Option.getOrThrow);
                expect(decision.prompt).toContain(`approve ${first}`);
                expect(yield* host.agentStarts).toHaveLength(2);
                expect(yield* notesOf(forge)).toHaveLength(2);
                const registry = yield* Registry;
                yield* registry.answer({
                  runId,
                  decision: decision.decision,
                  value: choice === "Drop" ? `Drop it (approve ${first})` : "Keep F1 (no approval)",
                  request: "settle-dispute",
                });
                yield* until(
                  () => host.watchOf(runId, TARGET),
                  (row) => row?.name === "follow-3",
                );
                const approvals = Arr.filter(forge.requests(), (one) =>
                  Str.endsWith("/approve")(one.url),
                );
                expect(approvals).toHaveLength(choice === "Drop" ? 1 : 0);
                if (choice === "Drop") {
                  expect(approvals[0]?.body).toEqual({ sha: first });
                  const fs = yield* FileSystem.FileSystem;
                  const recorded = yield* fs.readFileString(
                    `${host.dir()}/runs/${runId}/findings.json`,
                  );
                  expect(recorded).toContain("Dropped by the human");
                } else {
                  now = yield* forge.model();
                  yield* forge.set({
                    ...now,
                    mrs: [
                      mr(first, {
                        comments: [{ ...dispute, id: 484, body: "F1: please reconsider again" }],
                      }),
                    ],
                  });
                  yield* Effect.sleep("6 minutes");
                  expect(yield* host.agentStarts).toHaveLength(2);
                  const next = yield* pushedOn(forge, first);
                  yield* until(
                    () => host.watchOf(runId, TARGET),
                    (row) => row?.observed?.head === next,
                  );
                  yield* TestClock.adjust("6 minutes");
                  yield* until(
                    () => asked(runId),
                    (rows) =>
                      Arr.some(rows, (one) => one.prompt === `Approve mk/collie!7 at ${next}?`),
                  );
                  expect(yield* host.agentStarts).toHaveLength(3);
                }
              }),
            );
          }),
        ));
    }
  }

  for (const id of ["review", "second-look"]) {
    test(`${id}: a reply arriving with a new head runs one full round with both reply labels`, () =>
      host.runEffect(
        Effect.gen(function* () {
          const { first, forge, entry } = yield* begun(id, [review([F1, F2]), review([F1, F2])]);
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const { runId } = yield* host.started(entry, "reply-and-head", { target: TARGET });
              yield* host.mergeWatched;
              yield* until(
                () => host.watchOf(runId, TARGET),
                (row) => row !== null,
              );
              const next = yield* pushed("and another change");
              const now = yield* forge.model();
              yield* forge.set({
                ...now,
                ancestry: { [next]: [first] },
                mrs: [
                  mr(next, {
                    comments: [
                      {
                        id: 482,
                        author: "ann",
                        at: "2026-11-11T10:00:00Z",
                        body: `F1: Fixed in \`${next}\`.\n\nPosted by Collie's Run run-author on vm-author.`,
                      },
                      {
                        id: 483,
                        author: "ann",
                        at: "2026-11-11T10:01:00Z",
                        body: "F2: I checked the handle manually.",
                      },
                    ],
                  }),
                ],
              });
              yield* until(
                () => host.watchOf(runId, TARGET),
                (row) => row?.observed?.head === next,
              );
              yield* TestClock.adjust("6 minutes");
              yield* until(
                () => host.watchOf(runId, TARGET),
                (row) => row?.name === "follow-2",
              );
              expect(yield* host.agentStarts).toHaveLength(2);
              const fs = yield* FileSystem.FileSystem;
              const files = yield* fs.readDirectory(`${host.dir()}/agents/${runId}`);
              const file = Arr.findFirst(
                files,
                (name) => Str.startsWith("review-2-")(name) && Str.endsWith(".prompt.md")(name),
              ).pipe(Option.getOrThrow);
              const prompt = yield* fs.readFileString(`${host.dir()}/agents/${runId}/${file}`);
              expect(prompt).toContain("Collie-signed by run-author · @ann · 482");
              expect(prompt).toContain("human-typed · @ann · 483");
              expect(prompt).toContain("I checked the handle manually.");
              expect(prompt).toContain(next);
              expect(
                Arr.filter(
                  files,
                  (name) => Str.startsWith("reassess-")(name) && Str.endsWith(".prompt.md")(name),
                ),
              ).toHaveLength(0);
              expect(
                Arr.filter(forge.requests(), (one) => Str.endsWith("/approve")(one.url)),
              ).toHaveLength(0);
            }),
          );
        }),
      ));
  }

  test("a wake carrying only a comment no finding answers starts no round", () =>
    host.runEffect(
      Effect.gen(function* () {
        const { first, forge, entry } = yield* begun("review", [review([F1])]);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const runId = yield* startedWaiting(entry);
            const now = yield* forge.model();
            yield* forge.set({
              ...now,
              mrs: [
                mr(first, {
                  comments: [
                    { id: 900, author: "ann", at: "2026-11-11T10:00:00Z", body: "Nice work." },
                  ],
                }),
              ],
            });
            yield* until(
              () => host.watchOf(runId, TARGET),
              (row) => row?.name === "follow-2",
            );
            expect(yield* host.agentStarts).toHaveLength(1);
            expect(yield* notesOf(forge)).toHaveLength(1);
            expect(watchMarks(yield* readWatchJournal(host.dir()))).toEqual([
              "started follow-1",
              "completed follow-1",
            ]);
          }),
        );
      }),
    ));

  for (const id of ["review", "second-look"]) {
    test(`${id}: !481 with Slack — one signed note, one round on the new head, and approval the only answer`, () =>
      host.runEffect(
        Effect.gen(function* () {
          yield* repository;
          const first = yield* pushed("fix the input");
          const forge = yield* host.gitlab(model(first));
          yield* host.settingOn(true);
          yield* signedInToSlack(host.env(), "U456");
          slack.messages([{ channel: "C456", ts: "1794474000.000001", text: TARGET }]);
          yield* rig.queueOutputs([
            review([F1, F2]),
            review([
              { ...F1, status: "fixed" },
              { ...F2, status: "fixed" },
            ]),
          ]);
          const entry = yield* entryOf(id);
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const { runId } = yield* host.started(entry, "cli-1", {
                target: TARGET,
              });
              const { board } = yield* host.mergeWatched;
              yield* until(
                () => host.watchOf(runId, TARGET),
                (row) => row !== null,
              );
              const posted = yield* notesOf(forge);
              expect(posted).toHaveLength(1);
              expect(Str.split(posted[0]!, "\n").at(-1)).toBe(
                `<!-- collie:${runId} round 1 at ${first} by mk -->`,
              );
              expect(Arr.map(yield* asked(runId), (row) => row.decision)).toEqual([]);
              expect(yield* host.agentStarts).toHaveLength(1);

              const second = yield* pushed("close the handle");
              yield* forge.set(
                model(second, {
                  ancestry: { [second]: [first] },
                  notes: (yield* forge.model()).notes,
                }),
              );
              const pending = yield* until(
                () => asked(runId),
                (rows) => Arr.some(rows, (row) => row.decision === "approve-2"),
              );
              expect(
                Option.getOrThrow(Arr.findFirst(pending, (row) => row.decision === "approve-2"))
                  .prompt,
              ).toBe(`Approve mk/collie!7 at ${second}?`);
              const notes = yield* notesOf(forge);
              expect(notes).toHaveLength(2);
              expect(notes[1]).toContain(`all findings fixed at \`${second}\``);
              expect(Str.split(notes[1]!, "\n").at(-1)).toBe(
                `<!-- collie:${runId} round 2 at ${second} by mk -->`,
              );
              expect(yield* host.agentStarts).toHaveLength(2);
              const { views } = yield* board;
              const card = Option.getOrThrow(
                Arr.findFirst(views, (view) => Arr.some(view.runs, (one) => one === runId)),
              );
              expect(sectionOf(card)).toBe("needs-you");

              const registry = yield* Registry;
              yield* registry.answer({
                runId,
                decision: "approve-2",
                value: "Approve",
                request: "answer-1",
              });
              yield* until(
                () => forge.model(),
                (got) => (got.approved ?? []).includes(KEY),
              );
              const approvals = Arr.filter(forge.requests(), (one) =>
                Str.endsWith("/merge_requests/7/approve")(one.url),
              );
              expect(approvals).toHaveLength(1);
              expect(approvals[0]?.body).toEqual({ sha: second });
              yield* until(
                () => Effect.sync(() => slack.reactions()),
                (reactions) => reactions.includes("white_check_mark"),
              );
              expect(slack.reactions()).toEqual(["eyes", "memo", "white_check_mark"]);
              expect(
                Arr.filter(slack.calls, (call) => call.method === "reactions.add"),
              ).toHaveLength(3);

              yield* forge.set(
                model(second, {
                  approved: [KEY],
                  notes: (yield* forge.model()).notes,
                  mrs: [mr(second, { state: "merged", mergedSha: second })],
                }),
              );
              const done = yield* until(
                () => host.status(runId),
                (view) => view?.status.status === "complete",
              );
              expect(done?.status.status === "complete" && done.status.value).toBe(
                "mk/collie!7 was merged",
              );
              expect(yield* notesOf(forge)).toHaveLength(2);
              expect(
                Arr.map(
                  Arr.filter(yield* asked(runId), (row) => row.answer !== null),
                  (row) => [row.decision, row.answer],
                ),
              ).toEqual([["approve-2", "Approve"]]);
              expect(yield* host.agentStarts).toHaveLength(2);
            }),
          );
        }),
      ));
  }

  const follows = `${fixtures}/follows-mr.workflow.ts`;

  test("an expired Slack token leaves findings posted and names the missing reactions", () =>
    host.runEffect(
      Effect.gen(function* () {
        const { forge, entry } = yield* begun("review", [review([F1])]);
        yield* signedInToSlack(host.env(), "U456");
        slack.refuse("token_expired");
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const { runId } = yield* host.started(entry, "slack-expired", { target: TARGET });
            yield* until(
              () => host.watchOf(runId, TARGET),
              (one) => one?.name === "follow-1",
            );
            expect(yield* notesOf(forge)).toHaveLength(1);
            const log = yield* (yield* FileSystem.FileSystem).readFileString(
              `${host.dir()}/runs/${runId}/log.txt`,
            );
            expect(log).toContain(":eyes:");
            expect(log).toContain(":memo:");
            expect(log).toContain("sign in again");
            yield* until(
              () => host.status(runId),
              (view) => view?.status.status === "suspended",
            );
            const sentence = yield* cardSentence(runId);
            expect(sentence).toContain("Slack missing :eyes: :memo:");
            expect(sentence).toContain("sign in again");
          }),
        );
      }),
    ));

  // WARNING: The watch row lands before the run records what it waits on, so a card read right after it can still say the round.
  const cardSentence = (runId: string) =>
    Effect.gen(function* () {
      const { board } = yield* host.mergeWatched;
      return yield* until(
        () =>
          Effect.map(
            board,
            ({ views }) =>
              Option.getOrThrow(
                Arr.findFirst(views, (view) => Arr.some(view.runs, (one) => one === runId)),
              ).sentence,
          ),
        Str.startsWith("Waiting for"),
      );
    });

  for (const [count, why] of [
    [0, "no Slack message found"],
    [2, "2 messages mention it"],
  ] as const) {
    test(`${count} candidate Slack messages add no reaction and the card says ${why}`, () =>
      host.runEffect(
        Effect.gen(function* () {
          const { forge, entry } = yield* begun("review", [review([F1])]);
          yield* signedInToSlack(host.env(), "U456");
          slack.messages(
            Array.from({ length: count }, (_, index) => ({
              channel: "C456",
              ts: `1794474000.00000${index}`,
              text: TARGET,
            })),
          );
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const { runId } = yield* host.started(entry, `candidates-${count}`, {
                target: TARGET,
              });
              yield* until(
                () => host.watchOf(runId, TARGET),
                (one) => one?.name === "follow-1",
              );
              expect(yield* notesOf(forge)).toHaveLength(1);
              expect(slack.reactions()).toEqual([]);
              expect(yield* cardSentence(runId)).toBe(
                `Waiting for @ann to change mk/collie!7. No Slack reaction: ${why}.`,
              );
            }),
          );
        }),
      ));
  }

  test("a restart during reactions, on the first round and at approval, adds each of the three once", () =>
    host.runEffect(
      Effect.gen(function* () {
        const { first, forge, entry } = yield* begun("review", [
          review([F1]),
          review([{ ...F1, status: "fixed" }]),
        ]);
        yield* signedInToSlack(host.env(), "U456");
        slack.messages([{ channel: "C456", ts: "1794474000.000001", text: TARGET }]);
        const hangOnReact = () =>
          slack.after((method) => (method === "reactions.add" ? Effect.never : Effect.void));
        const added = () => Arr.filter(slack.calls, (one) => one.method === "reactions.add");
        hangOnReact();
        const runId = yield* host.session(
          forge,
          Effect.gen(function* () {
            const started = yield* host.started(entry, "reaction-restart", { target: TARGET });
            yield* until(
              () => Effect.sync(() => slack.reactions()),
              (one) => one.includes("eyes"),
            );
            return started.runId;
          }),
        );
        slack.after(() => Effect.void);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            yield* host.mergeWatched;
            yield* until(
              () => host.watchOf(runId, TARGET),
              (one) => one?.name === "follow-1",
            );
            expect(slack.reactions()).toEqual(["eyes", "memo"]);
            expect(added()).toHaveLength(2);
            expect(yield* notesOf(forge)).toHaveLength(1);
            expect(yield* host.agentStarts).toHaveLength(1);

            const second = yield* pushed("close the handle");
            yield* forge.set(
              model(second, {
                ancestry: { [second]: [first] },
                notes: (yield* forge.model()).notes,
              }),
            );
            yield* until(
              () => asked(runId),
              (rows) => Arr.some(rows, (row) => row.decision === "approve-2"),
            );
            hangOnReact();
            yield* (yield* Registry).answer({
              runId,
              decision: "approve-2",
              value: "Approve",
              request: "answer-1",
            });
            yield* until(
              () => Effect.sync(() => slack.reactions()),
              (one) => one.includes("white_check_mark"),
            );
          }),
        );
        slack.after(() => Effect.void);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            yield* until(
              () => host.watchOf(runId, TARGET),
              (one) => one?.name === "follow-2",
            );
            expect(slack.reactions()).toEqual(["eyes", "memo", "white_check_mark"]);
            expect(added()).toHaveLength(3);
            expect(
              Arr.filter(forge.requests(), (one) =>
                Str.endsWith("/merge_requests/7/approve")(one.url),
              ),
            ).toHaveLength(1);
          }),
        );
      }),
    ));

  for (const status of [503, 429]) {
    test(`a GitLab approval write returning ${status} parks and reconciles its accepted approval`, () =>
      host.runEffect(
        Effect.gen(function* () {
          const { forge, entry } = yield* begun("review", [review([])]);
          let unavailable = true;
          forge.after((url, init, response) =>
            Promise.resolve(
              unavailable && init?.method === "POST" && Str.endsWith("/approve")(url)
                ? new Response("unavailable", { status })
                : response,
            ),
          );
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const { runId } = yield* host.started(entry, `approve-write-${status}`, {
                target: TARGET,
              });
              yield* until(
                () => asked(runId),
                (rows) => Arr.some(rows, (one) => one.decision === "approve-1"),
              );
              yield* (yield* Registry).answer({
                runId,
                decision: "approve-1",
                value: "Approve",
                request: "approve",
              });
              const parked = yield* until(
                () => host.status(runId),
                (view) => view?.park != null || view?.status.status === "failed",
              );
              expect(parked?.status.status).toBe("suspended");
              expect(parked?.park).toMatchObject({ kind: "rechecks", cause: "forge-unavailable" });
              unavailable = false;
              yield* host.recovering;
              yield* until(
                () => host.status(runId),
                (view) => view?.park === null,
              );
              yield* until(
                () => host.watchOf(runId, TARGET),
                (one) => one?.name === "follow-1",
              );
              expect((yield* forge.model()).approved).toEqual([KEY]);
              expect(
                Arr.filter(
                  forge.requests(),
                  (one) => one.method === "POST" && Str.endsWith("/approve")(one.url),
                ),
              ).toHaveLength(1);
            }),
          );
        }),
      ));
  }

  test.each(["major", "minor"] as const)(
    "Improve hands a Task's %s findings to its live implementer without launching another agent",
    (severity) =>
      host.runEffect(
        Effect.gen(function* () {
          yield* repository;
          yield* git(["checkout", "-q", "-b", "feature"]);
          const head = yield* pushed("Task work");
          const forge = yield* host.gitlab(model(head));
          const paneId = yield* rig.addAgent("impl-live");
          yield* rig.queueOutputs([review([{ ...F1, severity }])]);
          yield* host.session(
            forge,
            Effect.gen(function* () {
              yield* writeTask({
                id: "task-human",
                workspace: null,
                label: "The human's work",
                cwd: rig.projectDir,
                created_at: "2026-11-12T09:00:00Z",
              });
              const registry = yield* Registry;
              const building = yield* registry.start({
                generation: yield* registry.load(`${fixtures}/placed.workflow.ts`),
                request: "building",
                project: rig.projectDir,
                input: { work: "keep feature", ending: "succeed" },
                task: "task-human",
                options: { branch: "feature" },
              });
              yield* registerAgent(scopeFor(rig.projectDir), {
                role: "implementer",
                agent: "impl-live",
                paneId,
                workspaceId: null,
                runId: building.runId,
                workflow: "placed",
                at: "2026-11-12T09:00:00Z",
                incarnation: { terminalId: paneId, agentSession: null, backend: "core" },
              });
              yield* configured(true);
              yield* registry.load(`${ROOT}workflows/review-improve.workflow.ts`);
              const parent = yield* registry.start({
                generation: yield* registry.load(yield* entryOf("review")),
                request: "review-task",
                project: rig.projectDir,
                input: { target: TARGET },
                task: "task-human",
              });
              yield* until(
                () => host.watchOf(parent.runId, TARGET),
                (row) => row?.name === "follow-1" || row?.name === "approve-1",
              );
              // WARNING: A listing offers Improve only once the forge syncer has read the merge request.
              yield* host.mergeWatched;
              const offered = yield* until(
                () => registry.offers(parent.runId),
                (offers) =>
                  Option.getOrUndefined(Arr.findFirst(offers, (one) => one.id === "improve"))
                    ?.unavailable === null,
              );
              expect(
                Option.getOrUndefined(Arr.findFirst(offered, (one) => one.id === "improve"))
                  ?.unavailable,
              ).toBeNull();
              const improved = yield* registry.invoke({
                runId: parent.runId,
                offer: "improve",
                input: {},
                request: "improve-task",
              });
              const waiting = yield* until(
                () =>
                  Effect.all({
                    watch: host.watchOf(improved.runId, TARGET),
                    view: host.status(improved.runId),
                  }),
                (one) =>
                  one.watch?.name === "improved-head" ||
                  one.view?.status.status === "complete" ||
                  one.view?.status.status === "failed",
              );
              expect(waiting.watch?.name).toBe("improved-head");
              const duplicate = yield* registry
                .invoke({
                  runId: parent.runId,
                  offer: "improve",
                  input: {},
                  request: "improve-task-again",
                })
                .pipe(
                  Effect.mapError((error) => ("reason" in error ? error.reason : String(error))),
                  Effect.flip,
                );
              expect(duplicate).toContain(improved.runId);
              expect(yield* host.agentStarts).toHaveLength(1);
              const handed = Arr.filter(
                yield* rig.calls(),
                (one) =>
                  one.cmd === "terminal.send" &&
                  one.params?.terminal === "impl-live" &&
                  isString(one.params.text) &&
                  one.params.text.includes(`${improved.runId}/findings.json`),
              );
              expect(handed).toHaveLength(1);
            }),
          );
        }),
      ),
  );

  test("a listing never asks the forge about a review's merge request, and taking Improve reads it afresh", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["checkout", "-q", "-b", "feature"]);
        const head = yield* pushed("Task work");
        const forge = yield* host.gitlab(model(head));
        yield* rig.queueOutputs([review([F1])]);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            yield* writeTask({
              id: "task-human",
              workspace: null,
              label: "The human's work",
              cwd: rig.projectDir,
              created_at: "2026-11-12T09:00:00Z",
            });
            const registry = yield* Registry;
            yield* registry.start({
              generation: yield* registry.load(`${fixtures}/placed.workflow.ts`),
              request: "building",
              project: rig.projectDir,
              input: { work: "keep feature", ending: "succeed" },
              task: "task-human",
              options: { branch: "feature" },
            });
            yield* configured(false);
            yield* registry.load(`${ROOT}workflows/review-improve.workflow.ts`);
            const parent = yield* registry.start({
              generation: yield* registry.load(yield* entryOf("review")),
              request: "review-task",
              project: rig.projectDir,
              input: { target: TARGET },
              task: "task-human",
            });
            yield* until(
              () => asked(parent.runId),
              (rows) => rows.length > 0,
            );
            const reads = () =>
              Arr.filter(forge.requests(), (one) =>
                Str.includes("/merge_requests/7/approvals")(one.url),
              ).length;
            const improve = (offered: ReadonlyArray<{ id: string; unavailable: string | null }>) =>
              Option.getOrUndefined(Arr.findFirst(offered, (one) => one.id === "improve"));
            // WARNING: Before the syncer has read it, the card is drawn and its offers wait.
            const before = reads();
            expect(improve(yield* registry.offers(parent.runId))?.unavailable).toContain(
              "still being read from its forge",
            );
            expect(reads()).toBe(before);
            yield* host.mergeWatched;
            yield* until(
              () => Effect.map(registry.offers(parent.runId), improve),
              (offer) => offer?.unavailable === null,
            );
            const synced = reads();
            for (const _ of Arr.range(1, 3)) {
              yield* registry.offers(parent.runId);
            }
            expect(reads()).toBe(synced);
            yield* registry.invoke({
              runId: parent.runId,
              offer: "improve",
              input: {},
              request: "improve-fresh",
            });
            expect(reads()).toBeGreaterThan(synced);
          }),
        );
      }),
    ));

  test("Improve's second hand-off to a live implementer waits for its own push", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        yield* git(["checkout", "-q", "-b", "feature"]);
        const first = yield* pushed("Task work");
        const forge = yield* host.gitlab(model(first));
        const paneId = yield* rig.addAgent("impl-live");
        yield* rig.queueOutputs([
          review([F1]),
          review([{ ...F1, status: "fixed" }, F2]),
          review([{ ...F1, status: "fixed" }, F2]),
        ]);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            yield* writeTask({
              id: "task-human",
              workspace: null,
              label: "The human's work",
              cwd: rig.projectDir,
              created_at: "2026-11-12T09:00:00Z",
            });
            const registry = yield* Registry;
            const building = yield* registry.start({
              generation: yield* registry.load(`${fixtures}/placed.workflow.ts`),
              request: "building",
              project: rig.projectDir,
              input: { work: "keep feature", ending: "succeed" },
              task: "task-human",
              options: { branch: "feature" },
            });
            yield* registerAgent(scopeFor(rig.projectDir), {
              role: "implementer",
              agent: "impl-live",
              paneId,
              workspaceId: null,
              runId: building.runId,
              workflow: "placed",
              at: "2026-11-12T09:00:00Z",
              incarnation: { terminalId: paneId, agentSession: null, backend: "core" },
            });
            yield* configured(false);
            yield* registry.load(`${ROOT}workflows/review-improve.workflow.ts`);
            const parent = yield* registry.start({
              generation: yield* registry.load(yield* entryOf("review")),
              request: "review-task",
              project: rig.projectDir,
              input: { target: TARGET },
              task: "task-human",
            });
            yield* until(
              () => asked(parent.runId),
              (rows) => rows.length > 0,
            );
            const improved = yield* registry.invoke({
              runId: parent.runId,
              offer: "improve",
              input: {},
              request: "improve-twice",
            });
            yield* until(
              () => host.watchOf(improved.runId, TARGET),
              (row) => row?.name === "improved-head",
            );
            yield* host.mergeWatched;
            const second = yield* pushed("guard the input");
            yield* forge.set(model(second, { ancestry: { [second]: [first] } }));
            yield* TestClock.adjust("6 minutes");
            const settled = yield* until(
              () =>
                Effect.all({
                  watch: host.watchOf(improved.runId, TARGET),
                  starts: host.agentStarts,
                }),
              (one) => one.watch?.name === "improved-head-2" || one.starts.length > 2,
            );
            expect(settled.watch?.name).toBe("improved-head-2");
            expect(settled.watch?.cursor.head).toBe(second);
            expect(settled.starts).toHaveLength(2);
          }),
        );
      }),
    ));

  test.each(["major", "minor"] as const)(
    "Improve fixes an owned MR's %s findings in its reviewed checkout and independently reviews the pushed head",
    (severity) =>
      host.runEffect(
        Effect.gen(function* () {
          yield* repository;
          yield* git(["checkout", "-q", "-b", "feature"]);
          const first = yield* pushed("needs a guard");
          yield* git(["push", "-q", "origin", "feature"]);
          yield* git(["config", "--unset-all", `url.${rig.root}/origin.git.insteadOf`]);
          yield* git(["remote", "set-url", "origin", `https://${PROJECT}.git`]);
          yield* git(["remote", "set-url", "--push", "origin", `${rig.root}/origin.git`]);
          const forge = yield* host.gitlab(model(first, { mrs: [mr(first, { author: "mk" })] }));
          yield* rig.queueOutputs([
            review([{ ...F1, severity }]),
            { writes: [], output: null, status: "working" },
            review([{ ...F1, severity, status: "fixed" }]),
          ]);
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const registry = yield* Registry;
              yield* registry.load(`${ROOT}workflows/review-improve.workflow.ts`);
              const parent = yield* host.started(yield* entryOf("review"), "review-owned", {
                target: TARGET,
              });
              yield* until(
                () => asked(parent.runId),
                (rows) => rows.length > 0,
              );
              const improved = yield* registry.invoke({
                runId: parent.runId,
                offer: "improve",
                input: {},
                request: "improve-one",
              });
              const duplicate = yield* registry
                .invoke({
                  runId: parent.runId,
                  offer: "improve",
                  input: {},
                  request: "improve-two",
                })
                .pipe(
                  Effect.mapError((error) => ("reason" in error ? error.reason : String(error))),
                  Effect.flip,
                );
              expect(duplicate).toContain(improved.runId);
              const fs = yield* FileSystem.FileSystem;
              const promptFile = `${host.dir()}/agents/${improved.runId}/fix.prompt.md`;
              const ready = yield* until(
                () =>
                  Effect.all({ exists: fs.exists(promptFile), view: host.status(improved.runId) }),
                (one) =>
                  one.exists ||
                  one.view?.status.status === "failed" ||
                  one.view?.status.status === "complete",
              );
              expect(ready.exists).toBe(true);
              expect(
                yield* fs.readFileString(`${host.dir()}/runs/${improved.runId}/findings.json`),
              ).toContain("guard the input");
              const checkout = yield* (yield* Host).place(improved.runId);
              yield* git(["commit", "-q", "--allow-empty", "-m", "guard the input"], checkout.cwd);
              yield* git(
                ["push", "-q", "origin", `HEAD:refs/heads/feature`, `HEAD:${MR_REF}`],
                checkout.cwd,
              );
              const second = Str.trim((yield* git(["rev-parse", "HEAD"], checkout.cwd)).stdout);
              yield* forge.set(
                model(second, {
                  mrs: [mr(second, { author: "mk" })],
                  ancestry: { [second]: [first] },
                }),
              );
              yield* fs.writeFileString(
                `${host.dir()}/agents/${improved.runId}/fix.json`,
                yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
                  verdict: "clean",
                  fixed: [F1],
                  disputed: [],
                  checks: [],
                }),
              );
              const fixer = Arr.findLast(
                yield* rig.calls(),
                (one) => one.cmd === "terminal.run",
              ).pipe(Option.getOrThrow);
              yield* (yield* rig.startCore()).report(
                Option.getOrThrow(Schema.decodeUnknownOption(Schema.String)(fixer.params?.name)),
                "idle",
              );
              const done = yield* until(
                () => host.status(improved.runId),
                (view) => view?.status.status === "complete" || view?.status.status === "failed",
              );
              expect(done?.status.status).toBe("complete");
              expect(yield* findingsIn(`${host.dir()}/runs/${improved.runId}`)).toMatchObject([
                { id: "F1", status: "fixed", head: second },
              ]);
              expect(yield* host.agentStarts).toHaveLength(3);
              const launched = Arr.map(
                Arr.filter(yield* rig.calls(), (one) => one.cmd === "terminal.run"),
                (one) => one.params?.name,
              );
              expect(new Set(launched).size).toBe(3);
            }),
          );
        }),
      ),
  );

  test("Slack permalink admission validates the linked MR and joins its follow claim", () =>
    host.runEffect(
      Effect.gen(function* () {
        const forge = yield* host.gitlab(model("head"));
        yield* configured(true);
        yield* signedInToSlack(host.env(), "U456");
        const link = "https://example.slack.com/archives/C456/p1794474000000001";
        slack.messages([
          { channel: "C456", ts: "1794474000.000001", text: "an unrelated message" },
        ]);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const refused = yield* host
              .started(`${fixtures}/slack-follows-mr.workflow.ts`, "bad-link", {
                target: TARGET,
                slack: link,
              })
              .pipe(
                Effect.mapError((error) => ("reason" in error ? error.reason : String(error))),
                Effect.flip,
              );
            expect(refused).toContain("must link exactly one merge request");
            expect(yield* runsHere).toEqual([]);
            slack.messages([{ channel: "C456", ts: "1794474000.000001", text: TARGET }]);
            const first = yield* host.started(
              `${fixtures}/slack-follows-mr.workflow.ts`,
              "slack-link",
              { target: link },
            );
            const again = yield* host.started(
              `${fixtures}/slack-follows-mr.workflow.ts`,
              "mr-link",
              {
                target: TARGET,
              },
            );
            expect(first.runId).toBe(again.runId);
          }),
        );
      }),
    ));

  test("ambiguous Slack correlation and a broken token leave the review usable and reactions retryable", () =>
    host.runEffect(
      Effect.gen(function* () {
        const forge = yield* host.gitlab(model("head"));
        yield* signedInToSlack(host.env(), "U456");
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const service = yield* Host;
            for (const count of [0, 2]) {
              slack.messages(
                Array.from({ length: count }, (_, index) => ({
                  channel: "C456",
                  ts: `1794474000.00000${index}`,
                  text: TARGET,
                })),
              );
              const started = yield* host.started(follows, `candidates-${count}`, {
                target: TARGET,
              });
              const result = yield* service.reviewSlack({
                runId: started.runId,
                target: TARGET,
                cwd: rig.projectDir,
                wanted: ["eyes"],
              });
              expect(result).toBe(count === 0 ? "no Slack message found" : "2 messages mention it");
            }
            expect(slack.reactions()).toEqual([]);
            slack.messages([{ channel: "C456", ts: "1794474000.000001", text: TARGET }]);
            const started = yield* host.started(follows, "expired", { target: TARGET });
            slack.refuse("token_expired");
            const attempt = {
              runId: started.runId,
              target: TARGET,
              cwd: rig.projectDir,
              wanted: ["eyes", "memo"],
            };
            const broken = yield* service.reviewSlack(attempt);
            expect(broken).toContain(":eyes:");
            expect(broken).toContain("sign in again");
            slack.refuse(null);
            yield* service.reviewSlack(attempt);
            yield* service.reviewSlack(attempt);
            expect(slack.reactions()).toEqual(["eyes", "memo"]);
            expect(Arr.filter(slack.calls, (one) => one.method === "reactions.add")).toHaveLength(
              2,
            );
          }),
        );
      }),
    ));

  test("pinning an upstream merge request fetches its project instead of the fork's origin", () =>
    host.runEffect(
      Effect.gen(function* () {
        yield* repository;
        const head = yield* pushed("upstream change");
        yield* git(["remote", "rename", "origin", "upstream"]);
        yield* git(["remote", "set-url", "upstream", `https://${PROJECT}.git`]);
        yield* git(["config", `url.${rig.root}/origin.git.insteadOf`, `https://${PROJECT}.git`]);
        yield* git(["init", "-q", "--bare", `${rig.root}/fork.git`], rig.root);
        yield* git(["remote", "add", "origin", `${rig.root}/fork.git`]);
        const forge = yield* host.gitlab(model(head));
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const started = yield* host.started(follows, "upstream", { target: TARGET });
            const pinned = yield* (yield* Host).pinHead({
              runId: started.runId,
              target: TARGET,
              head,
            });
            expect(pinned).toHaveProperty("cwd");
            if (!("cwd" in pinned)) {
              throw new Error("pinning the upstream merge request was refused");
            }
            expect(Str.trim((yield* git(["rev-parse", "HEAD"], pinned.cwd)).stdout)).toBe(head);
          }),
        );
      }),
    ));

  test("an unreadable login refuses follow-through admission instead of bypassing its claim", () =>
    host.runEffect(
      Effect.gen(function* () {
        const forge = yield* host.gitlab(model("head"));
        forge.after((url, _init, response) =>
          Promise.resolve(
            Str.endsWith("/user")(url) ? new Response("unavailable", { status: 503 }) : response,
          ),
        );
        yield* configured(true);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const started = yield* Effect.exit(
              host.started(follows, "login-outage", { target: TARGET }),
            );
            expect(Exit.isFailure(started)).toBe(true);
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));

  test("a new start after follow-through finishes reviews a reopened merge request", () =>
    host.runEffect(
      Effect.gen(function* () {
        const forge = yield* host.gitlab(model("head"));
        yield* configured(true);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const first = yield* host.started(follows, "first", { target: TARGET });
            yield* until(
              () => asked(first.runId),
              (rows) => rows.length > 0,
            );
            yield* (yield* Registry).answer({
              runId: first.runId,
              decision: "approve-1",
              value: "Not now",
              request: "done",
            });
            yield* until(
              () => host.status(first.runId),
              (row) => row?.status.status === "complete",
            );
            const next = yield* host.started(follows, "reopened", { target: TARGET });
            expect(next.runId).not.toBe(first.runId);
            const again = yield* host.started(follows, "duplicate", {
              target: TARGET,
              proves: "different",
            });
            expect(again.runId).toBe(next.runId);
            const pending = yield* until(
              () => asked(next.runId),
              (rows) => rows.length > 0,
            );
            expect(pending[0]?.decision).toBe("approve-1");
          }),
        );
      }),
    ));

  for (const following of [true, false]) {
    for (const status of [503, 429]) {
      test(`${following ? "followed" : "manual"} GitHub approval parks before submission on ${status} and recovers once`, () =>
        host.runEffect(
          Effect.gen(function* () {
            yield* repository;
            const head = yield* pushed("ready to approve", "refs/pull/7/head");
            const target = "https://github.com/acme/app/pull/7";
            const forge = yield* host.github({
              installed: true,
              loggedIn: ["github.com"],
              login: "mk",
              mrs: [
                { project: "github.com/acme/app", iid: "7", state: "open", author: "ann", head },
              ],
            });
            let unavailable = false;
            let posted = false;
            const api = yield* serveForges({
              forge: "github",
              face: (url, init) => {
                if (
                  unavailable &&
                  posted &&
                  Str.endsWith("/pulls/7")(url) &&
                  init?.method === "GET"
                ) {
                  return Promise.resolve(Response.json({ message: "unavailable" }, { status }));
                }
                return forge.face(url, init).then((response) => {
                  if (Str.endsWith("/comments")(url) && init?.method === "POST") {
                    posted = true;
                  }
                  return response;
                });
              },
            });
            yield* host.settingOn(following);
            yield* rig.queueOutputs([review([])]);
            yield* host.session(
              { ...forge, api },
              Effect.gen(function* () {
                const { runId } = yield* host.started(yield* entryOf("review"), "cli-1", {
                  target,
                });
                const decision = following ? "approve-1" : "post-1";
                yield* until(
                  () => asked(runId),
                  (rows) => Arr.some(rows, (row) => row.decision === decision),
                );
                unavailable = true;
                yield* (yield* Registry).answer({
                  runId,
                  decision,
                  value: following ? "Approve" : `Post and approve ${Str.slice(0, 7)(head)}`,
                  request: "approve",
                });
                const parked = yield* until(
                  () => host.status(runId),
                  (view) => view?.status.status === "failed" || view?.park != null,
                );
                expect(parked?.status.status).toBe("suspended");
                expect(parked?.park).toMatchObject({
                  cause: "forge-unavailable",
                  kind: "rechecks",
                });
                expect((yield* forge.model()).approved ?? []).toHaveLength(0);
                expect(
                  Arr.filter(
                    forge.requests(),
                    (one) => one.method === "POST" && Str.endsWith("/reviews")(one.url),
                  ),
                ).toHaveLength(0);
                unavailable = false;
                yield* host.recovering;
                yield* until(
                  () => forge.model(),
                  (now) => (now.approved ?? []).length === 1,
                );
                yield* until(
                  () =>
                    Effect.all({ view: host.status(runId), watch: host.watchOf(runId, target) }),
                  ({ view, watch }) =>
                    following ? watch?.name === "follow-1" : view?.status.status === "complete",
                );
                expect((yield* host.status(runId))?.park).toBeNull();
                expect(
                  Arr.filter(
                    forge.requests(),
                    (one) => one.method === "POST" && Str.endsWith("/reviews")(one.url),
                  ),
                ).toHaveLength(1);
                expect(yield* host.agentStarts).toHaveLength(1);
                expect(
                  Arr.filter(
                    forge.requests(),
                    (one) => one.method === "POST" && Str.endsWith("/comments")(one.url),
                  ),
                ).toHaveLength(1);
              }),
            );
          }),
        ));
    }
  }

  for (const { following, after, refused } of [
    { following: true, after: 503, refused: false },
    { following: false, after: 429, refused: true },
    { following: true, after: "push", refused: false },
    { following: true, after: "push", refused: true },
  ] as const) {
    test(`${following ? "followed" : "manual"} GitHub approval fails after ${after} with dismissal ${refused ? "refused" : "accepted"}`, () =>
      host.runEffect(
        Effect.gen(function* () {
          yield* repository;
          const head = yield* pushed("ready to approve", "refs/pull/7/head");
          const target = "https://github.com/acme/app/pull/7";
          const forge = yield* host.github({
            installed: true,
            loggedIn: ["github.com"],
            login: "mk",
            mrs: [{ project: "github.com/acme/app", iid: "7", state: "open", author: "ann", head }],
          });
          let accepted = false;
          let dismissed = 0;
          const api = yield* serveForges({
            forge: "github",
            face: (url, init) =>
              runLive(
                Effect.gen(function* () {
                  if (accepted && Str.endsWith("/pulls/7")(url) && init?.method === "GET") {
                    if (after !== "push") {
                      return Response.json(
                        { message: "temporarily unavailable" },
                        { status: after },
                      );
                    }
                    const now = yield* forge.model();
                    yield* forge.set({
                      ...now,
                      mrs: Arr.map(now.mrs, (one) => ({ ...one, head: Str.repeat(40)("f") })),
                    });
                  }
                  if (Str.endsWith("/dismissals")(url)) {
                    dismissed += 1;
                    if (refused) {
                      return Response.json({ message: "Forbidden" }, { status: 403 });
                    }
                  }
                  const response = yield* Effect.promise(() => forge.face(url, init));
                  if (Str.endsWith("/reviews")(url) && init?.method === "POST") {
                    accepted = true;
                  }
                  return response;
                }),
              ),
          });
          yield* host.settingOn(following);
          yield* rig.queueOutputs([review([])]);
          yield* host.session(
            { ...forge, api },
            Effect.gen(function* () {
              const { runId } = yield* host.started(yield* entryOf("review"), "cli-1", { target });
              const decision = following ? "approve-1" : "post-1";
              yield* until(
                () => asked(runId),
                (rows) => Arr.some(rows, (row) => row.decision === decision),
              );
              yield* (yield* Registry).answer({
                runId,
                decision,
                value: following ? "Approve" : `Post and approve ${Str.slice(0, 7)(head)}`,
                request: "approve",
              });
              const { view: done } = yield* until(
                () =>
                  Effect.all({
                    view: host.status(runId),
                    watch: host.watchOf(runId, target),
                  }),
                ({ view, watch }) =>
                  view?.status.status === "failed" ||
                  (view?.status.status === "suspended" && view.park != null) ||
                  watch?.name === "follow-1",
              );
              expect(dismissed).toBe(1);
              expect(done?.park).toBeNull();
              const reason = done?.status.status === "failed" ? done.status.reason : "";
              expect(done?.status.status).toBe("failed");
              expect(reason).toContain(
                refused ? "approval may still be active" : "approval withdrawn",
              );
              if (refused) {
                expect(reason).toContain("review 1");
              }
              expect((yield* forge.model()).approved ?? []).toHaveLength(refused ? 1 : 0);
              expect(
                Arr.filter(
                  forge.requests(),
                  (one) => one.method === "POST" && Str.endsWith("/reviews")(one.url),
                ),
              ).toHaveLength(1);
            }),
          );
        }),
      ));
  }

  for (const state of ["closed", "merged"] as const) {
    test(`a merge request ${state} during review fails, naming the terminal state, with nothing posted`, () =>
      host.runEffect(
        Effect.gen(function* () {
          yield* repository;
          const head = yield* pushed("ready to review");
          const forge = yield* host.gitlab(model(head));
          yield* host.settingOn(true);
          yield* rig.queueOutputs([review([])]);
          let ended = false;
          forge.before(() =>
            runLive(
              Effect.gen(function* () {
                if (ended || (yield* host.agentStarts).length === 0) {
                  return;
                }
                ended = true;
                yield* forge.set(model(head, { mrs: [mr(head, { state })] }));
              }),
            ),
          );
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const { runId } = yield* host.started(yield* entryOf("review"), "cli-1", {
                target: TARGET,
              });
              yield* host.mergeWatched;
              const done = yield* until(
                () => host.status(runId),
                (view) => view?.status.status === "failed",
              );
              expect(ended).toBe(true);
              expect(done?.status.status === "failed" ? done.status.reason : null).toContain(
                `reviewed merge request ended: ${state}`,
              );
              expect(yield* notesOf(forge)).toEqual([]);
              expect(yield* asked(runId)).toEqual([]);
            }),
          );
        }),
      ));
  }

  test("a second start of a followed merge request by the same login is the first Run, whatever it was given", () =>
    host.runEffect(
      Effect.gen(function* () {
        const forge = yield* host.gitlab(model("1111111111111111111111111111111111111111"));
        yield* host.settingOn(true);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const first = yield* host.started(follows, "cli-1", {
              target: TARGET,
            });
            const again = yield* host.started(follows, "chat-1", {
              target: TARGET,
              proves: "feature",
            });
            expect(again.runId).toBe(first.runId);
            expect(again.fresh).toBe(false);
            expect(again.followed).toBe("gitlab.cego.dk/mk/collie!7");
            expect(first.fresh).toBe(true);
          }),
        );
      }),
    ));

  test("with following off, each start is a Run of its own", () =>
    host.runEffect(
      Effect.gen(function* () {
        const forge = yield* host.gitlab(model("1111111111111111111111111111111111111111"));
        yield* host.settingOn(false);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const first = yield* host.started(follows, "cli-1", {
              target: TARGET,
            });
            const again = yield* host.started(follows, "chat-1", {
              target: TARGET,
            });
            expect(again.runId).not.toBe(first.runId);
          }),
        );
      }),
    ));

  const signatures = (notes: ReadonlyArray<string>) =>
    Arr.map(notes, (note) => Str.split(note, "\n").at(-1));

  for (const id of ["review", "second-look"]) {
    test(`${id}: a head moved during a round posts nothing for that round, and the next round reviews the newer head`, () =>
      host.runEffect(
        Effect.gen(function* () {
          yield* repository;
          const first = yield* pushed("fix the input");
          const forge = yield* host.gitlab(model(first));
          yield* host.settingOn(true);
          const fixed = review([
            { ...F1, status: "fixed" },
            { ...F2, status: "fixed" },
          ]);
          const discovered = { id: "F3", severity: "major", title: "validate the redirect" };
          yield* rig.queueOutputs([
            review([F1, F2]),
            review([...fixed.findings, discovered]),
            review([...fixed.findings, { ...discovered, status: "fixed" }]),
          ]);
          const entry = yield* entryOf(id);
          let second = "";
          let third = "";
          let moving: Promise<void> | null = null;
          forge.before(
            () =>
              moving ??
              runLive(host.agentStarts).then((starts) => {
                if (starts.length < 2) {
                  return;
                }
                moving ??= runLive(
                  Effect.gen(function* () {
                    third = yield* pushed("and the other handle");
                    const now = yield* forge.model();
                    yield* forge.set({
                      ...now,
                      mrs: [mr(third)],
                      ancestry: { ...now.ancestry, [third]: [second, first] },
                    });
                  }),
                );
                return moving;
              }),
          );
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const { runId } = yield* host.started(entry, "cli-1", {
                target: TARGET,
              });
              yield* host.mergeWatched;
              yield* until(
                () => host.watchOf(runId, TARGET),
                (row) => row !== null,
              );
              second = yield* pushed("close the handle");
              yield* forge.set(
                model(second, {
                  ancestry: { [second]: [first] },
                  notes: (yield* forge.model()).notes,
                }),
              );
              const pending = yield* until(
                () => asked(runId),
                (rows) => Arr.some(rows, (row) => row.decision === "approve-3"),
              );
              expect(third).not.toBe("");
              expect(Arr.map(pending, (row) => row.decision)).toEqual(["approve-3"]);
              expect(Option.getOrThrow(Arr.head(pending)).prompt).toBe(
                `Approve mk/collie!7 at ${third}?`,
              );
              const notes = yield* notesOf(forge);
              expect(signatures(notes)).toEqual([
                `<!-- collie:${runId} round 1 at ${first} by mk -->`,
                `<!-- collie:${runId} round 3 at ${third} by mk -->`,
              ]);
              expect(notes[1]).toContain("F3: fixed — validate the redirect");
              expect(yield* host.agentStarts).toHaveLength(3);
              const journal = yield* readWatchJournal(host.dir());
              expect(discardMarks(journal)).toEqual([[second, third]]);
              expect(watchMarks(journal)).toEqual([
                "started follow-1",
                "completed follow-1",
                "started follow-2",
                "completed follow-2",
                "started follow-3",
                "completed follow-3",
              ]);
              const fs = yield* FileSystem.FileSystem;
              const prompts = yield* fs.readDirectory(`${host.dir()}/agents/${runId}`);
              const thirdPrompt = Option.getOrThrow(
                Arr.findFirst(
                  prompts,
                  (file) => Str.startsWith("review-3-")(file) && Str.endsWith(".prompt.md")(file),
                ),
              );
              expect(
                yield* fs.readFileString(`${host.dir()}/agents/${runId}/${thirdPrompt}`),
              ).toContain('"title": "validate the redirect"');
            }),
          );
        }),
      ));
  }

  const discardMarks = (journal: ReadonlyArray<WatchEvent>) =>
    Arr.flatMap(journal, (event) =>
      event._tag === "discarded" ? [[event.head, event.moved] as const] : [],
    );

  const roundMarks = (journal: ReadonlyArray<WatchEvent>) =>
    Arr.flatMap(journal, (event) =>
      event._tag === "started" || event._tag === "completed"
        ? [`${event._tag} ${event.name}`]
        : event._tag === "published"
          ? [`published ${event.round}`]
          : event._tag === "discarded"
            ? ["discarded"]
            : [],
    );

  test("a round starts after its changes read and ends before it posts, so a forge outage names what is missing", () =>
    host.runEffect(
      Effect.gen(function* () {
        const { first, forge, entry } = yield* begun("review", [
          review([F1]),
          review([{ ...F1, status: "fixed" }]),
        ]);
        const marks = () => Effect.map(readWatchJournal(host.dir()), roundMarks);
        let unavailable = false;
        forge.after((url, _init, response) =>
          Promise.resolve(
            unavailable && Str.includes("/compare")(decodeURIComponent(url))
              ? new Response('{"message":"temporarily unavailable"}', { status: 503 })
              : response,
          ),
        );
        yield* host.session(
          forge,
          Effect.gen(function* () {
            yield* host.recovering;
            const runId = yield* startedWaiting(entry);
            yield* until(
              () => notesOf(forge),
              (notes) => notes.length === 1,
            );
            expect(yield* marks()).toEqual([
              "started follow-1",
              "completed follow-1",
              "published 1",
            ]);
            unavailable = true;
            yield* pushedOn(forge, first);
            const parked = yield* until(
              () => host.status(runId),
              (view) =>
                view?.status.status === "failed" ||
                (view?.status.status === "suspended" && view.park != null),
            ).pipe(Effect.timeout("10 minutes"));
            expect(parked?.park).toMatchObject({ cause: "forge-unavailable" });
            expect(yield* marks()).toEqual([
              "started follow-1",
              "completed follow-1",
              "published 1",
            ]);
            unavailable = false;
            yield* until(
              () => asked(runId),
              (rows) => Arr.some(rows, (row) => row.decision === "approve-2"),
              2 * 3600,
            );
            expect(yield* marks()).toEqual([
              "started follow-1",
              "completed follow-1",
              "published 1",
              "started follow-2",
              "completed follow-2",
              "published 2",
            ]);
          }),
        );
      }),
    ));

  const begun = (id: string, outputs: ReadonlyArray<Schema.Json>) =>
    Effect.gen(function* () {
      yield* repository;
      const first = yield* pushed("fix the input");
      const forge = yield* host.gitlab(model(first));
      yield* host.settingOn(true);
      yield* rig.queueOutputs(outputs);
      return { first, forge, entry: yield* entryOf(id) };
    });
  type Forge = Effect.Success<ReturnType<typeof begun>>["forge"];

  const pushedOn = (forge: Forge, from: string) =>
    Effect.gen(function* () {
      const next = yield* pushed("and more");
      const now = yield* forge.model();
      yield* forge.set({
        ...now,
        mrs: [mr(next)],
        ancestry: {
          ...now.ancestry,
          [next]: [from, ...(now.ancestry?.[from] ?? [])],
        },
      });
      return next;
    });

  const startedWaiting = (entry: string) =>
    Effect.gen(function* () {
      const { runId } = yield* host.started(entry, "cli-1", { target: TARGET });
      yield* host.mergeWatched;
      yield* until(
        () => host.watchOf(runId, TARGET),
        (row) => row !== null,
      );
      return runId;
    });

  const approvals = (forge: Forge) =>
    Arr.map(
      Arr.filter(forge.requests(), (one) => Str.endsWith("/merge_requests/7/approve")(one.url)),
      (one) => one.body,
    );

  test("a Hold admitted while the head read is in flight leaves the Run un-parked", () =>
    host.runEffect(
      Effect.gen(function* () {
        const { forge, entry } = yield* begun("review", [review([])]);
        const reached = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let withheld = false;
        forge.after((url, _init, response) => {
          if (withheld || !Str.includes("/merge_requests/7")(url)) {
            return Promise.resolve(response);
          }
          withheld = true;
          reached.resolve();
          return release.promise.then(
            () => new Response('{"message":"temporarily unavailable"}', { status: 503 }),
          );
        });
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const { runId } = yield* host.started(entry, "cli-1", { target: TARGET });
            yield* Effect.promise(() => reached.promise);
            const registry = yield* Registry;
            yield* registry.control({ runId, control: HOLD, set: true });
            release.resolve();
            const held = yield* until(
              () => host.status(runId),
              (view) => view?.status.status === "suspended" || view?.status.status === "failed",
            );
            expect(held?.status.status).toBe("suspended");
            expect(held?.park).toBeNull();
            expect(yield* host.agentStarts).toHaveLength(0);
          }),
        );
      }),
    ));

  test("concurrent forge failures park the initial head read once and recover before launching a reviewer", () =>
    host.runEffect(
      Effect.gen(function* () {
        const { first, forge, entry } = yield* begun("review", [review([])]);
        let unavailable = true;
        let failing: Promise<void> | null = null;
        let replies = 0;
        const together = Promise.withResolvers<void>();
        forge.before((url) =>
          unavailable && Str.includes("/merge_requests/7")(url)
            ? (failing ??= runLive(forge.set(model(first, { httpFault: { status: 503 } }))))
            : Promise.resolve(),
        );
        forge.after((url, _init, response) => {
          if (!unavailable || !Str.includes("/merge_requests/7")(url)) {
            return Promise.resolve(response);
          }
          if (++replies === 3) {
            together.resolve();
          }
          return together.promise.then(() => response);
        });
        yield* host.session(
          forge,
          Effect.gen(function* () {
            yield* host.recovering;
            const { runId } = yield* host.started(entry, "cli-1", { target: TARGET });
            const parked = yield* until(
              () => host.status(runId),
              (view) =>
                view?.status.status === "failed" ||
                (view?.status.status === "suspended" && view.park != null),
            );
            expect(parked?.status.status).toBe("suspended");
            expect(parked?.park).toMatchObject({ cause: "forge-unavailable", kind: "rechecks" });
            expect(yield* host.agentStarts).toHaveLength(0);
            unavailable = false;
            yield* forge.set(model(first));
            yield* until(
              () => asked(runId),
              (rows) => Arr.some(rows, (row) => row.decision === "approve-1"),
            );
            expect((yield* host.status(runId))?.park).toBeNull();
            expect(yield* host.agentStarts).toHaveLength(1);
            expect(yield* notesOf(forge)).toHaveLength(1);
          }),
        );
      }),
    ));

  for (const id of ["review", "second-look"]) {
    for (const status of [503, 429]) {
      test(`${id}: forge ${status} during the wait parks for rechecks and recovers automatically`, () =>
        host.runEffect(
          Effect.gen(function* () {
            const { first, forge, entry } = yield* begun(id, [
              review([F1]),
              review([{ ...F1, status: "fixed" }]),
            ]);
            yield* host.session(
              forge,
              Effect.gen(function* () {
                const runId = yield* startedWaiting(entry);
                yield* host.recovering;
                const before = yield* forge.model();
                yield* forge.set({ ...before, httpFault: { status } });
                const parked = yield* until(
                  () => host.status(runId),
                  (view) =>
                    view?.status.status === "failed" ||
                    (view?.status.status === "suspended" && view.park != null),
                ).pipe(Effect.timeout("10 minutes"));
                expect(parked?.status.status).toBe("suspended");
                expect(parked?.park).toMatchObject({
                  cause: "forge-unavailable",
                  kind: "rechecks",
                });
                expect(yield* host.agentStarts).toHaveLength(1);
                yield* forge.set(before);
                yield* until(
                  () => readMetrics(`${host.dir()}/evidence/${runId}`),
                  (lines) =>
                    Arr.some(
                      lines,
                      (line) => line.action === "resumed" && line.outcome === "resumed",
                    ),
                  2 * 3600,
                );
                const recovered = yield* until(
                  () => host.status(runId),
                  (view) => view?.park === null,
                );
                expect(recovered?.park).toBeNull();
                expect(yield* host.agentStarts).toHaveLength(1);
                yield* pushedOn(forge, first);
                yield* until(
                  () => asked(runId),
                  (rows) => Arr.some(rows, (row) => row.decision === "approve-2"),
                );
                expect(yield* notesOf(forge)).toHaveLength(2);
                expect(yield* host.agentStarts).toHaveLength(2);
              }),
            );
          }),
        ));
    }
  }

  for (const id of ["review", "second-look"]) {
    for (const status of [503, 429]) {
      test(`${id}: forge ${status} after accepting a review parks its Activity and recovers without a duplicate note`, () =>
        host.runEffect(
          Effect.gen(function* () {
            const { forge, entry } = yield* begun(id, [review([])]);
            let accepted = false;
            let unavailable = true;
            forge.after((url, init, response) => {
              if (init?.method === "POST" && Str.endsWith("/notes")(url)) {
                accepted = true;
              }
              return Promise.resolve(
                accepted && unavailable
                  ? new Response('{"message":"temporarily unavailable"}', { status })
                  : response,
              );
            });
            yield* host.session(
              forge,
              Effect.gen(function* () {
                yield* host.recovering;
                const { runId } = yield* host.started(entry, "cli-1", { target: TARGET });
                const parked = yield* until(
                  () => host.status(runId),
                  (view) =>
                    view?.status.status === "failed" ||
                    (view?.status.status === "suspended" && view.park != null),
                );
                expect(parked?.status.status).toBe("suspended");
                expect(parked?.park).toMatchObject({
                  cause: "forge-unavailable",
                  kind: "rechecks",
                });
                expect(yield* notesOf(forge)).toHaveLength(1);
                expect(yield* host.agentStarts).toHaveLength(1);
                unavailable = false;
                yield* until(
                  () => asked(runId),
                  (rows) => Arr.some(rows, (row) => row.decision === "approve-1"),
                );
                expect((yield* host.status(runId))?.park).toBeNull();
                expect(yield* notesOf(forge)).toHaveLength(1);
                expect(
                  Arr.filter(
                    forge.requests(),
                    (one) => one.method === "POST" && Str.endsWith("/notes")(one.url),
                  ),
                ).toHaveLength(1);
                expect(yield* host.agentStarts).toHaveLength(1);
              }),
            );
          }),
        ));
    }
  }

  for (const id of ["review", "second-look"]) {
    test(`${id}: a push while the approval is asked supersedes the question, and approves only the newer head`, () =>
      host.runEffect(
        Effect.gen(function* () {
          const { first, forge, entry } = yield* begun(id, [review([]), review([])]);
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const { runId } = yield* host.started(entry, "cli-1", {
                target: TARGET,
              });
              yield* host.mergeWatched;
              yield* until(
                () => asked(runId),
                (rows) => Arr.some(rows, (row) => row.decision === "approve-1"),
              );
              const second = yield* pushedOn(forge, first);
              const rows = yield* until(
                () => asked(runId),
                (rows) => Arr.some(rows, (row) => row.decision === "approve-2"),
              );
              const old = Option.getOrThrow(
                Arr.findFirst(rows, (row) => row.decision === "approve-1"),
              );
              expect(old.answer).not.toBeNull();
              expect(["Approve", "Not now"]).not.toContain(old.answer);
              const registry = yield* Registry;
              const late = yield* Effect.exit(
                registry.answer({
                  runId,
                  decision: "approve-1",
                  value: "Approve",
                  request: "late-1",
                }),
              );
              expect(Exit.isFailure(late)).toBe(true);
              yield* registry.answer({
                runId,
                decision: "approve-2",
                value: "Approve",
                request: "answer-2",
              });
              yield* until(
                () => forge.model(),
                (got) => (got.approved ?? []).includes(KEY),
              );
              expect(approvals(forge)).toEqual([{ sha: second }]);
              expect(yield* host.agentStarts).toHaveLength(2);
            }),
          );
        }),
      ));

    test(`${id}: closing the merge request while it waits finishes the Run, and nothing is posted after`, () =>
      host.runEffect(
        Effect.gen(function* () {
          const { first, forge, entry } = yield* begun(id, [review([F1])]);
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const runId = yield* startedWaiting(entry);
              expect(yield* notesOf(forge)).toHaveLength(1);
              const now = yield* forge.model();
              yield* forge.set({
                ...now,
                mrs: [mr(first, { state: "closed" })],
              });
              const done = yield* until(
                () => host.status(runId),
                (view) => view?.status.status === "complete",
              );
              expect(done?.status.status === "complete" && done.status.value).toBe(
                "mk/collie!7 was closed",
              );
              yield* Effect.sleep("10 minutes");
              expect(yield* notesOf(forge)).toHaveLength(1);
              expect(yield* host.agentStarts).toHaveLength(1);
            }),
          );
        }),
      ));

    test(`${id}: turned off while it waits, the next round asks what to post`, () =>
      host.runEffect(
        Effect.gen(function* () {
          const { first, forge, entry } = yield* begun(id, [review([F1, F2]), review([F1, F2])]);
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const runId = yield* startedWaiting(entry);
              yield* host.settingOn(false);
              yield* pushedOn(forge, first);
              const rows = yield* until(
                () => asked(runId),
                (rows) => rows.length > 0,
              );
              expect(Arr.map(rows, (row) => row.decision)).toEqual(["post-1"]);
              expect(yield* notesOf(forge)).toHaveLength(1);
              expect(yield* host.agentStarts).toHaveLength(2);
              expect(watchMarks(yield* readWatchJournal(host.dir()))).toEqual([
                "started follow-1",
                "completed follow-1",
                "started follow-2",
                "completed follow-2",
              ]);
            }),
          );
        }),
      ));

    test(`${id}: held while it waits, a push brings no note and no round until the hold is let go`, () =>
      host.runEffect(
        Effect.gen(function* () {
          const { first, forge, entry } = yield* begun(id, [
            review([F1]),
            review([{ ...F1, status: "fixed" }]),
          ]);
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const runId = yield* startedWaiting(entry);
              const registry = yield* Registry;
              yield* registry.control({ runId, control: HOLD, set: true });
              const held = yield* host.watchOf(runId, TARGET);
              yield* pushedOn(forge, first);
              yield* Effect.sleep("10 minutes");
              expect(yield* notesOf(forge)).toHaveLength(1);
              expect(yield* host.agentStarts).toHaveLength(1);
              const still = yield* host.watchOf(runId, TARGET);
              expect(still?.observed ?? null).toEqual(held?.observed ?? null);
              expect(still?.woke ?? null).toBeNull();
              yield* registry.control({ runId, control: HOLD, set: false });
              yield* until(
                () => notesOf(forge),
                (notes) => notes.length === 2,
              );
              expect(yield* host.agentStarts).toHaveLength(2);
            }),
          );
        }),
      ));

    test(`${id}: a host killed while it waits, and again after the forge took a note before the Run recorded it, leaves one note a round`, () =>
      host.runEffect(
        Effect.gen(function* () {
          const fixed = review([
            { ...F1, status: "fixed" },
            { ...F2, status: "fixed" },
          ]);
          const { first, forge, entry } = yield* begun(id, [review([F1, F2]), fixed]);
          const runId = yield* host.session(forge, startedWaiting(entry));
          expect(yield* host.agentStarts).toHaveLength(1);

          const accepted = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          let holding = true;
          yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()));
          forge.after((url, init, response) => {
            if (!holding || init?.method !== "POST" || !Str.endsWith("/notes")(url)) {
              return Promise.resolve(response);
            }
            holding = false;
            accepted.resolve();
            return release.promise.then(() => response);
          });
          yield* host.session(
            forge,
            Effect.gen(function* () {
              expect((yield* host.watchOf(runId, TARGET)) !== null).toBe(true);
              yield* host.mergeWatched;
              yield* Effect.sleep("10 minutes");
              expect(yield* host.agentStarts).toHaveLength(1);
              yield* pushedOn(forge, first);
              yield* Effect.promise(() => accepted.promise);
              expect(yield* notesOf(forge)).toHaveLength(2);
            }),
          );
          release.resolve();

          yield* host.session(
            forge,
            Effect.gen(function* () {
              yield* host.mergeWatched;
              yield* until(
                () => asked(runId),
                (rows) => Arr.some(rows, (row) => row.decision === "approve-2"),
              );
              expect(
                Arr.map(
                  yield* notesOf(forge),
                  (note) => Str.split(" at ")(Str.split(note, "\n").at(-1) ?? "")[0],
                ),
              ).toEqual([`<!-- collie:${runId} round 1`, `<!-- collie:${runId} round 2`]);
              expect(yield* host.agentStarts).toHaveLength(2);
            }),
          );
        }),
      ));
  }

  const detailsOfMr7 = (url: string) => Str.endsWith("/merge_requests/7")(decodeURIComponent(url));

  const roundsBegan = () =>
    runLive(
      Effect.map(
        readWatchJournal(host.dir()),
        (events) => Arr.filter(events, (event) => event._tag === "started").length,
      ),
    );

  test("a review saved while the forge is unavailable keeps its completion, so the park names only what is missing", () =>
    host.runEffect(
      Effect.gen(function* () {
        const { first, forge, entry } = yield* begun("review", [
          review([F1]),
          review([{ ...F1, status: "fixed" }]),
        ]);
        forge.after((url, _init, response) =>
          detailsOfMr7(url)
            ? roundsBegan().then((began) =>
                began >= 2
                  ? new Response('{"message":"temporarily unavailable"}', { status: 503 })
                  : response,
              )
            : Promise.resolve(response),
        );
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const runId = yield* startedWaiting(entry);
            yield* until(
              () => notesOf(forge),
              (notes) => notes.length === 1,
            );
            yield* pushedOn(forge, first);
            const parked = yield* until(
              () => host.status(runId),
              (view) => view?.park != null,
            ).pipe(Effect.timeout("10 minutes"));
            expect(parked?.park).toMatchObject({ cause: "forge-unavailable" });
            expect(yield* notesOf(forge)).toHaveLength(1);
            expect(roundMarks(yield* readWatchJournal(host.dir()))).toEqual([
              "started follow-1",
              "completed follow-1",
              "published 1",
              "started follow-2",
              "completed follow-2",
            ]);
          }),
        );
      }),
    ));

  test("a review of the local diff saves its report though no merge request can carry a round", () =>
    host.runEffect(
      Effect.gen(function* () {
        const { forge, entry } = yield* begun("review", [review([F1])]);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const { runId } = yield* host.started(entry, "cli-1", { target: "worktree" });
            yield* host.mergeWatched;
            const done = yield* until(
              () => host.status(runId),
              (view) => view !== null && view.status.status !== "pending",
            ).pipe(Effect.timeout("10 minutes"));
            expect(done?.status.status).toBe("suspended");
            const fs = yield* FileSystem.FileSystem;
            expect(yield* fs.readFileString(`${runDir(host.dir(), runId)}/review.md`)).toContain(
              F1.title,
            );
          }),
        );
      }),
    ));

  test("a merge request closed between its review and the head check fails the Run, its round completed", () =>
    host.runEffect(
      Effect.gen(function* () {
        const { first, forge, entry } = yield* begun("review", [review([F1])]);
        let closing: Promise<void> | null = null;
        forge.before((url) => {
          if (!detailsOfMr7(url)) {
            return Promise.resolve();
          }
          return roundsBegan().then((began) => {
            if (began < 1) {
              return;
            }
            closing ??= runLive(
              Effect.gen(function* () {
                const now = yield* forge.model();
                yield* forge.set({ ...now, mrs: [mr(first, { state: "closed" })] });
              }),
            );
            return closing;
          });
        });
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const { runId } = yield* host.started(entry, "cli-1", { target: TARGET });
            yield* host.mergeWatched;
            const done = yield* until(
              () => host.status(runId),
              (view) => view?.status.status === "complete" || view?.status.status === "failed",
            ).pipe(Effect.timeout("10 minutes"));
            expect(closing).not.toBeNull();
            expect(done?.status.status === "failed" ? done.status.reason : null).toContain(
              "reviewed merge request ended: closed",
            );
            expect(yield* notesOf(forge)).toEqual([]);
            expect(roundMarks(yield* readWatchJournal(host.dir()))).toEqual([
              "started follow-1",
              "completed follow-1",
            ]);
          }),
        );
      }),
    ));

  test("a head that moved before its round pinned it is journaled as one discarded round", () =>
    host.runEffect(
      Effect.gen(function* () {
        const { first, forge, entry } = yield* begun("review", [review([F1])]);
        const moved = yield* pushed("and more");
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const { runId } = yield* host.started(entry, "cli-1", { target: TARGET });
            yield* host.mergeWatched;
            yield* until(
              () => host.watchOf(runId, TARGET),
              (row) => row !== null,
            ).pipe(Effect.timeout("10 minutes"));
            const journal = yield* readWatchJournal(host.dir());
            expect(discardMarks(journal)).toEqual([[first, moved]]);
            expect(roundMarks(journal)).toEqual(["discarded"]);
          }),
        );
      }),
    ));

  test("a shipped Review stopped, abandoned and resumed takes two pushes on the Run it was, undeduplicated", () =>
    host.runEffect(
      Effect.gen(function* () {
        const later = { id: "F2", severity: "major", file: "src/b.ts", title: "close the handle" };
        const third = { id: "F3", severity: "major", file: "src/c.ts", title: "close the loop" };
        const { first, forge, entry } = yield* begun("review", [
          review([F1]),
          review([F1, later]),
          review([F1, later, third]),
        ]);
        yield* host.session(
          forge,
          Effect.gen(function* () {
            const registry = yield* Registry;
            const { runId } = yield* host.started(entry, "cli-1", { target: TARGET });
            yield* host.mergeWatched;
            yield* until(
              () => notesOf(forge),
              (notes) => notes.length === 1,
            );
            yield* registry.control({ runId, control: STOP, set: true });
            // WARNING: a stop lands when the Run suspends; a resume before then finds it still running.
            yield* until(
              () => host.status(runId),
              (view) => view?.status.status === "suspended",
            );
            yield* recordDisposition(runDir(host.dir(), runId), {
              at: "2026-11-26T10:22:28Z",
              by: "cli:recovery",
              kind: "abandoned",
              ref: "",
              note: null,
            });
            const door = yield* host.door;
            const resumed = yield* door.resume({ runId, request: "resume-1" });
            expect(resumed.applied).toBe(true);
            expect(yield* host.watchOf(runId, TARGET)).not.toBeNull();

            const second = yield* pushedOn(forge, first);
            yield* until(
              () => notesOf(forge),
              (notes) => notes.length === 2,
            );
            const more = yield* pushedOn(forge, second);
            yield* until(
              () => notesOf(forge),
              (notes) => notes.length === 3,
            );

            const journal = yield* readWatchJournal(host.dir());
            const woken = Arr.filter(
              journal,
              (event): event is Extract<WatchEvent, { _tag: "woke" }> => event._tag === "woke",
            );
            expect(Arr.map(woken, (event) => [event.run, event.head])).toEqual([
              [runId, second],
              [runId, more],
            ]);
            expect(watchMarks(journal)).toEqual([
              "started follow-1",
              "completed follow-1",
              "started follow-2",
              "completed follow-2",
              "started follow-3",
              "completed follow-3",
            ]);
            expect(
              Arr.map(
                yield* readDispositions(runDir(host.dir(), runId)).pipe(
                  Effect.orElseSucceed(() => []),
                ),
                (line) => line.kind,
              ),
            ).toContain("abandoned");
            expect(signatures(yield* notesOf(forge))).toEqual([
              `<!-- collie:${runId} round 1 at ${first} by mk -->`,
              `<!-- collie:${runId} round 2 at ${second} by mk -->`,
              `<!-- collie:${runId} round 3 at ${more} by mk -->`,
            ]);
            const launches = Arr.map(
              Arr.filter(yield* rig.calls(), (call) => call.cmd === "terminal.run"),
              (call) => {
                const labels = call.params?.labels;
                return isJsonObject(labels) && isString(labels.run) && isString(labels.operation)
                  ? [labels.run, labels.operation]
                  : undefined;
              },
            );
            expect(launches).toEqual([
              [runId, "review-1"],
              [runId, "review-2-1"],
              [runId, "review-3-1"],
            ]);
          }),
        );
      }),
    ));
};
