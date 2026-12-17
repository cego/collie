import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { Rig } from "./support/recorder";
import { runEffect as runLive } from "./support/effect";
import { exec } from "./support/command";
import type { FakeMr, ForgeModel } from "./support/forge";
import { ROOT, watching } from "./support/watching";
import { Registry } from "../src/engine";
import { HostRefused } from "../src/board-model";
import {
  append as appendNews,
  newsPath,
  read as readNews,
  supersede as supersedeNews,
} from "../src/news";
import { intakeOwner } from "../src/review-requests";
import type { IntakeAnswer } from "../src/review-requests";
import { machineHerd } from "../src/steering";
import { stringifyJson } from "../src/json";

const alpha = { installation: "z", host: "alpha.example" };
const zulu = { installation: "a", host: "Zulu" };
const east = { installation: "e", host: "vm.east.example" };
const west = { installation: "d", host: "vm.west.example" };

test("with no Machine named, or one no Machine is called, the first by host name takes review requests", () => {
  expect(intakeOwner("", [zulu, alpha])).toEqual(alpha);
  expect(intakeOwner("nobody", [alpha, zulu])).toEqual(alpha);
});

test("a named Machine is found by its host name or its first label, the full name first", () => {
  expect(intakeOwner("ZULU.cegohost.dk", [alpha, zulu])).toEqual(zulu);
  expect(intakeOwner("vm", [west, east, alpha])).toEqual(east);
  expect(intakeOwner("vm.west.example", [east, west])).toEqual(west);
});

const PROJECT = "gitlab.cego.dk/mk/collie";
const KEY = `${PROJECT}!7`;
const MR_REF = "refs/merge-requests/7/head";

let rig: Rig;
let host: ReturnType<typeof watching>;

