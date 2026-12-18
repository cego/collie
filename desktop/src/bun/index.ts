import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { homedir, hostname, tmpdir } from "node:os";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import {
  Clock,
  Config,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  PubSub,
  Queue,
  Result,
  Schedule,
  Schema,
  Scope,
  Stream,
  SubscriptionRef,
  flow,
} from "effect";
import { CommandLine } from "effect/process";
import type * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import NativeShell, { BrowserView, BrowserWindow, Utils, Updater } from "../../core/platform";
import { heldUntilListened, servedOver } from "../shared/channel";
import type { Channel, ToMain, ToView } from "../shared/channel";
import type { Skippable } from "../shared/flock";
import {
  ActionFailed,
  applyItem,
  chatBoards,
  CREDENTIALS,
  DesktopRpcs,
  EMPTY_FLOCK,
  machineRows,
} from "../shared/flock";
import type {
  Credentials,
  DesktopSettingsChange,
  FlockItem,
  KnownMachine,
  MachineLinked,
  MachineSynced,
  MachineOwnRead,
  OnboardRun,
  OnboardStep,
} from "../shared/flock";
import { RELEASE_PUBLIC_KEY } from "../../../src/signing";
import { pruneDesktop, sweepSshControls } from "../../../src/desktop";
import { PeerView } from "../../../src/peers-model";
import { appWindowFor } from "./browser";
import { applicationMenu } from "./menu";
import { clipboardPaths } from "../shared/attachments";
import { readAttachment, stageAttachment, stagePath } from "./attachments";
import { placeStaged } from "./carried";
import { actionsLog, reasonOf } from "./sent";
import { setUp, setupInventory, setupOffer, thisComputer } from "./standing-setup";
import { openFlockChat, refusal, untilStarted } from "./chat";
import type { FlockConversation } from "./chat";
import { openDrafts } from "./drafts";
import { taskFocus, taskWorkdir } from "./task-chat";
import { scopeKey } from "../shared/chat-view";
import type { ChatScope } from "../shared/chat-view";
import { claudeCode, claudeModels } from "./claude";
import { claudeDriver } from "./claude-driver";
import { antigravityDriver, readAntigravityModels } from "./antigravity-driver";
import { opencodeDriver, readOpencodeModels } from "./opencode-driver";
import { loopbackTools } from "./chat-endpoint";
import { piDriver } from "./pi-driver";
import { codexDriver, readCodexModels } from "./codex-driver";
import { readUserMcpServers } from "./session";
import { CHILD_CWD, childEnv, localShell, takeLoginEnv, which } from "./login-env";
import { chatDoor, heldChats, projectChatsHeard } from "./flock-tools";
import type { ChatMachine } from "./flock-tools";
import { carryIntoFlock, heldSettings } from "./settings";
import type { Offers } from "./settings";
import { offerOf, offersOf, opensOn, readPiConfig, retelling } from "./chat-choices";
import { harnessLists, listedIn } from "./harness-lists";
import type { ListedModel } from "./claude-models";
import { readPiModels } from "./pi-models";
import { followWindow, zoomWindow } from "./scale";
import type { Drawn } from "../shared/scale";
import {
  definitionsSync,
  flockSync,
  readFlockDefinitions,
  writeFlockDefinitions,
  writeFlockSettings,
} from "./flock-settings";
import {
  DEFAULT_CHAT_HARNESS,
  editSetting,
  NO_FLOCK_SETTINGS,
  standingDirectionOf,
} from "../shared/flock-settings";
import type { FlockSettings } from "../shared/flock-settings";
import { nowIso } from "../../../src/time";
import { changedLine } from "../../../src/schedule-model";
import { scheduleChangeOf } from "../shared/schedules";
import { SettingValue, settingText } from "../../../src/settings";
import { isString } from "../../../src/schema";
import { keepOwn } from "../shared/machine-own";
import {
  actOn,
  DoorMap,
  doorTo,
  focusOn,
  taskChatOver,
  taskStartOver,
  createTaskOver,
  offersOn,
  cardDetailOn,
  usageOn,
  fallbacksOn,
  launchesOn,
  cataloguesOn,
  machineOwnOn,
  schedulesOn,
  guidanceOn,
  cleanupOn,
  sweepOn,
  changeScheduleOn,
  moveScheduleOn,
  runFileOn,
  changeDiffOn,
  changeThreadsOn,
  changeThreadWriteOn,
  artefactsOn,
  artefactReadOn,
  runOwnerOn,
  searchMachines,
  artefactSeenOn,
  artefactRegisterOn,
  artefactImportOn,
  definitionsIn,
  workflowsIn,
  taskContextOn,
  taskRunsOn,
  taskRunEvidenceIn,
  taskChangesOn,
  finishedTasksOn,
  projectAboutOn,
  checkoutsOn,
  projectSourcesOn,
  projectRepositoriesOn,
  managerOn,
  projectHandoverOn,
  projectBacklogOn,
  sharedBranchesOn,
  capabilitiesOn,
  endChildren,
  flockStream,
  forgetMachine,
  localRoute,
  linkRoute,
  openedOnce,
  pairedMachines,
  remoteRoute,
  rosterFollowed,
  rosterOf,
  staleRouted,
  syncNow,
} from "./machine";
import type { Doors, HerdrMachine, ShellRoute, RouteChange } from "./machine";
import { recordKeeper } from "./records";
import { givenCredentials } from "./given";
import { slackUserSession } from "./slack-user";
import { connectionsOn, githubLogin, readBack, reuseGitlab } from "./connection-reuse";
import { ksshLogin } from "./kssh";
import { flockInSyncSaid, inSync } from "../shared/in-sync";
import { inTerminal, launched, terminalRpcs } from "./terminal";
import {
  addedOnceTested,
  addToCore,
  doctorOn,
  NOT_STARTED,
  onboardThrough,
  onboardingSkips,
  RELEASES,
  sshHosts,
} from "./onboarding";
import {
  claudeLoginThrough,
  GITLAB,
  giveHelle,
  giveLinear,
  giveToken,
  giveGithub,
  giveSlackGrantToHost,
  gitlabToken,
  helleOwner,
  linearOwner,
  oneLine,
  credentialsFile,
  secretsFor,
  SLACK_APP,
  SLACK_WEB,
} from "./credentials";
import { isHostName, tokenPage } from "../../../src/gitlab-token";
import { HELLE_URL } from "../../../src/helle-url";
import { LINEAR_URL } from "../../../src/linear";
import { platformLayer } from "../../../src/platform";
import { bundleUpdater } from "./bundle-updater";
import {
  dropBoardsOf,
  dropOnboarding,
  dropOwn,
  saveOnboarding,
  savedBoards,
  savedOnboardings,
  saveOwn,
  savedOwn,
  saving,
} from "./saved";
import { applyAtLaunch, restartToUpdate, updatesOf } from "./updates";
import manifest from "../../../package.json";
import { timingLine } from "../shared/record";

const windowOn = (url: string, title: string, frame: BrowserWindow["frame"]) => {
  // WARNING: the view loads while Desktop starts, so its frames wait in this inbox.
  const inbox = heldUntilListened<ToMain>();
  const rpc = BrowserView.defineRPC({
    maxRequestTime: 10_000,
    handlers: {
      requests: {},
      messages: {
        // WARNING: only the view sends on this channel, and the view sends nothing but `ToMain`.
        frame: (frame) => inbox.receive(frame as ToMain),
      },
    },
  });
  // WARNING: macOS bundles no CEF, so its windows render with the system's WebKit.
  const window = new BrowserWindow({ title, url, renderer: "cef", frame, rpc });
  // WARNING: the view holds the Bun bridge, so nothing may navigate off it; Linux CEF ignores this as a window option.
  window.webview.setNavigationRules(["^*", url, "about:srcdoc"]);
  const channel: Channel<ToView, ToMain> = {
    send: (frame) => window.webview.rpc?.send.frame(frame),
    listen: inbox.listen,
  };
  return { window, channel };
};

const VIEW = "views://mainview/index.html";

const Collie = (shell: ReadonlyArray<string>) =>
  Config.schema(Schema.fromJsonString(Schema.Array(Schema.String)), "COLLIE_DESKTOP_COLLIE").pipe(
    Config.orElse(() => Config.succeed([...shell, 'exec collie "$@"', "collie"])),
  );

const OPENER = process.platform === "darwin" ? "open" : "xdg-open";

