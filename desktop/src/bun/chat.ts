import * as Str from "effect/String";
import * as Rec from "effect/Record";
import * as Arr from "effect/Array";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Cause,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Path,
  PubSub,
  Schema,
  Schedule,
  Scope,
  Semaphore,
  Stream,
  SubscriptionRef,
  flow,
  Result,
} from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64 from "effect/encoding/Base64";
import { ends } from "../shared/agui";
import type { AguiEvent } from "../shared/agui";
import { saidOf } from "../shared/said";
import {
  IMAGE_BYTES,
  INLINE_BUDGET,
  listing,
  shownAs,
  TEXTUAL,
  showable,
} from "../shared/attachments";
import type { Staged } from "../shared/attachments";
import type { ProjectRef } from "../../../src/project";
import { isString } from "../../../src/schema";
import { describeAttachment, scaledCopy } from "./attachments";
import { aboutNote, DESKTOP_SAID, FLOCK_ASKS, harnessName } from "../shared/chat-view";
import type { Consulted } from "../shared/chat-view";
import { scopeKey } from "../shared/chat-view";
import type {
  About,
  Answers,
  ChatMessage,
  ChatScope,
  Conversations,
  DesktopTurn,
  HeldConversation,
} from "../shared/chat-view";
import type { ChatChoices, Offer, Resolved } from "../shared/chat-choices";
import { appendJournal } from "../../../src/journal";
import { nowIso } from "../../../src/time";
import { TurnCost } from "./driver";
import type { ChatDriver, ContentBlock, DriverContext } from "./driver";
import {
  answerEscalation,
  guidedQuestions,
  reasonOf,
  delivered,
  flockBatch,
  flockNewsText,
  heardNews,
  newsKey,
  projectFocus,
  worthSpeaking,
} from "./flock-tools";
import type { DescriptionTold, FlockBatch, FlockChat } from "./flock-tools";
import { actionsLog } from "./sent";

const SessionFile = Schema.fromJsonString(
  Schema.Struct({
    session: Schema.String,
    harness: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("claude"))),
  }),
);

export interface ChatHarnessSet {
  readonly harness: string;
  readonly model: string | undefined;
  readonly effort: string | undefined;
}

export interface FlockConversation {
  readonly send: (
    text: string,
    about: About | null,
    now: boolean,
    attachments?: ReadonlyArray<string>,
    open?: ProjectRef,
  ) => Stream.Stream<AguiEvent>;
  readonly answer: (toolCallId: string, answers: Answers) => Effect.Effect<void, string>;
  // WARNING: only the reply after the turn's last tool comes back; the rest stays in this conversation.
  readonly asked: (question: string) => Effect.Effect<Consulted>;
  readonly transcript: Effect.Effect<ReadonlyArray<ChatMessage>>;
  readonly conversations: Effect.Effect<Conversations>;
  readonly reopen: (conversation: HeldConversation | null) => Effect.Effect<string | null>;
  readonly nudge: Effect.Effect<void>;
  readonly desktopTurns: Stream.Stream<DesktopTurn>;
  readonly changed: Stream.Stream<string>;
  readonly choices: Stream.Stream<ChatChoices>;
}

type Held = Pick<ChatChoices, "heldOn" | "runsOn" | "turning">;

interface Heard {
  readonly reply: string;
  readonly failed: string | null;
}
const UNHEARD: Heard = { reply: "", failed: null };

const UsageLine = Schema.fromJsonString(
  Schema.Struct({
    at: Schema.String,
    session: Schema.String,
    turn: Schema.Literal("desktop"),
    harness: Schema.String,
    model: Schema.String,
    ...TurnCost.fields,
  }),
);

interface Voice {
  said?: string;
  files?: ReadonlyArray<Staged>;
  news?: FlockBatch;
  open?: ProjectRef;
}

// WARNING: News is written after a board change, so look only once it has settled.
const SETTLE = "3 seconds";

const LOOK_AGAIN = "2 minutes";

// WARNING: ponytail: one prompt-cache lifetime for every harness; a value per harness if one is known to differ.
const WARM = Duration.minutes(5);

export const MANAGER_DEADLINE = Duration.minutes(10);

const HISTORY = 10;

export const refusal: (message: string) => AguiEvent = (message) => ({
  type: "RUN_ERROR",
  runId: "",
  message,
});