describe("review intake on paired Machines", () => {
  beforeEach(() =>
    runLive(
      Effect.gen(function* () {
        rig = yield* Rig.make();
        host = watching(rig);
        yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
        );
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

  const placed = (at: Rig) =>
    Effect.gen(function* () {
      yield* git(["remote", "add", "upstream", `https://${PROJECT}.git`], at.projectDir);
      yield* git(
        ["config", `url.${rig.root}/origin.git.insteadOf`, `https://${PROJECT}.git`],
        at.projectDir,
      );
    });

  const pushedRequest = Effect.gen(function* () {
    yield* git(["init", "-q", "--bare", `${rig.root}/origin.git`], rig.root);
    yield* git(["init", "-q", "-b", "main"]);
    yield* git(["remote", "add", "origin", `${rig.root}/origin.git`]);
    yield* placed(rig);
    yield* git(["commit", "-q", "--allow-empty", "-m", "start"]);
    yield* git(["push", "-q", "origin", "main"]);
    yield* git(["commit", "-q", "--allow-empty", "-m", "review this"]);
    yield* git(["push", "-q", "--force", "origin", `HEAD:${MR_REF}`]);
    return Str.trim((yield* git(["rev-parse", "HEAD"])).stdout);
  });

  const configured = (at: Rig) =>
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) =>
        fs.writeFileString(
          `${at.userDir}/config.json`,
          stringifyJson({
            review: { follow_through: true, intake_machine: "vm-mk" },
            projects: { root: at.root },
            gitlab_host: "gitlab.cego.dk",
          }),
        ),
      ),
      Effect.orDie,
    );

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

  const requesting: (head: string) => ForgeModel = (head) => ({
    installed: true,
    loggedIn: ["gitlab.cego.dk"],
    login: "mk",
    mrs: [mr(head, { reviewers: ["mk"], title: "Guard the input" })],
  });

  const review = {
    verdict: "findings",
    summary: "It guards the input.",
    findings: [{ id: "F1", severity: "major", file: "src/a.ts", title: "guard the input" }],
    dropped: [],
    fixed: [],
  };

  const loaded = Registry.pipe(
    Effect.flatMap((registry) => registry.load(`${ROOT}workflows/review.workflow.ts`)),
    Effect.orDie,
  );

  const runsHere = Registry.pipe(Effect.flatMap((registry) => registry.scoped({ _tag: "live" })));
  const targets = Effect.map(runsHere, (views) => Arr.map(views, (view) => view.input));

  const listings = (forge: { readonly requests: () => ReadonlyArray<{ readonly url: string }> }) =>
    Arr.filter(forge.requests(), (one) => Str.includes("reviewer_username=mk")(one.url));

  const vm = { installation: "b", host: "vm-mk.cegohost.dk" };
  const laptop = { installation: "a", host: "mk-laptop" };
  const peer = (installation: string, name: string, state: "live" | "away" = "live") => ({
    installation,
    name,
    state,
  });

  test("two paired Machines given one review request start one review, on the intake Machine", () =>
    host.runEffect(
      Effect.gen(function* () {
        const head = yield* pushedRequest;
        yield* configured(rig);
        const other = yield* Rig.scoped();
        yield* git(["clone", "-q", `${rig.root}/origin.git`, other.projectDir], rig.root);
        yield* placed(other);
        yield* configured(other);
        const laptopHost = watching(other);
        yield* rig.queueOutputs([review]);
        const laptopForge = yield* laptopHost.gitlab(requesting(head));
        yield* laptopHost.session(
          laptopForge,
          Effect.gen(function* () {
            yield* loaded;
            yield* laptopHost.reviewRound({
              me: laptop,
              peers: Effect.succeed([peer("b", "vm")]),
              ask: () => Effect.succeed({ claimed: false, host: vm.host }),
            });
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
              ask: () => Effect.succeed({ claimed: false, host: laptop.host }),
            });
            yield* round;
            yield* round;
            expect(yield* targets).toEqual([{ target: `mr:${KEY}` }]);
          }),
        );
      }),
    ));

  test("the intake Machine starts nothing a live peer has claimed or cannot answer for, and asks again next round", () =>
    host.runEffect(
      Effect.gen(function* () {
        const head = yield* pushedRequest;
        yield* configured(rig);
        yield* rig.queueOutputs([review]);
        let answer: (claim: string) => Effect.Effect<IntakeAnswer, HostRefused> = (claim) =>
          claim === ""
            ? Effect.succeed({ claimed: false, host: laptop.host })
            : Effect.fail(new HostRefused({ reason: "unreachable" }));
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            const round = host.reviewRound({
              me: vm,
              peers: Effect.succeed([peer("a", "laptop")]),
              ask: (_, claim) => answer(claim),
            });
            yield* round;
            answer = (claim) => Effect.succeed({ claimed: claim !== "", host: laptop.host });
            yield* round;
            expect(yield* runsHere).toEqual([]);
            answer = () => Effect.succeed({ claimed: false, host: laptop.host });
            yield* round;
            expect(yield* targets).toEqual([{ target: `mr:${KEY}` }]);
          }),
        );
      }),
    ));

  test("while the intake Machine is away another names each waiting request once and starts nothing", () =>
    host.runEffect(
      Effect.gen(function* () {
        const head = yield* pushedRequest;
        yield* configured(rig);
        yield* host.session(
          yield* host.gitlab(requesting(head)),
          Effect.gen(function* () {
            yield* loaded;
            const news = yield* newsPath(host.dir(), yield* machineHerd(host.env()));
            const notices = Effect.map(readNews(news), (lines) =>
              Arr.filterMap(lines, (line) =>
                line.kind === "item" && line.text !== "filler"
                  ? Result.succeed(line.text)
                  : Result.failVoid,
              ),
            );
            const away = host.reviewRound({
              me: laptop,
              peers: Effect.succeed([peer("b", "vm-mk", "away")]),
              ask: () => Effect.die("an away Machine is not asked"),
            });
            yield* away;
            yield* away;
            const said = yield* notices;
            expect(said).toHaveLength(1);
            expect(said[0]).toContain("merge_requests/7");
            expect(said[0]).toContain("vm-mk takes your GitLab review requests and is away");
            const initial = yield* readNews(news);
            const firstKey = Arr.findFirst(
              initial,
              (line) => line.kind === "item" && line.text !== "filler",
            );
            for (const n of Arr.range(1, 201)) {
              yield* appendNews(news, { key: `filler:${n}`, run: "", text: "filler" });
            }
            yield* away;
            expect(yield* notices).toHaveLength(1);
            if (firstKey._tag === "Some") {
              yield* supersedeNews(news, (item) => item.key !== firstKey.value.key);
            }
            yield* appendNews(news, { key: "filler:202", run: "", text: "filler" });
            yield* away;
            expect(yield* notices).toEqual([]);
            expect(yield* runsHere).toEqual([]);
          }),
        );
      }),
    ));
});