const openUrl = (url: string) =>
  Effect.sync(() => {
    if (which(OPENER) === null) {
      return Utils.openExternal(url);
    }
    Bun.spawn([OPENER, url], {
      env: childEnv(),
      cwd: CHILD_CWD,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
  });

const openSlack = Effect.gen(function* () {
  if (which(OPENER) === null) {
    return yield* openUrl(SLACK_WEB);
  }
  // WARNING: never killed; still running means the app took the link.
  const child = Bun.spawn([OPENER, SLACK_APP], {
    env: childEnv(),
    cwd: CHILD_CWD,
    stdio: ["ignore", "ignore", "ignore"],
  });
  const code = yield* Effect.promise(() => child.exited).pipe(Effect.timeoutOption("5 seconds"));
  if (Option.isSome(code) && code.value !== 0) {
    yield* openUrl(SLACK_WEB);
  }
});

// WARNING: COLLIE_DESKTOP_STATE_HOME moves only Desktop's own state; what it starts keeps XDG_STATE_HOME.
const StateDir = Config.String("COLLIE_DESKTOP_STATE_HOME").pipe(
  Config.orElse(() => Config.String("XDG_STATE_HOME")),
  Config.orElse(() => Config.String("HOME").pipe(Config.map((home) => `${home}/.local/state`))),
);

const main = Effect.gen(function* () {
  // WARNING: before anything is spawned, so every child starts with the shell's PATH and variables.
  const tookLoginEnv = yield* takeLoginEnv;
  const updater = yield* bundleUpdater(Updater);
  yield* applyAtLaunch(updater).pipe(
    Effect.catch((reason) => Effect.logWarning(`Desktop update not installed: ${reason}`)),
  );
  // WARNING: opened only after a readied update had its chance to install, so none closes again.
  const board = windowOn(VIEW, "Collie", { width: 1200, height: 800, x: 120, y: 80 });
  const updates = yield* updatesOf(updater, manifest.version);
  const local = hostname();
  const shell = yield* localShell(tookLoginEnv);
  const collie = yield* Collie(shell);
  const releases = yield* Config.String("COLLIE_DESKTOP_RELEASES").pipe(
    Config.withDefault(RELEASES),
  );
  // WARNING: a Desktop from a checkout may trust another key; a release never.
  const key =
    (yield* updater.channel) === "stable"
      ? RELEASE_PUBLIC_KEY
      : yield* Config.String("COLLIE_DESKTOP_RELEASE_KEY").pipe(
          Config.withDefault(RELEASE_PUBLIC_KEY),
        );
  const own = (yield* Path.Path).join(yield* StateDir, "collie-desktop");
  // WARNING: started on this bundle, so every other staged update was applied or passed over.
  yield* pruneDesktop({
    root: Utils.paths.userData,
    state: own,
    hash: yield* updater.hash,
    version: manifest.version,
  }).pipe(Effect.ignore({ log: "Warn" }));
  const logged = yield* actionsLog(own);
  const doors = new DoorMap<Doors>();
  const readDoors = new Map<string, Doors>();
  const records = yield* recordKeeper(doors);
  const fromMachine = (harness: string, own: Effect.Effect<ReadonlyArray<ListedModel>, string>) =>
    Effect.suspend(() => {
      const local = Option.getOrUndefined(
        Arr.findFirst([...doors.values()], (door) => door.machine.profile === "local"),
      );
      if (local === undefined) {
        return own;
      }
      return local.desktop.models().pipe(
        Effect.map((catalogues) => listedIn(catalogues, harness)),
        Effect.catchCause(() => Effect.succeed(null)),
        Effect.flatMap((read) => (read === null ? own : Effect.fromResult(read))),
      );
    });
  const lists = yield* harnessLists({
    claude: fromMachine(
      "claude",
      Effect.suspend(() => claudeModels(SubscriptionRef.getUnsafe(flockSettings), own)),
    ),
    codex: fromMachine(
      "codex",
      Effect.suspend(() => readCodexModels(own)),
    ),
    pi: fromMachine(
      "pi",
      Effect.suspend(() => readPiModels(SubscriptionRef.getUnsafe(flockSettings), own)),
    ),
    antigravity: fromMachine(
      "antigravity",
      Effect.suspend(() => readAntigravityModels(own)),
    ),
    opencode: fromMachine(
      "opencode",
      Effect.suspend(() => readOpencodeModels(own)),
    ),
  });
  // WARNING: before Desktop's own settings are held, so a save does not write back what was carried.
  const loadedFlock = yield* carryIntoFlock(own, yield* nowIso).pipe(Effect.result);
  const flockReadable = Result.isSuccess(loadedFlock);
  const unreadableFlock = new ActionFailed({
    reason: "Not set: the Flock's settings could not be read",
  });
  const saved = Result.isSuccess(loadedFlock) ? loadedFlock.success : NO_FLOCK_SETTINGS;
  const desktop = yield* heldSettings(
    own,
    () => {
      const returned: FlockSettings = SubscriptionRef.getUnsafe(flockSettings);
      return returned;
    },
    (now) => {
      const returned: Effect.Effect<Offers, never, FileSystem.FileSystem | Path.Path> = offersOf(
        now,
        SubscriptionRef.getUnsafe(flockSettings),
        readPiConfig(own),
        lists,
      );
      return returned;
    },
  );
  const settings = desktop.now;
  const timed = (mark: { readonly name: string; readonly at: number; readonly card: string }) => {
    const line = timingLine(settings(), mark);
    return line === null
      ? Effect.void
      : Effect.flatMap(FileSystem.FileSystem, (fs) =>
          fs.writeFileString(`${own}/record-timing.log`, line, { flag: "a" }),
        ).pipe(Effect.ignore);
  };
  // oxlint-disable-next-line no-restricted-globals -- When this process started, as the view's marks count time.
  yield* timed({ name: "launch", at: performance.timeOrigin, card: "" });
  const ownGitlabHost = settings().gitlabHost;
  const seeded =
    ownGitlabHost === undefined || saved.settings.gitlab_host !== undefined
      ? saved
      : editSetting(saved, "gitlab_host", ownGitlabHost, yield* nowIso);
  const flockSettings = yield* SubscriptionRef.make("refused" in seeded ? saved : seeded);
  const flockDefinitions = yield* SubscriptionRef.make(yield* readFlockDefinitions(own));
  const defaultGitlab = yield* Config.String("COLLIE_DESKTOP_GITLAB").pipe(
    Config.withDefault(GITLAB),
  );
  const gitlab = () => {
    const host = SubscriptionRef.getUnsafe(flockSettings).settings.gitlab_host?.value;
    return isString(host) && isHostName(host) ? `https://${host}` : defaultGitlab;
  };
  const gitlabHost = () => new URL(gitlab()).host;
  const gitlabPages = () => ({ host: gitlabHost(), tokenPage: tokenPage(gitlabHost()) });
  const helle = yield* Config.String("COLLIE_HELLE_URL").pipe(Config.withDefault(HELLE_URL));
  const linear = yield* Config.String("COLLIE_LINEAR_URL").pipe(Config.withDefault(LINEAR_URL));
  const config =
    (yield* Config.String("XDG_CONFIG_HOME").pipe(Config.withDefault(""))) ||
    `${homedir()}/.config`;
  const keyring = credentialsFile(`${config}/collie-desktop`);
  const blank: Credentials = { gitlab: null, helle: false, linear: false, ...gitlabPages() };
  // WARNING: its expiry is GitLab's to say, so a token renewed elsewhere is not warned of.
  const held = Effect.gen(function* () {
    const token = yield* keyring.lookup("gitlab-token");
    const expires =
      token === null
        ? null
        : yield* gitlabToken(gitlab(), token).pipe(
            Effect.map((said) => said.expires),
            Effect.orElseSucceed(() => null),
          );
    const returned: Credentials = {
      ...blank,
      ...gitlabPages(),
      gitlab: token === null ? null : { expires },
      helle: (yield* keyring.lookup("helle-token")) !== null,
      linear: (yield* keyring.lookup("linear-key")) !== null,
    };
    return returned;
  });
  const credentials = yield* SubscriptionRef.make(blank);
  // WARNING: read beside the start, not before it: frames the view sends before the RPCs are served are lost.
  yield* held.pipe(
    Effect.flatMap((read) =>
      SubscriptionRef.update(credentials, (now) => (now === blank ? read : now)),
    ),
    Effect.ignore({ log: "Warn" }),
    Effect.forkScoped,
  );
  // WARNING: an older Desktop that was killed left its own SSH masters behind.
  yield* sweepSshControls(tmpdir(), childEnv()).pipe(Effect.ignore);
  const changes = yield* PubSub.unbounded<RouteChange>();
  const news = yield* PubSub.unbounded<FlockItem>();
  const routes = new Map<string, { route: ShellRoute; scope?: Scope.Closeable }>();
  routes.set("local", { route: localRoute(collie, local, shell) });
  // WARNING: a Machine a human removed is not routed again from a list read before the removal.
  const dropped = new Set<string>();
  const opening = new Map<string, Deferred.Deferred<ShellRoute>>();
  const once = openedOnce(opening);
  const openRoute = (machine: HerdrMachine) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const peer = Option.getOrUndefined(
        Arr.findFirst(yield* pairedMachines(collie), (one) => one.name === machine.label),
      );
      const ssh = yield* remoteRoute(
        "ssh",
        collie,
        machine,
        local,
        peer !== undefined,
        peer === undefined,
      ).pipe(Scope.provide(scope));
      const route = linkRoute(
        collie,
        { name: machine.label },
        ssh,
        local,
        childEnv(),
        peer !== undefined,
      );
      // WARNING: a removal can land while the pairing read is out, so a removed Machine is not routed again.
      if (dropped.has(machine.id)) {
        yield* Scope.close(scope, Exit.void);
        return route;
      }
      routes.set(route.machine.profile, { route, scope });
      yield* PubSub.publish(changes, { _tag: "Add", route });
      return route;
    });
  const open = (machine: HerdrMachine) =>
    once(
      machine.id,
      () => routes.get(machine.id)?.route,
      () => openRoute(machine),
    );
  const roster = rosterOf(collie).pipe(Effect.map((said) => said.roster));
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      routes.values(),
      ({ scope }) => (scope ? Scope.close(scope, Exit.void) : Effect.void),
      {
        discard: true,
      },
    ),
  );
  // WARNING: core may start after Desktop, so the roster is followed from the start rather than read once.
  yield* rosterFollowed(
    roster,
    Effect.sync(() => ({ profiles: [...routes.keys()], dropped: [...dropped] })),
    pairedMachines(collie).pipe(Effect.map((pairs) => Arr.map(pairs, (one) => one.name))),
    open,
  ).pipe(
    Stream.runForEach((item) => PubSub.publish(news, item)),
    Effect.forkScoped,
  );
  const links = new Map<string, MachineLinked>();
  const asListed = flow(Schema.encodeResult(Schema.fromJsonString(PeerView)), Result.getOrThrow);
  yield* pairedMachines(collie).pipe(
    Effect.flatMap((listed) =>
      Effect.forEach(
        routes.values(),
        ({ route: { machine } }) => {
          const link = Option.getOrUndefined(
            Arr.findFirst(listed, (one) => one.name === machine.name),
          );
          const was = links.get(machine.profile)?.link;
          if (link === undefined || (was !== undefined && asListed(was) === asListed(link))) {
            return Effect.void;
          }
          const item = { _tag: "Linked", machine, link } as const;
          links.set(machine.profile, item);
          return PubSub.publish(news, item);
        },
        { discard: true },
      ),
    ),
    Effect.repeat(Schedule.spaced("15 seconds")),
    Effect.forkScoped,
  );
  const flockValue = (key: string) => SubscriptionRef.getUnsafe(flockSettings).settings[key]?.value;
  const editFlockSettings = (
    changes: ReadonlyArray<{ readonly key: string; readonly value: string }>,
  ) =>
    Effect.gen(function* () {
      if (!flockReadable) {
        return yield* unreadableFlock;
      }
      return yield* settingsSync.edit(changes, yield* nowIso);
    });
  const editFlock = (key: string, typed: string) => editFlockSettings([{ key, value: typed }]);
  const readableFlock = Effect.suspend(() => (flockReadable ? Effect.void : unreadableFlock));
  const boards = `${Utils.paths.userData}/machines`;
  const ownDirectory = `${Utils.paths.userData}/machine-own`;
  const ownReadings = new Map(
    Arr.map(yield* savedOwn(ownDirectory), (read) => [read.machine.profile, read]),
  );
  const readOwn = (door: Doors) =>
    machineOwnOn(door.machine, door.desktop).pipe(
      Effect.flatMap((read) =>
        Effect.gen(function* () {
          const kept: MachineOwnRead = {
            ...read,
            reading: keepOwn(read.reading, ownReadings.get(read.machine.profile)?.reading),
          };
          ownReadings.set(read.machine.profile, kept);
          yield* saveOwn(ownDirectory, kept).pipe(Effect.provide(BunServices.layer));
          yield* PubSub.publish(news, kept);
        }),
      ),
    );
  const onboardings = `${Utils.paths.userData}/onboarding`;
  const runners = `${Utils.paths.userData}/runners`;
  const scope = yield* Effect.scope;
  const drawn = yield* SubscriptionRef.make<Drawn | null>(null);
  const zoomAgain = new Set<Effect.Effect<void>>();
  const zoomed = (
    window: BrowserWindow,
    title: string,
    told: (drawn: Drawn) => Effect.Effect<void> = () => Effect.void,
  ) =>
    Effect.gen(function* () {
      const { again, asked } = yield* followWindow(window);
      zoomAgain.add(again);
      const closed = Deferred.makeUnsafe<void>();
      window.on("close", () => Deferred.doneUnsafe(closed, Effect.void));
      yield* asked.pipe(
        Stream.runForEach(() =>
          Effect.flatMap(zoomWindow(window, title, settings().zoom ?? 1), told),
        ),
        Effect.raceFirst(Deferred.await(closed)),
        Effect.ensuring(Effect.sync(() => zoomAgain.delete(again))),
        Effect.forkIn(scope),
      );
    });
  yield* zoomed(board.window, "Collie", (now) => SubscriptionRef.set(drawn, now));
  const uuid = (yield* SecureRandom.SecureRandom).uuidV4();
  const synced = new Map<string, MachineSynced>();
  const settingsOf = (door: Doors) => ({
    name: door.machine.name,
    door: {
      ...door.desktop,
      settings: door.desktop.settings(),
      sharedDefinitions: door.desktop.sharedDefinitions(),
    },
    machine: door.machine,
  });
  // WARNING: a Machine out of reach, or on a collie without the operation, is synced when it next connects.
  const toldSynced =
    (part: MachineSynced["part"]) =>
    ({ machine }: { readonly machine: KnownMachine }, failed: string | null) =>
      Effect.suspend(() => {
        const item = { _tag: "Synced", part, machine, failed } as const;
        synced.set(`${part}:${machine.profile}`, item);
        return PubSub.publish(news, item);
      }).pipe(Effect.asVoid);
  const settingsSync = yield* flockSync({
    flock: flockSettings,
    machines: () => Arr.map([...doors.values()], settingsOf),
    save: (flock) => writeFlockSettings(own, flock).pipe(Effect.provide(BunServices.layer)),
    request: uuid,
    told: toldSynced("settings"),
  });
  const syncOn = (machine: ReturnType<typeof settingsOf>) =>
    flockReadable ? settingsSync.syncOn(machine) : Effect.succeed(unreadableFlock.reason);
  const syncEvery = () => (flockReadable ? settingsSync.syncEvery() : Effect.void);
  const definitions = yield* definitionsSync({
    flock: flockDefinitions,
    machines: () => Arr.map([...doors.values()], settingsOf),
    save: (flock) => writeFlockDefinitions(own, flock).pipe(Effect.provide(BunServices.layer)),
    request: uuid,
    told: toldSynced("definitions"),
  });
  const firstFailure = (each: ReadonlyArray<{ readonly failed: string | null }>) =>
    each[0]?.failed ?? null;
  const doorForProfile = (profile: string) => {
    const found = Option.getOrUndefined(
      Arr.findFirst([...doors.values()], (one) => one.machine.profile === profile),
    );
    return found === undefined
      ? undefined
      : {
          slackGrant: found.desktop.slackGrant(),
          setSlackGrant: found.desktop.setSlackGrant,
        };
  };
  const given = yield* givenCredentials({
    dir: own,
    keyring,
    give: {
      gitlab: (route, text) => Effect.map(giveToken([route], gitlabHost(), text), firstFailure),
      helle: (route, text) => Effect.map(giveHelle([route], helle, text), firstFailure),
      linear: (route, text) => Effect.map(giveLinear([route], linear, text), firstFailure),
      slack: (route, text) =>
        giveSlackGrantToHost(route, text, doorForProfile(route.machine.profile), uuid),
    },
    tell: (item) => PubSub.publish(news, item).pipe(Effect.asVoid),
    skipped: (profile) =>
      savedOnboardings(onboardings).pipe(
        Effect.map(
          (all) =>
            Option.getOrUndefined(
              Option.map(
                Option.fromNullishOr(
                  Option.getOrUndefined(
                    Arr.findFirst(all, (saved) => saved.machine.profile === profile),
                  ),
                ),
                (present) =>
                  Arr.map(
                    Arr.filter(present.run.steps, ({ status }) => status === "skipped"),
                    ({ step }) => step,
                  ),
              ),
            ) ?? [],
        ),
        Effect.provide(BunServices.layer),
      ),
  });

  const onboarding = new Map<string, { job: string; fiber?: Fiber.Fiber<unknown, unknown> }>();
  const tell = (job: string, machine: KnownMachine) => (run: OnboardRun) =>
    PubSub.publish(news, { _tag: "Onboarding", job, machine, run }).pipe(Effect.asVoid);
  const doctored = (route: ShellRoute) =>
    doctorOn(route, gitlabHost()).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (run) =>
            PubSub.publish(news, { _tag: "Doctored", machine: route.machine, run }).pipe(
              Effect.asVoid,
            ),
        }),
      ),
    );
  const ended = (job: string, profile: string) =>
    Effect.sync(() => {
      if (onboarding.get(profile)?.job === job) {
        onboarding.delete(profile);
      }
    });
  const recorded = (job: string, profile: string) => (fiber: Fiber.Fiber<unknown, unknown>) =>
    Effect.sync(() => {
      if (onboarding.get(profile)?.job === job) {
        onboarding.set(profile, { job, fiber });
      }
    });
  const addedToCore = (job: string, machine: KnownMachine, run: OnboardRun, target: string) =>
    Effect.gen(function* () {
      const title = `Added to core as ${machine.name}`;
      const added = yield* addToCore(collie, machine.name, target).pipe(Effect.result);
      const step: OnboardStep = Result.isSuccess(added)
        ? {
            step: "core",
            title,
            status: "done",
            detail: "core rides this computer's SSH connection",
          }
        : { step: "core", title, status: "failed", detail: added.failure };
      const after: OnboardRun = {
        ...run,
        steps: [...run.steps, step],
        ready: Result.isSuccess(added) ? run.ready : false,
      };
      yield* tell(job, machine)(after);
      return after;
    });
  const onboardAs = (
    job: string,
    route: ShellRoute,
    start: OnboardRun = NOT_STARTED,
    skipping: ReadonlyArray<Skippable> = [],
    restoring?: Skippable,
    adding?: string,
  ) => {
    const { machine } = route;
    onboarding.set(machine.profile, { job });
    return Effect.gen(function* () {
      const secrets = yield* secretsFor(keyring).pipe(Effect.orElseSucceed(() => ""));
      const handed = yield* given.held;
      const before = Option.getOrUndefined(
        Arr.findFirst(
          yield* savedOnboardings(onboardings),
          (saved) => saved.machine.profile === machine.profile,
        ),
      );
      const skip = onboardingSkips(before?.run.steps ?? [], skipping, restoring);
      const onboarded = yield* onboardThrough(
        route,
        {
          version: manifest.version,
          releases,
          runners,
          key,
          secrets,
          open: openUrl,
          skip,
          gitlabHost: gitlabHost(),
        },
        tell(job, machine),
        start,
      );
      const run =
        adding === undefined ? onboarded : yield* addedToCore(job, machine, onboarded, adding);
      yield* offer.onboarded(run);
      if (run.ready === true && secrets !== "") {
        yield* given.handed(machine, handed, run.steps);
      }
      const unreached = Arr.map(
        Arr.filter(skip, (step) => !Arr.some(run.steps, (one) => one.step === step)),
        (step) => {
          const returned: OnboardStep = { step, title: step, status: "skipped" };
          return returned;
        },
      );
      return { ...run, steps: [...run.steps, ...unreached] };
    }).pipe(
      Effect.tap((run) => saveOnboarding(onboardings, { _tag: "Onboarding", job, machine, run })),
      Effect.tap(() => PubSub.publish(changes, { _tag: "Wake", profile: machine.profile })),
      // WARNING: forked, since an unreachable Machine would hold the onboarding open until it is back.
      Effect.tap(() => doctored(route).pipe(Effect.forkIn(scope))),
      Effect.ensuring(ended(job, machine.profile)),
      Effect.provide(BunServices.layer),
      Effect.forkIn(scope),
      Effect.tap(recorded(job, machine.profile)),
    );
  };
  const addToCoreAs = (job: string, target: string, label: string, tested: OnboardRun) =>
    Effect.gen(function* () {
      // WARNING: adding a Machine removed earlier in this run is asking for it back.
      dropped.delete(label);
      const route = yield* open({ id: label, label, target, session: "default", enabled: true });
      yield* PubSub.publish(news, { _tag: "Routed", machine: route.machine });
      yield* Fiber.join(yield* onboardAs(job, route, tested, [], undefined, target));
    });

  const everyRoute = () => Arr.map([...routes.values()], ({ route }) => route);
  const gave = (
    what: string,
    each: ReadonlyArray<{ readonly name: string; readonly failed: string | null }>,
  ) => {
    const failed = Arr.filter(each, (one) => one.failed !== null);
    return Arr.join(
      [
        `${what} given to ${each.length - failed.length} of ${each.length} Machines`,
        ...Arr.map(failed, ({ name, failed: why }) => `${name}: ${why}`),
      ],
      "; ",
    );
  };
  const slackUser = yield* slackUserSession({
    keyring,
    give: (text) => given.giveEvery(everyRoute(), "slack", text),
    pullFromHosts: Effect.suspend(() =>
      Effect.forEach(
        [...doors.values()],
        (door) => door.desktop.slackGrant().pipe(Effect.orElseSucceed(() => null)),
        { concurrency: "unbounded" },
      ),
    ).pipe(Effect.map((all) => Arr.filter(all, (record) => record !== null))),
    retireBot: keyring.forgetSlackBot,
    open: openUrl,
  });
  const codes = new Map<string, Queue.Queue<string>>();
  const loginAs = (job: string, route: ShellRoute) =>
    Effect.gen(function* () {
      const typed = yield* Queue.unbounded<string>();
      codes.set(job, typed);
      const { run } = yield* claudeLoginThrough(
        route,
        openUrl,
        typed,
        tell(job, route.machine),
        NOT_STARTED,
      ).pipe(Effect.ensuring(Effect.sync(() => codes.delete(job))));
      yield* Fiber.join(yield* onboardAs(job, route, run));
    });

  const saveSettings = (changed: DesktopSettingsChange) =>
    desktop
      .save(changed)
      .pipe(
        Effect.tap(() =>
          changed.zoom === undefined
            ? Effect.void
            : Effect.forEach(zoomAgain, (again) => again, { discard: true }),
        ),
      );

  const placed = new Map<string, Map<string, { readonly path: string; readonly at: number }>>();
  const stagedFrom = (paths: ReadonlyArray<string>) =>
    Effect.forEach(paths, (path) =>
      stagePath(own, path).pipe(
        Effect.catch((cause) => Effect.succeed({ refused: `${path}: ${cause.message}` })),
      ),
    ).pipe(Effect.provide(BunServices.layer));

  let shown = EMPTY_FLOCK;
  const routedAt = new Map<string, number>();
  const notRouted = (profile: string, otherwise: string) =>
    new ActionFailed({ reason: shown.lost.get(profile)?.reason ?? otherwise });
  const holds = Effect.map(given.held, (texts) => ({
    version: manifest.version,
    credentials: Arr.filter(CREDENTIALS, (one) => texts[one] !== undefined && texts[one] !== ""),
  }));
  const syncMachine = (profile: string) =>
    Effect.gen(function* () {
      const route = routes.get(profile)?.route;
      const row = Option.getOrUndefined(
        Arr.findFirst(machineRows(shown), (one) => one.profile === profile),
      );
      if (route === undefined || row === undefined) {
        return yield* notRouted(profile, "that Machine is not in herdr's list");
      }
      const { behind } = inSync(row, yield* holds);
      const door = Option.getOrUndefined(
        Arr.findFirst([...doors.values()], (one) => one.machine.profile === profile),
      );
      return yield* syncNow(
        route.machine,
        Arr.map(behind, ({ part }) => part),
        {
          reopen: PubSub.publish(changes, { _tag: "Reopen", profile }),
          sync:
            door === undefined
              ? Effect.succeed("it isn't connected; it is synced when it connects")
              : syncOn(settingsOf(door)),
          syncDefinitions:
            door === undefined
              ? Effect.succeed("it isn't connected; it is synced when it connects")
              : definitions.syncOn(settingsOf(door)),
          give: slackUser.adoptFromHosts.pipe(Effect.andThen(given.giveLacking(route))),
        },
      );
    });
  const chatServices = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
  >();
  const chatOptions: Parameters<typeof openFlockChat>[0] = {
    drivers: (context) =>
      loopbackTools(context).pipe(
        Effect.map((endpoint) => ({
          claude: claudeDriver(claudeCode, context),
          codex: codexDriver(context, endpoint, readUserMcpServers),
          pi: piDriver(context, endpoint, readUserMcpServers),
          antigravity: antigravityDriver(context, endpoint, undefined, readUserMcpServers),
          opencode: opencodeDriver(context, endpoint, undefined, readUserMcpServers),
        })),
      ),
    dir: own,
    conversation: `flock@${local}`,
    consult: (scope, question) =>
      withChat(
        (opened) => opened.asked(question),
        { refused: "its chat could not start" },
        scope,
      ).pipe(Effect.provide(chatServices)),
    proactive: () => flockValue("flock_chat.proactive") !== false,
    machineRule: () => {
      const rule = flockValue("machine_rule");
      return isString(rule) ? rule : undefined;
    },
    setMachineRule: (machineRule) =>
      editFlock("machine_rule", machineRule).pipe(
        Effect.asVoid,
        Effect.orDie,
        Effect.provide(BunServices.layer),
      ),
    standingDirection: () => standingDirectionOf(SubscriptionRef.getUnsafe(flockSettings)),
    setStandingDirection: (text) =>
      editFlock("standing_direction", text).pipe(
        Effect.as(null),
        Effect.catchTag("ActionFailed", ({ reason }) => Effect.succeed(reason)),
        Effect.orDie,
        Effect.provide(BunServices.layer),
      ),
    choice: () =>
      opensOn(settings(), SubscriptionRef.getUnsafe(flockSettings), readPiConfig(own), lists),
    offered: (harness) =>
      offerOf(
        harness,
        settings(),
        SubscriptionRef.getUnsafe(flockSettings),
        readPiConfig(own),
        lists,
      ),
    retold: retelling(desktop.changes, SubscriptionRef.changes(flockSettings)),
    readModels: lists.need,
    modelsChanged: lists.changes.pipe(Stream.drop(1)),
    chatHarness: () => ({
      harness: settings().chatHarness ?? DEFAULT_CHAT_HARNESS,
      model: settings().chatModel,
      effort: settings().chatEffort,
    }),
    setChatHarness: ({ harness, model, effort }) => {
      const changed: Partial<Record<"chatHarness" | "chatModel" | "chatEffort", string>> = {};
      if (harness !== undefined) {
        changed.chatHarness = harness;
      }
      if (model !== undefined) {
        changed.chatModel = Str.trim(model);
      }
      if (effort !== undefined) {
        changed.chatEffort = Str.trim(effort);
      }
      return saveSettings(changed).pipe(
        Effect.as(null),
        Effect.catch(({ reason }) => Effect.succeed(reason)),
        Effect.provide(BunServices.layer),
      );
    },
    helle: keyring
      .lookup("helle-token")
      .pipe(Effect.map((token) => (token === null ? null : { url: helle, token }))),
    searchArtefacts: (asked) =>
      searchMachines(
        doors,
        Arr.map(everyRoute(), (route) => route.machine),
        asked,
      ),
    artefactRunOwner: (named) =>
      runOwnerOn(
        doors,
        Arr.map(everyRoute(), (route) => route.machine),
        named,
      ),
    inSync: (sync) =>
      Effect.gen(function* () {
        const rows = machineRows(shown);
        if (sync === undefined) {
          return flockInSyncSaid(rows, yield* holds);
        }
        const row = Option.getOrUndefined(
          Arr.findFirst(rows, (one) => one.name === sync || one.profile === sync),
        );
        if (row === undefined) {
          return `No Machine "${sync}"; the Machines are ${Arr.join(
            Arr.map(rows, ({ name }) => name),
            ", ",
          )}`;
        }
        return yield* syncMachine(row.profile).pipe(
          Effect.map(({ said }) => said),
          Effect.catch(({ reason }) => Effect.succeed(reason)),
        );
      }),
    projects: () => Arr.flatMap([...shown.machines.values()], ({ projects }) => projects),
    machines: () =>
      Arr.map(chatBoards(shown, routedAt), ({ name, profile, installation, board }) => {
        let held = installation === null ? undefined : doors.get(installation);
        if (held === undefined && board._tag !== "Live") {
          held = readDoors.get(profile);
        }
        const machine: ChatMachine = {
          name,
          board,
          local: profile === "local",
          ...(installation !== null && { installation }),
        };
        return held === undefined ? machine : { ...machine, door: chatDoor(held.chat) };
      }),
  };
  const chat = yield* openFlockChat(chatOptions).pipe(
    Scope.provide(scope),
    untilStarted,
    Effect.map(Effect.result),
  );
  const drafts = yield* openDrafts(own);
  const projectChanged = yield* PubSub.unbounded<string>();
  // WARNING: a Project's or Task's chat opens on its first use; only a Project's is closed, once its host's Manager listens.
  const projectChats = yield* heldChats(scope, (asked, held) =>
    openFlockChat({
      ...chatOptions,
      scope: asked,
      ...(asked.kind === "task" && {
        focus: taskFocus((task) =>
          doorTo(doors, asked.installation).pipe(
            Effect.flatMap((door) => taskContextOn(door, task)),
          ),
        ),
        workdir: taskWorkdir((task) =>
          doorTo(doors, asked.installation).pipe(
            Effect.flatMap((door) => taskRunsOn(door, task, undefined)),
          ),
        ),
      }),
      projectName: () =>
        Option.getOrUndefined(
          Arr.findFirst(
            shown.machines.get(asked.installation)?.projects ?? [],
            (project) => project.id === asked.id,
          ),
        )?.name,
    }).pipe(
      Effect.tap((opened) =>
        opened.changed.pipe(
          Stream.runForEach(() => PubSub.publish(projectChanged, scopeKey(asked))),
          Effect.forkScoped,
        ),
      ),
      Scope.provide(held),
      untilStarted,
      Effect.map(Effect.result),
    ),
  );
  const chatIn = (asked: ChatScope | undefined) =>
    asked === undefined ? Effect.succeed(chat) : projectChats.chatIn(asked);
  const withChat = <A>(
    use: (opened: FlockConversation) => Effect.Effect<A>,
    unstarted: A,
    asked?: ChatScope,
  ) =>
    chatIn(asked).pipe(
      Effect.flatten,
      Effect.flatMap(Result.match({ onSuccess: use, onFailure: () => Effect.succeed(unstarted) })),
    );
  const home = yield* Config.String("HOME");
  const setupPlaces = () => {
    const machines = Arr.map([...doors.values()], ({ machine, desktop }) => ({
      computer: machine.name,
      inventory: desktop.ownInventory().pipe(Effect.mapError(reasonOf)),
      read: desktop.ownWords().pipe(Effect.mapError(reasonOf)),
    }));
    return Arr.some([...doors.values()], ({ machine }) => machine.profile === "local")
      ? machines
      : [thisComputer(home), ...machines];
  };
  const offer = yield* setupOffer({
    facts: () => ({
      direction: standingDirectionOf(SubscriptionRef.getUnsafe(flockSettings)),
      version: manifest.version,
      settings: settings(),
    }),
    save: saveSettings,
  });
  const anyConnected: Effect.Effect<void> = Effect.suspend(() =>
    doors.size > 0 ? Effect.void : Deferred.await(doors.changed).pipe(Effect.andThen(anyConnected)),
  );
  yield* anyConnected.pipe(Effect.andThen(offer.launched), Effect.forkIn(scope));
  yield* SubscriptionRef.changes(flockSettings).pipe(
    Stream.runForEach(() => offer.directionChanged),
    Effect.forkIn(scope),
  );
  const terminals = terminalRpcs(
    (installation) => doorTo(doors, installation),
    (profile) => routes.get(profile)?.route,
    uuid,
  );
  let popped:
    | { readonly window: BrowserWindow; readonly closed: Deferred.Deferred<void> }
    | undefined;

  const keepGitlabToken = (token: string) =>
    Effect.gen(function* () {
      const said = Str.trim(token);
      if (!oneLine(said)) {
        return yield* Effect.fail("a token is one line");
      }
      const { expires } = yield* gitlabToken(gitlab(), said);
      yield* keyring.store("gitlab-token", `Collie's GitLab token for ${gitlabHost()}`, said);
      yield* SubscriptionRef.update(credentials, (now) => ({ ...now, gitlab: { expires } }));
      return gave("GitLab token", yield* given.giveEvery(everyRoute(), "gitlab", said));
    }).pipe(Effect.mapError((reason) => new ActionFailed({ reason })));
  const handlers = DesktopRpcs.toLayer({
    flock: () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // WARNING: before the routes are read, so a route added meanwhile is not missed.
          const changed = yield* PubSub.subscribe(changes);
          const told = yield* PubSub.subscribe(news);
          const reachable = Arr.map([...routes.values()], ({ route }) => route);
          const listed = ({ machine }: { readonly machine: KnownMachine }) =>
            routes.has(machine.profile);
          const checked = new Set<string>();
          const doctorOnceLive = (item: FlockItem) => {
            if ("_tag" in item || item.message._tag !== "Snapshot") {
              return Effect.void;
            }
            const route = routes.get(item.machine.profile)?.route;
            // WARNING: again on a new build, which an older one could not answer --gitlab-host for.
            const once = `${item.machine.profile}@${item.message.build}`;
            if (route === undefined || checked.has(once)) {
              return Effect.void;
            }
            checked.add(once);
            return doctored(route).pipe(Effect.forkIn(scope));
          };
          const syncOnceLive = (item: FlockItem) => {
            if ("_tag" in item || item.message._tag !== "Snapshot") {
              return Effect.void;
            }
            const door = doors.get(item.machine.installation);
            const route = routes.get(item.machine.profile)?.route;
            return Effect.all(
              [
                door === undefined ? Effect.void : syncOn(settingsOf(door)),
                door === undefined ? Effect.void : readOwn(door),
                door === undefined ? Effect.void : definitions.syncOn(settingsOf(door)),
                route === undefined
                  ? Effect.void
                  : slackUser.adoptFromHosts.pipe(Effect.andThen(given.giveLacking(route))),
                route?.pair === undefined
                  ? Effect.void
                  : route.pair.pipe(
                      Effect.flatMap((text) =>
                        text === null
                          ? Effect.void
                          : PubSub.publish(news, { _tag: "Notice", machine: route.machine, text }),
                      ),
                    ),
              ],
              { concurrency: "unbounded", discard: true },
            ).pipe(Effect.forkIn(scope));
          };
          shown = EMPTY_FLOCK;
          routedAt.clear();
          const before: ReadonlyArray<FlockItem> = [
            { _tag: "Routes", profiles: [...routes.keys()] },
            ...Arr.map(reachable, ({ machine }) => {
              const returned: FlockItem = { _tag: "Routed", machine };
              return returned;
            }),
            ...Arr.filter(yield* savedBoards(boards), listed),
            ...Arr.filter([...ownReadings.values()], listed),
            ...Arr.filter(yield* savedOnboardings(onboardings), listed),
            ...(yield* given.states(Arr.map(reachable, ({ machine }) => machine))),
            ...Arr.filter([...synced.values()], listed),
            ...Arr.filter([...links.values()], listed),
          ];
          return Stream.fromIterable(before).pipe(
            Stream.concat(
              Stream.mergeAll(
                [
                  flockStream(
                    reachable,
                    doors,
                    manifest.version,
                    Stream.fromSubscription(changed),
                    Utils.showNotification,
                    readDoors,
                  ).pipe(Stream.tap(doctorOnceLive), Stream.tap(syncOnceLive)),
                  Stream.fromSubscription(told).pipe(
                    Stream.filter((item) => !staleRouted(item, (profile) => dropped.has(profile))),
                  ),
                ],
                { concurrency: "unbounded" },
              ),
            ),
          );
        }),
      ).pipe(
        saving(boards),
        Stream.tap((item) =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            if ("_tag" in item && item._tag === "Routed" && !routedAt.has(item.machine.profile)) {
              routedAt.set(item.machine.profile, now);
            }
            if ("_tag" in item && item._tag === "Lost") {
              routedAt.set(item.machine.profile, item.at);
            }
            shown = applyItem(shown, item);
          }),
        ),
        Stream.provide(BunServices.layer),
        // WARNING: nudging a Project's chat opens it, so every unarchived Project listens from the start.
        Stream.tap(() =>
          Effect.forEach(
            [...shown.machines.values()],
            ({ projects }) => projectChats.retire(projects),
            { discard: true },
          ),
        ),
        Stream.tap(() =>
          Effect.forEach(
            [
              undefined,
              ...Arr.flatMap([...shown.machines.values()], ({ projects }) =>
                projectChatsHeard(projects),
              ),
            ],
            (asked) => withChat((opened) => opened.nudge, undefined, asked),
            { discard: true },
          ),
        ),
      ),
    onboard: ({ profile, skip }) =>
      Effect.gen(function* () {
        const running = onboarding.get(profile);
        if (running !== undefined) {
          return running.job;
        }
        const route = routes.get(profile)?.route;
        if (route === undefined) {
          return yield* notRouted(profile, "that Machine is not in herdr's list");
        }
        const job = yield* uuid;
        yield* onboardAs(job, route, NOT_STARTED, skip);
        return job;
      }),
    addMachine: ({ target, label }) =>
      Effect.gen(function* () {
        if (Arr.some([target, label], (one) => Str.trim(one) === "")) {
          return yield* new ActionFailed({ reason: "a Machine needs an SSH target and a label" });
        }
        const [to, as] = [Str.trim(target), Str.trim(label)];
        const job = yield* uuid;
        const machine: KnownMachine = { profile: as, name: as, target: to, route: "ssh" };
        yield* addedOnceTested({ collie, label: as, target: to }, tell(job, machine), (tested) =>
          addToCoreAs(job, to, as, tested),
        ).pipe(Effect.provide(BunServices.layer), Effect.forkIn(scope));
        return job;
      }),
    sshHosts: () =>
      sshHosts(
        homedir(),
        Arr.flatMap([...routes.values()], ({ route: { machine } }) => [
          machine.name,
          ...(machine.target === undefined
            ? []
            : [machine.target, Str.split(machine.target, "@").at(-1)!]),
        ]),
      ).pipe(Effect.provide(BunServices.layer)),
    credentials: () => SubscriptionRef.changes(credentials),
    flockSettings: () =>
      !flockReadable
        ? Stream.fail(unreadableFlock)
        : Stream.unwrap(
            syncEvery().pipe(
              Effect.andThen(
                Effect.forEach(doors.values(), readOwn, {
                  concurrency: "unbounded",
                  discard: true,
                }),
              ),
              Effect.forkIn(scope),
              Effect.as(SubscriptionRef.changes(flockSettings)),
            ),
          ),
    setFlockSetting: ({ key, value }) =>
      editFlock(key, value).pipe(
        Effect.map((edited) => {
          const now = settingText(
            Option.getOrNull(
              Schema.decodeUnknownOption(SettingValue)(edited.settings[key]?.value ?? null),
            ),
          );
          return `${key} is ${now === "" ? "unset" : `now ${now}`}; connected Machines are given it now, the rest when they connect`;
        }),
      ),
    removeFlockSetting: ({ key }) => readableFlock.pipe(Effect.andThen(settingsSync.remove(key))),
    restoreFlockSetting: ({ key, setting }) =>
      readableFlock.pipe(
        Effect.andThen(settingsSync.restore(key, setting)),
        Effect.as(`${key} is back in the Flock's settings`),
      ),
    setFlockSettings: ({ changes }) =>
      editFlockSettings(changes).pipe(
        Effect.as("Agent choice saved; connected Machines are given it together"),
      ),
    saveGitlab: ({ token }) => keepGitlabToken(token),
    pasteGitlab: () => keepGitlabToken(Utils.clipboardReadText() ?? ""),
    saveGitlabHost: ({ host }) =>
      Effect.gen(function* () {
        const named = Str.trim(host);
        if (!isHostName(named)) {
          return yield* Effect.fail(`"${named}" is not a host name, such as gitlab.example.com`);
        }
        if (named === gitlabHost()) {
          return `GitLab is ${named} already`;
        }
        if (!flockReadable) {
          return yield* Effect.fail(unreadableFlock.reason);
        }
        // WARNING: a token is made for one GitLab, so the old host's goes before the host changes.
        const token = yield* keyring.lookup("gitlab-token").pipe(Effect.orElseSucceed(() => null));
        if (token !== null) {
          yield* keyring.clear("gitlab-token");
        }
        yield* editFlock("gitlab_host", named).pipe(Effect.mapError((failed) => failed.reason));
        yield* SubscriptionRef.update(credentials, (now) => ({
          ...now,
          ...gitlabPages(),
          gitlab: null,
        }));
        for (const route of everyRoute()) {
          yield* doctored(route).pipe(Effect.forkIn(scope));
        }
        return `Machines are onboarded and doctored against ${named} from now on; make a token there`;
      }).pipe(Effect.mapError((reason) => new ActionFailed({ reason }))),
    checkHelle: ({ token }) =>
      helleOwner(helle, Str.trim(token)).pipe(
        Effect.mapError((reason) => new ActionFailed({ reason })),
      ),
    checkLinear: ({ key }) =>
      linearOwner(linear, Str.trim(key)).pipe(
        Effect.mapError((reason) => new ActionFailed({ reason })),
      ),
    saveLinear: ({ key }) =>
      Effect.gen(function* () {
        const said = Str.trim(key);
        if (!oneLine(said)) {
          return yield* Effect.fail("a key is one line");
        }
        yield* linearOwner(linear, said);
        yield* keyring.store("linear-key", "Collie's Linear key", said);
        yield* SubscriptionRef.update(credentials, (now) => ({ ...now, linear: true }));
        return gave("The Linear key", yield* given.giveEvery(everyRoute(), "linear", said));
      }).pipe(Effect.mapError((reason) => new ActionFailed({ reason }))),
    openSlack: () => openSlack,
    copyText: ({ text }) => Effect.sync(() => Utils.clipboardWriteText(text)),
    saveHelle: ({ token }) =>
      Effect.gen(function* () {
        const said = Str.trim(token);
        if (!oneLine(said)) {
          return yield* Effect.fail("a token is one line");
        }
        yield* helleOwner(helle, said);
        yield* keyring.store("helle-token", "Collie's Helle token", said);
        yield* SubscriptionRef.update(credentials, (now) => ({ ...now, helle: true }));
        return gave("Helle's token", yield* given.giveEvery(everyRoute(), "helle", said));
      }).pipe(Effect.mapError((reason) => new ActionFailed({ reason }))),
    slackUser: () => slackUser.changes,
    signInSlackUser: () =>
      slackUser.signIn.pipe(
        Effect.map(
          ({ grant, given }) =>
            `Posts as ${grant.userName} in ${grant.teamName}. ${gave("Your Slack sign-in", given)}`,
        ),
        Effect.mapError((reason) => new ActionFailed({ reason })),
      ),
    signOutSlackUser: () =>
      slackUser.signOut.pipe(
        Effect.map((all) => gave("Slack sign-out", all)),
        Effect.mapError((reason) => new ActionFailed({ reason })),
      ),
    slackUserChannels: () =>
      slackUser.channels.pipe(Effect.mapError((reason) => new ActionFailed({ reason }))),
    ksshLogin: () =>
      ksshLogin().pipe(
        Effect.tap(() =>
          Effect.forEach(routes.keys(), (profile) =>
            PubSub.publish(changes, { _tag: "Wake", profile }),
          ),
        ),
        Effect.mapError((reason) => new ActionFailed({ reason })),
      ),
    claudeLogin: ({ profile }) =>
      Effect.gen(function* () {
        const route = routes.get(profile)?.route;
        if (route === undefined) {
          return yield* notRouted(profile, "that Machine is not in herdr's list");
        }
        const busy = onboarding.get(profile);
        if (busy !== undefined) {
          return busy.job;
        }
        const job = yield* uuid;
        onboarding.set(profile, { job });
        yield* loginAs(job, route).pipe(
          Effect.ensuring(ended(job, profile)),
          Effect.provide(BunServices.layer),
          Effect.forkIn(scope),
          Effect.tap(recorded(job, profile)),
        );
        return job;
      }),
    pasteCode: ({ job, code }) =>
      Effect.suspend(() => {
        const typed = codes.get(job);
        return typed === undefined || Str.trim(code) === ""
          ? Effect.void
          : Queue.offer(typed, Str.trim(code)).pipe(Effect.asVoid);
      }),
    removeMachine: ({ profile }) =>
      Effect.gen(function* () {
        const starting = opening.get(profile);
        if (starting !== undefined) {
          yield* Deferred.await(starting);
        }
        const known = routes.get(profile);
        if (known?.scope === undefined) {
          return yield* notRouted(profile, "only a machine in core's list can be removed");
        }
        yield* forgetMachine(collie, known.route.machine.name).pipe(
          Effect.mapError((reason) => new ActionFailed({ reason })),
        );
        const done = yield* Deferred.make<void>();
        // WARNING: before the Remove is published, so a roster reply landing meanwhile cannot route it back.
        dropped.add(profile);
        yield* PubSub.publish(changes, { _tag: "Remove", profile, done });
        yield* Deferred.await(done).pipe(Effect.timeoutOption("5 seconds"));
        routes.delete(profile);
        ownReadings.delete(profile);
        const running = onboarding.get(profile)?.fiber;
        if (running !== undefined) {
          yield* Fiber.interrupt(running);
        }
        yield* Scope.close(known.scope, Exit.void);
        yield* Effect.all([
          dropOnboarding(onboardings, profile),
          dropOwn(ownDirectory, profile),
          dropBoardsOf(boards, profile),
          given.drop(profile),
        ]).pipe(Effect.provide(BunServices.layer));
        return `Removed ${known.route.machine.name}`;
      }),
    syncNow: ({ profile }) => syncMachine(profile),
    act: ({ installation, action, request: again, unsent }) =>
      Effect.gen(function* () {
        const request = again ?? (yield* uuid);
        return yield* actOn(doors, installation, request, action, logged, unsent);
      }),
    taskChat: taskChatOver(doors, uuid),
    createTask: createTaskOver(doors, uuid),
    taskStart: taskStartOver(doors, uuid),
    goToPane: ({ installation, runId }) =>
      Effect.gen(function* () {
        const door = yield* doorTo(doors, installation);
        const at = yield* focusOn(door, yield* uuid, runId);
        if (at.core === undefined) {
          return yield* new ActionFailed({ reason: `${runId} has no live agent on core` });
        }
        const attach = [
          "hc",
          "attach",
          door.machine.profile === "local" ? at.core : `${door.machine.name}/${at.core}`,
        ];
        const terminal = inTerminal(attach, process.platform, which);
        const opened = terminal !== null && (yield* launched(terminal));
        return { at, command: Result.getOrThrow(CommandLine.join(attach)), opened };
      }),
    ...terminals,
    openLink: ({ url }) =>
      appWindowFor(url).pipe(
        Effect.flatMap(Effect.fromNullishOr),
        Effect.flatMap((command) =>
          Effect.try(() =>
            Bun.spawn(command, {
              env: childEnv(),
              cwd: CHILD_CWD,
              stdio: ["ignore", "ignore", "ignore"],
              detached: true,
            }).unref(),
          ),
        ),
        Effect.catch(() => openUrl(url)),
      ),
    offers: ({ installation, runId }) =>
      doorTo(doors, installation).pipe(Effect.flatMap((door) => offersOn(door, runId))),
    cardDetail: ({ installation, task }) =>
      doorTo(doors, installation).pipe(Effect.flatMap((door) => cardDetailOn(door, task))),
    definitions: ({ installation }) => definitionsIn(doors, installation),
    workflows: ({ installation, project }) => workflowsIn(doors, installation, project),
    taskContext: ({ installation, task, before }) =>
      doorTo(doors, installation).pipe(Effect.flatMap((door) => taskContextOn(door, task, before))),
    taskRuns: ({ installation, task, before }) =>
      doorTo(doors, installation).pipe(Effect.flatMap((door) => taskRunsOn(door, task, before))),
    taskRunEvidence: ({ installation, runs }) => taskRunEvidenceIn(doors, installation, runs),
    taskChanges: ({ installation, task }) =>
      doorTo(doors, installation).pipe(Effect.flatMap((door) => taskChangesOn(door, task))),
    checkouts: ({ installation }) => doorTo(doors, installation).pipe(Effect.flatMap(checkoutsOn)),
    projectAbout: ({ installation, project }) =>
      doorTo(doors, installation).pipe(Effect.flatMap((door) => projectAboutOn(door, project))),
    projectDescriptionSources: ({ installation, ...about }) =>
      doorTo(doors, installation).pipe(Effect.flatMap((door) => projectSourcesOn(door, about))),
    manager: ({ installation, project, before, limit }) =>
      doorTo(doors, installation).pipe(
        Effect.flatMap((door) => managerOn(door, project, before, limit)),
      ),
    projectHandover: ({ installation, project }) =>
      doorTo(doors, installation).pipe(Effect.flatMap((door) => projectHandoverOn(door, project))),
    projectRepositories: ({ installation }) =>
      doorTo(doors, installation).pipe(Effect.flatMap(projectRepositoriesOn)),
    projectBacklog: ({ installation, project, after }) =>
      doorTo(doors, installation).pipe(
        Effect.flatMap((door) => projectBacklogOn(door, project, after)),
      ),
    sharedBranches: ({ installation, project }) =>
      doorTo(doors, installation).pipe(Effect.flatMap((door) => sharedBranchesOn(door, project))),
    capabilities: ({ installation }) =>
      doorTo(doors, installation).pipe(Effect.flatMap(capabilitiesOn)),
    finishedTasks: ({ installation, project, q, before }) =>
      doorTo(doors, installation).pipe(
        Effect.flatMap((door) => finishedTasksOn(door, project, q, before)),
      ),
    updates: () => Stream.map(updates.news, (news) => ({ version: manifest.version, news })),
    checkForUpdates: () => updates.check,
    restart: () =>
      restartToUpdate(updater).pipe(
        Effect.mapError((reason) => new ActionFailed({ reason })),
        Effect.provide(BunServices.layer),
      ),
    runDetail: ({ installation, runId }) => records.open(installation, runId),
    usage: () =>
      Effect.forEach(doors.values(), (door) => usageOn(door.machine, door.desktop), {
        concurrency: "unbounded",
      }),
    fallbacks: ({ live }) =>
      Effect.forEach(
        doors.entries(),
        ([installation, door]) =>
          fallbacksOn(
            door.machine,
            launchesOn(door.record),
            Arr.filter(live, (one) => one.installation === installation),
          ),
        { concurrency: "unbounded" },
      ),
    schedules: () =>
      Effect.forEach(
        doors.entries(),
        ([installation, door]) => schedulesOn({ ...door.machine, installation }, door.desktop),
        { concurrency: "unbounded" },
      ),
    guidance: () =>
      Effect.forEach(
        doors.entries(),
        ([installation, door]) => guidanceOn({ ...door.machine, installation }, door.desktop),
        { concurrency: "unbounded" },
      ),
    catalogues: () =>
      Effect.forEach(doors.values(), (door) => cataloguesOn(door.machine, door.desktop), {
        concurrency: "unbounded",
      }),
    connectionReadings: () =>
      Effect.forEach(doors.values(), (door) => connectionsOn(door.machine, door.desktop), {
        concurrency: "unbounded",
      }),
    reuseConnection: ({ id, from, to }) =>
      Effect.gen(function* () {
        const source = Option.getOrUndefined(
          Arr.findFirst([...doors.values()], (door) => door.machine.profile === from),
        );
        if (source === undefined) {
          return yield* Effect.fail("The Machine with the login is not connected");
        }
        const ready = Option.getOrUndefined(
          Arr.findFirst(yield* source.desktop.connections(), (read) => read.id === id),
        )?.reading;
        if (ready?.state !== "ok") {
          return yield* Effect.fail(
            `The source no longer has a working ${id} login; refresh Connections`,
          );
        }
        const targets = Arr.filter(
          everyRoute(),
          (route) => to.includes(route.machine.profile) && route.machine.profile !== from,
        );
        if (targets.length !== new Set(Arr.filter(to, (profile) => profile !== from)).size) {
          return yield* Effect.fail("A target Machine was removed; refresh Connections");
        }
        const read = source.desktop.connectionLogin({ id });
        if (id === "github") {
          const login = yield* read;
          return gave("GitHub login", yield* giveGithub(targets, login.token));
        }
        const each = yield* reuseGitlab(
          read,
          (login) =>
            Effect.gen(function* () {
              if (!isHostName(login.host)) {
                return yield* Effect.fail("The source returned an invalid GitLab host");
              }
              if (login.host !== gitlabHost()) {
                if (!flockReadable) {
                  return yield* Effect.fail(unreadableFlock.reason);
                }
                yield* keyring.clear("gitlab-token");
                yield* editFlock("gitlab_host", login.host).pipe(
                  Effect.mapError((failed) => failed.reason),
                );
              }
            }),
          keyring,
          (token) => given.giveEvery(targets, "gitlab", token),
        );
        const reached = yield* readBack(each, (name) =>
          Effect.fromNullishOr(
            Arr.findFirst([...doors.values()], (door) => door.machine.name === name).pipe(
              Option.getOrUndefined,
            ),
          ).pipe(
            Effect.flatMap((door) => door.desktop.connections()),
            Effect.flatMap((connections) =>
              Effect.fromNullishOr(
                Option.getOrUndefined(Arr.findFirst(connections, (one) => one.id === "gitlab"))
                  ?.reading,
              ),
            ),
          ),
        );
        yield* SubscriptionRef.update(credentials, (now) => ({
          ...now,
          ...gitlabPages(),
          gitlab: { expires: null },
        }));
        return `Using glab's login from ${source.machine.name}; ${gave("GitLab login", reached)}`;
      }).pipe(
        Effect.mapError(
          (error) =>
            new ActionFailed({
              reason: isString(error)
                ? error
                : "The login's Machine could not be read; refresh Connections and try again",
            }),
        ),
      ),
    githubLogin: ({ profile }) =>
      Effect.gen(function* () {
        const route = routes.get(profile)?.route;
        if (route === undefined) {
          return yield* Effect.fail("That Machine is not in the Flock");
        }
        return yield* githubLogin(route, (command) => {
          const terminal = inTerminal(command, process.platform, which);
          return terminal === null ? Effect.succeed(false) : launched(terminal);
        });
      }).pipe(Effect.mapError((reason) => new ActionFailed({ reason }))),
    linearSetup: ({ profile }) =>
      Effect.gen(function* () {
        const route = routes.get(profile)?.route;
        if (route === undefined) {
          return yield* new ActionFailed({ reason: "That Machine is not in the Flock" });
        }
        const busy = onboarding.get(profile);
        if (busy !== undefined) {
          return busy.job;
        }
        const job = yield* uuid;
        yield* onboardAs(job, route, NOT_STARTED, [], "linear");
        return job;
      }),
    cleanup: ({ profile }) => cleanupOn(doors, profile),
    sweep: ({ installation, machine, request }) =>
      sweepOn(doors, { installation, machine }, request, logged),
    changeSchedule: ({ installation, request: again, ...asked }) =>
      Effect.gen(function* () {
        const request = again ?? (yield* uuid);
        const change = scheduleChangeOf(asked);
        if (change === undefined) {
          return yield* new ActionFailed({
            request,
            reason: "A new Schedule needs its cron and what it starts.",
          });
        }
        const door = yield* doorTo(doors, installation);
        const changed = yield* changeScheduleOn(door, change, request);
        return changedLine(changed);
      }),
    moveSchedule: ({ from, to, name, checkout, request: again }) =>
      Effect.gen(function* () {
        const request = again ?? (yield* uuid);
        const unreachable = (installation: string) =>
          doorTo(doors, installation).pipe(
            Effect.mapError(
              () =>
                new ActionFailed({
                  request,
                  reason: `machine_unreachable: ${installation} is not connected. Nothing was moved.`,
                }),
            ),
          );
        return yield* moveScheduleOn(
          {
            from: yield* unreachable(from),
            to: yield* unreachable(to),
            name,
            checkout,
          },
          request,
        );
      }),
    runFile: ({ installation, runId, ref, offset }) =>
      doorTo(doors, installation).pipe(
        Effect.flatMap((door) => runFileOn(door, runId, ref, offset)),
      ),
    changeDiff: ({ installation, runId, mr, head }) =>
      doorTo(doors, installation).pipe(
        Effect.flatMap((door) => changeDiffOn(door, runId, mr, head)),
      ),
    changeThreads: ({ installation, runId, mr }) =>
      doorTo(doors, installation).pipe(Effect.flatMap((door) => changeThreadsOn(door, runId, mr))),
    changeThreadWrite: ({ installation, runId, mr, write }) =>
      doorTo(doors, installation).pipe(
        Effect.flatMap((door) => changeThreadWriteOn(door, runId, mr, write)),
      ),
    artefacts: ({ installation, refresh, ...owner }) =>
      doorTo(doors, installation).pipe(
        Effect.flatMap((door) =>
          artefactsOn(door, shown.machines.get(installation)?.artefacts === true, owner, refresh),
        ),
      ),
    artefactSearch: (asked) =>
      searchMachines(
        doors,
        Arr.map(everyRoute(), (route) => route.machine),
        asked,
      ),
    artefactRead: ({ installation, runId, project, id, revision, offset }) =>
      doorTo(doors, installation).pipe(
        Effect.flatMap((door) => artefactReadOn(door, { runId, project }, id, revision, offset)),
      ),
    artefactRegister: ({ installation, ...asked }) =>
      doorTo(doors, installation).pipe(Effect.flatMap((door) => artefactRegisterOn(door, asked))),
    artefactImport: ({ installation, runId, project, path, request }) =>
      doorTo(doors, installation).pipe(
        Effect.flatMap((door) => artefactImportOn(door, { runId, project }, path, request)),
      ),
    artefactSeen: ({ installation, runId, project, id, revision, request }) =>
      doorTo(doors, installation).pipe(
        Effect.flatMap((door) => artefactSeenOn(door, { runId, project }, id, revision, request)),
      ),
    stage: (part) =>
      stageAttachment(own, part).pipe(
        Effect.mapError(
          (cause) =>
            new ActionFailed({
              reason: cause._tag === "AttachmentRefused" ? cause.reason : cause.message,
            }),
        ),
        Effect.provide(BunServices.layer),
      ),
    stagePaths: ({ paths }) => stagedFrom(paths),
    pickFiles: () =>
      Effect.promise(() =>
        Utils.openFileDialog({ canChooseDirectory: false, allowsMultipleSelection: true }),
      ).pipe(Effect.flatMap((paths) => stagedFrom(Arr.filter(paths, (path) => path !== "")))),
    clipboardFiles: () =>
      Effect.sync(() =>
        Utils.clipboardAvailableFormats().includes("files")
          ? (Utils.clipboardReadText() ?? "")
          : "",
      ).pipe(Effect.flatMap((text) => stagedFrom(clipboardPaths(text)))),
    placeFiles: ({ installation, ids }) =>
      doorTo(doors, installation).pipe(
        Effect.flatMap((held) =>
          placeStaged(
            placed,
            {
              name: held.machine.name,
              files: shown.machines.get(installation)?.files ?? false,
              door: held.desktop,
            },
            own,
            ids,
          ).pipe(
            Effect.mapError((cause) => new ActionFailed({ reason: reasonOf(cause) })),
            Effect.provide(BunServices.layer),
          ),
        ),
      ),
    attachmentFile: ({ id, offset }) =>
      readAttachment(own, id, offset).pipe(
        Effect.mapError(
          (cause) =>
            new ActionFailed({
              reason: cause._tag === "AttachmentRefused" ? cause.reason : cause.message,
            }),
        ),
        Effect.provide(BunServices.layer),
      ),
    say: ({ text, about, now, attachments, scope: asked }) =>
      Stream.unwrap(
        Effect.map(Effect.flatten(chatIn(asked)), (opened) =>
          Result.match(opened, {
            onSuccess: (conversation) =>
              conversation.send(text, about, now === true, attachments ?? []),
            onFailure: (cause) =>
              Stream.make(refusal(`The chat could not start: ${String(cause)}`)),
          }),
        ),
      ),
    answer: ({ toolCallId, answers, scope: asked }) =>
      withChat(
        (opened) => Effect.result(opened.answer(toolCallId, answers)),
        Result.fail("Chat unavailable"),
        asked,
      ).pipe(
        Effect.flatMap(
          Result.match({
            onSuccess: () => Effect.void,
            onFailure: (reason) => Effect.fail(new ActionFailed({ reason })),
          }),
        ),
      ),
    transcript: ({ scope: asked }) => withChat((opened) => opened.transcript, [], asked),
    conversations: ({ scope: asked }) =>
      withChat((opened) => opened.conversations, { current: "", earlier: [] }, asked),
    reopen: ({ conversation, scope: asked }) =>
      withChat((opened) => opened.reopen(conversation), null, asked).pipe(
        Effect.flatMap((refused) =>
          refused === null ? Effect.void : Effect.fail(new ActionFailed({ reason: refused })),
        ),
      ),
    draft: ({ scope: asked }) => drafts.draft(asked),
    saveDraft: ({ text, scope: asked }) =>
      drafts
        .save(asked, text)
        .pipe(Effect.mapError((cause) => new ActionFailed({ reason: cause.message }))),
    popOut: () => {
      const returned: Effect.Effect<
        void,
        never,
        SecureRandom.SecureRandom | Digest.Digest | FileSystem.FileSystem | Path.Path
      > = Effect.gen(function* () {
        if (popped === undefined) {
          const opened = windowOn(`${VIEW}#chat`, "Flock chat", {
            width: 480,
            height: 800,
            x: 1340,
            y: 80,
          });
          const closed = Deferred.makeUnsafe<void>();
          opened.window.on("close", () => Deferred.doneUnsafe(closed, Effect.void));
          popped = { window: opened.window, closed };
          yield* zoomed(opened.window, "Flock chat");
          yield* Layer.launch(servedOn(opened.channel)).pipe(
            Effect.raceFirst(Deferred.await(closed)),
            Effect.ensuring(Effect.sync(() => (popped = undefined))),
            Effect.forkIn(scope),
          );
        } else {
          popped.window.activate();
        }
        yield* Deferred.await(popped.closed);
      });
      return returned;
    },
    popIn: () => Effect.sync(() => popped?.window.close()),
    conversationChanges: () =>
      Stream.merge(
        Stream.unwrap(withChat((opened) => Effect.succeed(opened.changed), Stream.empty)).pipe(
          Stream.as(""),
        ),
        Stream.fromPubSub(projectChanged),
      ),
    desktopTurns: () =>
      Stream.unwrap(withChat((opened) => Effect.succeed(opened.desktopTurns), Stream.empty)),
    settings: () => desktop.changes,
    chatChoices: ({ scope: asked }) =>
      Stream.unwrap(withChat((opened) => Effect.succeed(opened.choices), Stream.empty, asked)),
    drawn: () => SubscriptionRef.changes(drawn).pipe(Stream.filter((now) => now !== null)),
    setSettings: saveSettings,
    recordMark: timed,
    setupOffer: () => SubscriptionRef.changes(offer.offered),
    declineSetup: ({ forGood }) => offer.decline(forGood),
    setupInventory: () => offer.taken.pipe(Effect.andThen(setupInventory(setupPlaces()))),
    chooseSetup: ({ choice }) => offer.choose(choice),
    setupChosen: () => SubscriptionRef.changes(offer.chosen),
    takeSetup: () => offer.take,
    setUp: ({ choice }) =>
      Stream.unwrap(
        Effect.map(chat, (opened) =>
          Result.match(opened, {
            onSuccess: (conversation) => setUp(choice, setupPlaces(), conversation),
            onFailure: (cause) =>
              Stream.make(refusal(`The Flock chat could not start: ${String(cause)}`)),
          }),
        ),
      ),
  });
  const servedOn = (channel: Channel<ToView, ToMain>) =>
    servedOver(DesktopRpcs, channel).pipe(Layer.provide(handlers));
  return yield* Layer.launch(servedOn(board.channel));
}).pipe(Effect.scoped, Effect.provide(platformLayer));

// WARNING: a Mac sends Cmd+C, Cmd+V, Cmd+Q and the rest through its menu bar, which is empty until set.
if (process.platform === "darwin") {
  NativeShell.ApplicationMenu.setApplicationMenu(applicationMenu(process.platform));
}

// WARNING: quitting may end the process before any scope closes, and an SSH master would outlive it.
NativeShell.events.on("before-quit", endChildren);
process.on("exit", endChildren);

BunRuntime.runMain(main);