const PDF_BYTES = 4 * 1024 * 1024;
const TEXT_BYTES = 100 * 1024;
const strictly = new TextDecoder("utf-8", { fatal: true });
const utf8 = (bytes: Uint8Array) => {
  if (bytes.includes(0)) {
    return null;
  }
  try {
    return strictly.decode(bytes);
  } catch {
    return null;
  }
};

const contentOf = Effect.fnUntraced(function* (
  dir: string,
  text: string,
  about: About | null,
  ids: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const files: Array<Staged> = [];
  for (const id of ids) {
    const held = yield* describeAttachment(dir, id).pipe(Effect.orElseSucceed(() => null));
    if (held === null) {
      return `Desktop no longer has ${Str.split(id, "/").at(-1)}; attach it again.`;
    }
    files.push(held);
  }
  const images: Array<ContentBlock> = [];
  const documents: Array<ContentBlock> = [];
  const texts: Array<ContentBlock> = [];
  let budget = INLINE_BUDGET;
  const fits = (data: string) => {
    if (data.length > budget) {
      return false;
    }
    budget -= data.length;
    return true;
  };
  for (const file of files) {
    const media = shownAs(file.mediaType);
    const read = (path: string) =>
      fs.readFile(path).pipe(Effect.orElseSucceed(() => new Uint8Array()));
    if (media !== undefined) {
      const scaled = yield* scaledCopy(dir, file.id).pipe(Effect.orElseSucceed(() => null));
      const bytes = yield* read(scaled ?? file.path);
      const data = bytes.length <= IMAGE_BYTES && showable(bytes) ? Base64.encode(bytes) : null;
      if (data !== null && fits(data)) {
        images.push({ type: "image", source: { type: "base64", media_type: media, data } });
      }
    } else if (file.mediaType === "application/pdf" && file.size <= PDF_BYTES) {
      const data = Base64.encode(yield* read(file.path));
      if (fits(data)) {
        documents.push({
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data },
          title: file.name,
        });
      }
    } else if (file.size <= TEXT_BYTES && TEXTUAL.test(file.mediaType)) {
      const text = utf8(yield* read(file.path));
      if (text !== null && fits(text)) {
        texts.push({ type: "text", text: `${file.name}:\n\n${text}` });
      }
    }
  }
  const blocks: Array<ContentBlock> = [
    ...(text === "" ? [] : [{ type: "text" as const, text }]),
    ...(about === null ? [] : [{ type: "text" as const, text: aboutNote(about) }]),
    ...(files.length === 0 ? [] : [{ type: "text" as const, text: listing(files) }]),
    ...images,
    ...documents,
    ...texts,
  ];
  return { blocks, files };
});

export const untilStarted = <A, E, R>(start: Effect.Effect<A, E, R>) =>
  Effect.cachedWithTTL(start, (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero));

export const openFlockChat = Effect.fn("FlockChat.open")(function* (opts: {
  readonly drivers: (
    context: DriverContext,
  ) =>
    | Readonly<Record<string, ChatDriver>>
    | Effect.Effect<
        Readonly<Record<string, ChatDriver>>,
        never,
        Scope.Scope | SecureRandom.SecureRandom | FileSystem.FileSystem
      >;
  readonly dir: string;
  readonly conversation: string;
  readonly machines: FlockChat["machines"];
  readonly projects?: FlockChat["projects"];
  readonly proactive: () => boolean;
  readonly machineRule: FlockChat["machineRule"];
  readonly setMachineRule: FlockChat["setMachineRule"];
  readonly standingDirection: FlockChat["standingDirection"];
  readonly setStandingDirection: FlockChat["setStandingDirection"];
  readonly inSync: FlockChat["inSync"];
  readonly searchArtefacts?: FlockChat["searchArtefacts"];
  readonly artefactRunOwner?: FlockChat["artefactRunOwner"];
  readonly helle?: FlockChat["helle"];
  readonly consult?: FlockChat["consult"];
  readonly choice: () => Effect.Effect<
    | { readonly ok: true; readonly choice: Resolved }
    | { readonly ok: false; readonly problem: string },
    never,
    FileSystem.FileSystem | Path.Path
  >;
  readonly offered: (
    harness: string,
  ) => Effect.Effect<
    Offer | { readonly from: "reading" },
    never,
    FileSystem.FileSystem | Path.Path
  >;
  readonly retold: Stream.Stream<unknown>;
  readonly readModels?: (harness: string) => Effect.Effect<void>;
  readonly modelsChanged?: Stream.Stream<unknown>;
  readonly chatHarness: () => ChatHarnessSet;
  readonly setChatHarness: FlockChat["setChatHarness"];
  // WARNING: absent is the Flock's own chat, kept where it always was.
  readonly scope?: ChatScope;
  readonly projectName?: () => string | undefined;
  // WARNING: absent, or no answer, is the chat's own folder.
  readonly workdir?: (
    flock: FlockChat,
  ) => Effect.Effect<
    string | undefined,
    never,
    SecureRandom.SecureRandom | FileSystem.FileSystem | Path.Path
  >;
  // WARNING: absent is a Project's focus; a Task's chat reads its Task context through Desktop.
  readonly focus?: (
    flock: FlockChat,
    told: DescriptionTold,
  ) => Effect.Effect<
    string | undefined,
    never,
    SecureRandom.SecureRandom | FileSystem.FileSystem | Path.Path
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const scope = yield* Effect.scope;
  const random = yield* SecureRandom.SecureRandom;
  const paths = yield* Path.Path;
  const fresh = opts.scope?.kind === "task";
  const home =
    opts.scope === undefined
      ? opts.dir
      : paths.join(
          opts.dir,
          fresh ? "task-chats" : "project-chats",
          opts.scope.installation,
          opts.scope.id,
        );
  yield* fs.makeDirectory(home, { recursive: true });
  const file = paths.join(home, opts.scope === undefined ? "flock-chat.json" : "chat.json");
  // WARNING: a Task's chat is a fresh agent each time it opens, seeded from Task context, never resumed.
  const saved = fresh
    ? Option.none<typeof SessionFile.Type>()
    : yield* fs
        .readFileString(file)
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(SessionFile)), Effect.option);
  let said: string | undefined;
  let open: ProjectRef | undefined;
  let carried: ReadonlyArray<Staged> | undefined;
  let noticed: FlockBatch | undefined;
  let focus: string | undefined;
  let told: DescriptionTold & { readonly session: string } = { session: "", last: undefined };
  const asking = new Map<string, Deferred.Deferred<Answers>>();
  const questions = new Set<string>();
  const clicked = new Map<string, Answers>();
  const services = yield* Effect.context<
    SecureRandom.SecureRandom | FileSystem.FileSystem | Path.Path
  >();
  const run = Effect.runPromiseWith(services);
  let live:
    | { readonly running: Live; readonly scope: Scope.Closeable; readonly choice: Resolved }
    | undefined;
  let turning: Live | undefined;
  let here = home;
  let hereFor: string | undefined;
  const flock: FlockChat = {
    machines: opts.machines,
    projects: opts.projects,
    conversation:
      opts.scope === undefined ? opts.conversation : `${opts.conversation}/${scopeKey(opts.scope)}`,
    ...(opts.scope !== undefined && { scope: opts.scope, projectName: opts.projectName }),
    actionsLog: yield* actionsLog(opts.dir),
    said: () => said,
    openProject: () => open,
    attachments: () => carried,
    uploaded: new Map(),
    machineRule: opts.machineRule,
    setMachineRule: opts.setMachineRule,
    standingDirection: opts.standingDirection,
    setStandingDirection: opts.setStandingDirection,
    inSync: opts.inSync,
    searchArtefacts: opts.searchArtefacts,
    artefactRunOwner: opts.artefactRunOwner,
    helle: opts.helle,
    consult: opts.consult,
    chatHarness: opts.chatHarness,
    chatChoices: Effect.suspend(() =>
      Effect.forEach(
        Arr.filter(Rec.toEntries(drivers), ([, driver]) => driver.installed),
        ([harness]) => readModels(harness),
      ).pipe(Effect.andThen(Effect.suspend(() => accountOf(SubscriptionRef.getUnsafe(held))))),
    ),
    setChatHarness: opts.setChatHarness,
  };
  const usage = (yield* Path.Path).join(opts.dir, "flock-usage.jsonl");
  const desktopTurns = yield* SubscriptionRef.make<DesktopTurn>("ended");
  // WARNING: grows by one key per item spoken of, for as long as Desktop runs.
  const spoken = new Set<string>();
  let resting = false;
  let lastEnded: number | undefined;
  const ask = (toolUseID: string, signal: AbortSignal) => {
    // WARNING: a Desktop turn has nobody to click an answer, so it gets none.
    if (said === undefined) {
      return Promise.resolve(null);
    }
    const early = clicked.get(toolUseID);
    if (early !== undefined) {
      clicked.delete(toolUseID);
      return Promise.resolve(early);
    }
    const answered = Deferred.makeUnsafe<Answers>();
    asking.set(toolUseID, answered);
    return run(
      Deferred.await(answered).pipe(Effect.ensuring(Effect.sync(() => asking.delete(toolUseID)))),
      { signal },
    );
  };
  const provided = opts.drivers({
    dir: home,
    cwd: () => here,
    flock,
    run,
    ask,
    noticed: () => (noticed === undefined ? undefined : flockNewsText(noticed)),
    focus: () => focus,
    placement: () => {
      const rule =
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(opts.machineRule()), (present) => Str.trim(present)),
        ) ?? "";
      return rule === ""
        ? undefined
        : {
            rule,
            machines: Arr.map(opts.machines(), ({ name, local }) => ({
              name,
              local: local === true,
            })),
          };
    },
  });

  const drivers = Effect.isEffect(provided) ? yield* provided : provided;
  const readModels = (harness: string) => opts.readModels?.(harness) ?? Effect.void;

  const start = Effect.fnUntraced(function* (driver: ChatDriver, id: string, choice: Resolved) {
    const session = yield* driver.open(id, choice.model, choice.effort);
    const events = yield* PubSub.unbounded<AguiEvent>();
    let ended: string | null = null;
    const endWith = (why: string) =>
      Effect.suspend(() => {
        ended = why;
        return tell.pipe(Effect.andThen(PubSub.publish(events, refusal(why))));
      });
    yield* session.events.pipe(
      Stream.runForEach((event) => PubSub.publish(events, event)),
      Effect.matchCauseEffect({
        onSuccess: () => endWith(`${choice.harness} ended the Flock chat's session.`),
        onFailure: (cause) => endWith(saidOf(cause)),
      }),
      Effect.forkScoped,
    );
    // WARNING: added after the reader, so it runs first and ends the reader's pending message.
    yield* Effect.addFinalizer(() => session.close);
    return { session, events, ended: () => ended };
  });

  type Live = Effect.Success<ReturnType<typeof start>>;
  let id = Option.isSome(saved) ? saved.value.session : yield* random.uuidV4();
  let heldOn = Option.isSome(saved) ? saved.value.harness : opts.chatHarness().harness;
  const changed = yield* SubscriptionRef.make(id);
  const held = yield* SubscriptionRef.make<Held>({ heldOn, runsOn: null, turning: false });
  const tell: Effect.Effect<void> = Effect.suspend(() =>
    SubscriptionRef.set(held, {
      heldOn,
      runsOn: live?.running.ended() === null ? live.choice : null,
      turning: turning !== undefined,
    }),
  );
  const remember = Effect.suspend(() =>
    fs
      .writeFileString(
        file,
        flow(Schema.encodeResult(SessionFile), Result.getOrThrow)({ session: id, harness: heldOn }),
      )
      .pipe(Effect.andThen(SubscriptionRef.set(changed, id)), Effect.andThen(tell)),
  );
  if (Option.isNone(saved)) {
    yield* remember;
  }
  const warm = Effect.gen(function* () {
    const resolved = yield* opts.choice().pipe(Effect.provideContext(services));
    if (!resolved.ok) {
      return resolved.problem;
    }
    const { choice } = resolved;
    const driver = drivers[choice.harness];
    if (driver === undefined) {
      return `The Flock chat has no driver for ${choice.harness}.`;
    }
    if (!driver.installed) {
      return `${choice.harness} is not installed or not on PATH on this computer`;
    }
    if (
      live !== undefined &&
      live.running.ended() === null &&
      live.choice.harness === choice.harness &&
      live.choice.model === choice.model &&
      live.choice.effort === choice.effort
    ) {
      return live.running;
    }
    yield* switchHarness(choice.harness);
    yield* end;
    // WARNING: once per session, so a resumed one is looked up where it began.
    if (hereFor !== id) {
      hereFor = id;
      here =
        (opts.workdir === undefined
          ? undefined
          : yield* opts.workdir(flock).pipe(Effect.provideContext(services))) ?? home;
    }
    const scope = yield* Scope.make();
    live = { running: yield* start(driver, id, choice).pipe(Scope.provide(scope)), scope, choice };
    yield* tell;
    return live.running;
  });
  const end: Effect.Effect<void> = Effect.suspend(() => {
    const ending = live;
    live = undefined;
    return ending === undefined
      ? Effect.void
      : Scope.close(ending.scope, Exit.void).pipe(Effect.andThen(tell));
  });
  yield* Effect.addFinalizer(() => end);

  const turns = yield* Semaphore.make(1);
  const switchHarness = (harness: string) =>
    Effect.gen(function* () {
      if (harness === heldOn) {
        return;
      }
      yield* end;
      id = yield* random.uuidV4();
      heldOn = harness;
      yield* remember;
    }).pipe(Effect.orDie);

  let nudged = false;
  const nudge: Effect.Effect<void> = Effect.suspend(() => {
    if (nudged) {
      return Effect.void;
    }
    nudged = true;
    return Effect.sleep(SETTLE).pipe(
      Effect.andThen(
        Effect.sync(() => {
          nudged = false;
        }),
      ),
      Effect.andThen(speakFirst),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  });

  // WARNING: a turn its reader dropped is interrupted and seen out, so the next starts clean.
  const turnOn = Effect.fnUntraced(function* (
    running: Live,
    content: string | Array<ContentBlock>,
    voice: Voice,
  ) {
    const heard = yield* PubSub.subscribe(running.events);
    let finished = false;
    yield* Effect.addFinalizer(() =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        lastEnded = now;
        said = undefined;
        open = undefined;
        carried = undefined;
        noticed = undefined;
        focus = undefined;
        turning = undefined;
        questions.clear();
        clicked.clear();
      }).pipe(
        Effect.andThen(tell),
        Effect.andThen(
          finished
            ? Effect.void
            : running.session.interrupt.pipe(
                Effect.andThen(
                  Stream.fromSubscription(heard).pipe(Stream.takeUntil(ends), Stream.runDrain),
                ),
                Effect.timeout("10 seconds"),
                Effect.ignore,
              ),
        ),
        Effect.andThen(nudge),
      ),
    );
    said = voice.said;
    open = voice.open;
    carried = voice.files;
    noticed = voice.said === undefined ? undefined : voice.news;
    if (told.session !== id) {
      told = { session: id, last: undefined };
    }
    focus = yield* (opts.focus ?? projectFocus)(flock, told).pipe(Effect.provideContext(services));
    turning = running;
    yield* tell;
    yield* running.session.offer(content);
    let news = voice.news;
    return Stream.fromSubscription(heard).pipe(
      Stream.takeUntil(ends),
      Stream.tap((event) =>
        Effect.suspend(() => {
          if (event.type === "TOOL_CALL_START" && event.toolCallName === "AskUserQuestion") {
            questions.add(event.toolCallId);
          }
          if (ends(event)) {
            finished = true;
          }
          // WARNING: the model's first event shows it has the message and its News.
          if (news === undefined || event.type === "RUN_STARTED" || ends(event)) {
            return Effect.void;
          }
          const settled = news;
          news = undefined;
          for (const placed of settled.items) {
            spoken.add(newsKey(placed));
          }
          // WARNING: a quick reply's settling runs after this turn's voice has ended.
          return delivered(
            { ...flock, said: () => voice.said, attachments: () => voice.files },
            settled,
          ).pipe(Effect.provideContext(services), Effect.forkIn(scope), Effect.asVoid);
        }),
      ),
    );
  });

  const waiting = heardNews(flock).pipe(
    Effect.map(({ batch }) => batch),
    Effect.provideContext(services),
    Effect.orElseSucceed(() => flockBatch([])),
  );

  let showing: ReturnType<typeof guidedQuestions> = [];
  const refreshQuestions = (batch: FlockBatch) => {
    const next = guidedQuestions(batch);
    if (
      next.length === showing.length &&
      Arr.every(next, (one, i) => one.message.id === showing[i]?.message.id)
    ) {
      return Effect.void;
    }
    showing = next;
    return SubscriptionRef.set(changed, id);
  };

  const speakFirst: Effect.Effect<void> = Effect.gen(function* () {
    if (!opts.proactive() || resting) {
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    const warmCache = lastEnded !== undefined && now - lastEnded < Duration.toMillis(WARM);
    const batch = yield* waiting;
    yield* refreshQuestions(batch);
    const fresh = worthSpeaking(batch, spoken, warmCache);
    if (fresh === null) {
      return;
    }
    const running = yield* warm;
    if (isString(running) || running.ended() !== null) {
      return;
    }
    const before = running.session.lastTurn();
    const choice = live!.choice;
    yield* SubscriptionRef.set(desktopTurns, "started");
    yield* turnOn(running, `${DESKTOP_SAID}\n${flockNewsText(fresh)}`, { news: fresh }).pipe(
      Effect.flatMap(Stream.runDrain),
      Effect.scoped,
      Effect.ensuring(SubscriptionRef.set(desktopTurns, "ended")),
    );
    // WARNING: a turn that failed before the model had its News waits for the next look, not the next nudge.
    resting = Arr.every(fresh.items, (placed) => !spoken.has(newsKey(placed)));
    const result = running.session.lastTurn();
    if (result !== undefined && result !== before) {
      yield* appendJournal(usage, UsageLine, {
        at: yield* nowIso,
        session: id,
        turn: "desktop",
        harness: choice.harness,
        model: choice.model,
        duration_ms: result.duration_ms,
        usage: result.usage,
      });
    }
  }).pipe(turns.withPermitsIfAvailable(1), Effect.provideContext(services), Effect.ignore);

  // WARNING: a fixed look-again for News written after its board change settled; a host push would replace it.
  yield* Effect.sync(() => {
    resting = false;
  }).pipe(Effect.andThen(nudge), Effect.repeat(Schedule.spaced(LOOK_AGAIN)), Effect.forkIn(scope));

  const accountOf = (now: Held) =>
    Effect.forEach(Rec.toEntries(drivers), ([harness, driver]) =>
      opts.offered(harness).pipe(
        Effect.map((offered) => ({
          harness,
          label: harnessName(harness),
          installed: driver.installed,
          offered,
        })),
      ),
    ).pipe(
      Effect.map((harnesses) => ({ ...now, harnesses })),
      Effect.provideContext(services),
    );

  yield* Stream.merge(
    opts.retold.pipe(Stream.tap(() => readModels(opts.chatHarness().harness))),
    opts.modelsChanged ?? Stream.empty,
  ).pipe(
    Stream.runForEach(() => tell),
    Effect.forkScoped,
  );

  const consulting = (question: string) =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(turns.take(1), () => turns.release(1));
      const running = yield* warm;
      if (isString(running)) {
        return { refused: running };
      }
      const ended = running.ended();
      if (ended !== null) {
        return { refused: ended };
      }
      const heard = yield* turnOn(running, `${FLOCK_ASKS}\n${question}`, {});
      const last = yield* Stream.runFold(
        heard,
        () => UNHEARD,
        (sofar, event) =>
          event.type === "TEXT_MESSAGE_CONTENT"
            ? { ...sofar, reply: sofar.reply + event.delta }
            : event.type === "TOOL_CALL_START" || event.type === "TOOL_CALL_RESULT"
              ? { ...sofar, reply: "" }
              : event.type === "RUN_ERROR"
                ? { ...sofar, failed: event.message }
                : sofar,
      );
      const reply = Str.trim(last.reply);
      return last.failed !== null
        ? { refused: last.failed }
        : reply === ""
          ? { refused: "it gave no answer" }
          : { session: id, answer: reply };
    }).pipe(Effect.scoped);

  const conversation: FlockConversation = {
    send: (text, about, now, attachments = [], open) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const content = yield* contentOf(opts.dir, text, about, attachments).pipe(
            Effect.provideContext(services),
          );
          if (isString(content)) {
            return Stream.make(refusal(content));
          }
          if (now && turning !== undefined) {
            yield* turning.session.interrupt;
          }
          yield* Effect.acquireRelease(turns.take(1), () => turns.release(1));
          const running = yield* warm;
          if (isString(running)) {
            return Stream.make(refusal(running));
          }
          const ended = running.ended();
          if (ended !== null) {
            return Stream.make(refusal(ended));
          }
          const news = yield* waiting;
          yield* refreshQuestions(news);
          const voice: Voice = { said: text };
          if (open !== undefined) {
            voice.open = open;
          }
          if (content.files.length > 0) {
            voice.files = content.files;
          }
          if (news.items.length > 0) {
            voice.news = news;
          }
          return yield* turnOn(
            running,
            attachments.length > 0 || about !== null ? content.blocks : text,
            voice,
          );
        }),
      ),
    answer: (toolCallId, answers) =>
      Effect.suspend(() => {
        if (Str.startsWith("escalation:")(toolCallId)) {
          const asked = Option.getOrUndefined(
            Arr.findFirst(showing, (one) => one.message.id === toolCallId),
          );
          if (asked === undefined) {
            return Effect.fail("This Escalation is no longer waiting.");
          }
          return answerEscalation(flock, asked, answers[asked.escalation.question]).pipe(
            Effect.provideContext(services),
            Effect.mapError(reasonOf),
            Effect.ensuring(Effect.flatMap(waiting, refreshQuestions)),
            Effect.asVoid,
          );
        }
        const answered = asking.get(toolCallId);
        if (answered !== undefined) {
          return Deferred.succeed(answered, answers);
        }
        if (questions.has(toolCallId)) {
          clicked.set(toolCallId, answers);
        }
        return Effect.void;
      }),
    asked: (question) =>
      Effect.gen(function* () {
        // WARNING: forked into the chat's own scope, so a Manager past the deadline keeps its turn and its reply lands in its conversation.
        const answering = yield* consulting(question).pipe(Effect.forkIn(scope));
        const ended = yield* Fiber.await(answering).pipe(Effect.timeoutOption(MANAGER_DEADLINE));
        const consulted: Consulted = Option.match(ended, {
          onNone: () => ({ session: id, unanswered: true as const }),
          onSome: Exit.match({
            onSuccess: (answered) => answered,
            onFailure: (cause) => ({
              refused: Cause.hasInterruptsOnly(cause)
                ? "its chat closed before it answered, since its host's Manager now listens; ask again to reach that Manager"
                : `its chat failed before it answered: ${Str.split(Cause.pretty(cause), "\n")[0]}`,
            }),
          }),
        });
        return consulted;
      }),
    transcript: Effect.gen(function* () {
      const kept = yield* drivers[heldOn]?.transcript(id) ?? Effect.succeed([]);
      return [...kept, ...Arr.map(showing, (one) => one.message)];
    }),
    conversations: Effect.suspend(() =>
      Effect.forEach(
        Arr.filter(Rec.toEntries(drivers), ([, driver]) => driver.installed),
        ([harness, driver]) =>
          driver
            .earlier(HISTORY + 1)
            .pipe(Effect.map((sessions) => Arr.map(sessions, (one) => ({ ...one, harness })))),
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map((listed) => ({
          current: id,
          earlier: Arr.filter(listed.flat(), ({ session }) => session !== id)
            .sort((a, b) => b.at - a.at)
            .slice(0, HISTORY),
        })),
      ),
    ),
    // WARNING: a turn under way is interrupted, and its session ends before the next starts.
    reopen: (conversation) =>
      Effect.gen(function* () {
        if (turning !== undefined) {
          yield* turning.session.interrupt;
        }
        return yield* turns.withPermits(1)(
          Effect.gen(function* () {
            const set = opts.chatHarness().harness;
            if (conversation !== null && conversation.harness !== set) {
              const refused = yield* opts.setChatHarness({ harness: conversation.harness });
              if (refused !== null) {
                return refused;
              }
            }
            yield* end;
            id = conversation?.session ?? (yield* random.uuidV4());
            heldOn = conversation?.harness ?? set;
            yield* remember;
            return null;
          }),
        );
      }).pipe(Effect.orDie),
    nudge,
    desktopTurns: SubscriptionRef.changes(desktopTurns),
    changed: SubscriptionRef.changes(changed),
    choices: Stream.unwrap(
      Effect.suspend(() =>
        readModels(opts.chatHarness().harness).pipe(
          Effect.as(SubscriptionRef.changes(held).pipe(Stream.mapEffect(accountOf))),
        ),
      ),
    ),
  };
  return conversation;
});
