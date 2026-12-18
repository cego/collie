import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import { expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import {
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Order,
  Result,
  Stream,
  SubscriptionRef,
} from "effect";
import { HostRefused } from "../src/board-model";
import type { SharedSetting } from "../src/board-model";
import {
  desktopChange,
  editSetting,
  editSettings,
  flockReach,
  NO_FLOCK_SETTINGS,
  settingSections,
  syncPill,
  takeFrom,
} from "../desktop/src/shared/flock-settings";
import type { FlockSettings, Reached } from "../desktop/src/shared/flock-settings";
import {
  definitionsSync,
  flockSync,
  readFlockSettings,
  writeFlockSettings,
} from "../desktop/src/bun/flock-settings";
import type { FlockDefinitions } from "../desktop/src/bun/flock-settings";
import type { SharedDefinition } from "../src/definitions-model";
import { latestEdits } from "../src/flock-settings";
import { epochMs } from "../src/time";
import { settingStored } from "../src/settings";
import {
  applyChange,
  carryIntoFlock,
  changeSettings,
  heldSettings,
  readSettings,
  writeSettings,
} from "../desktop/src/bun/settings";
import type { Offers } from "../desktop/src/bun/settings";

const at = (hour: number) => `2026-10-07T${pipe_(String(hour), Str.padStart(2, "0"))}:00:00.000Z`;
const set = (key: string, value: SharedSetting["value"], hour: number) => ({
  key,
  value,
  at: at(hour),
});

test("unreadable Flock settings refuse reads, carry-over and writes without replacing the saved bytes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-settings-" });
      expect(yield* readFlockSettings(dir)).toEqual(NO_FLOCK_SETTINGS);
      for (const text of ["{broken", '{"settings":42}']) {
        yield* fs.writeFileString(`${dir}/flock-settings.json`, text);
        yield* writeSettings(dir, { machineRule: "Keep this rule", proactive: false });
        expect(Result.isFailure(yield* Effect.result(readFlockSettings(dir)))).toBe(true);
        expect(Result.isFailure(yield* Effect.result(carryIntoFlock(dir, at(12))))).toBe(true);
        expect(
          Result.isFailure(yield* Effect.result(writeFlockSettings(dir, NO_FLOCK_SETTINGS))),
        ).toBe(true);
        expect(yield* fs.readFileString(`${dir}/flock-settings.json`)).toBe(text);
        expect(yield* readSettings(dir)).toEqual({
          machineRule: "Keep this rule",
          proactive: false,
        });
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  ));

test("the latest edit of each key wins, a removal is an edit, and a tie keeps what is held", () => {
  const held = [
    set("a", "old", 9),
    set("b", "mine", 11),
    set("c", "held", 9),
    set("d", "only mine", 9),
  ];
  const has = [
    set("a", null, 10),
    set("b", "theirs", 10),
    set("c", "other", 9),
    set("e", "theirs", 8),
  ];

  expect(latestEdits(held, has, (one) => one.key)).toEqual({
    take: [set("a", null, 10), set("e", "theirs", 8)],
    give: [set("b", "mine", 11), set("d", "only mine", 9)],
  });
});

test("the first sync takes a key set on only one Machine from it", () => {
  const { flock, give } = takeFrom(NO_FLOCK_SETTINGS, "vm-a", [set("model", "sonnet", 9)]);

  expect(flock.settings.model).toEqual({
    value: "sonnet",
    at: at(9),
    from: "vm-a",
    differed: false,
  });
  expect(give).toEqual([]);
  expect(takeFrom(flock, "vm-b", []).give).toEqual([set("model", "sonnet", 9)]);
});

test("a key set differently on several Machines takes the latest, and says where from", () => {
  const first = takeFrom(NO_FLOCK_SETTINGS, "vm-a", [set("output_submit", "tool", 9)]).flock;
  const { flock, give } = takeFrom(first, "vm-b", [set("output_submit", "file", 11)]);

  expect(flock.settings.output_submit).toMatchObject({
    value: "file",
    from: "vm-b",
    differed: true,
  });
  expect(give).toEqual([]);
  const later = takeFrom(flock, "vm-a", [set("output_submit", "tool", 12)]).flock;
  expect(later.settings.output_submit).toMatchObject({
    value: "tool",
    from: "vm-a",
    differed: false,
  });
  expect(takeFrom(flock, "vm-a", [set("output_submit", "tool", 9)]).give).toEqual([
    set("output_submit", "file", 11),
  ]);
  const older = takeFrom(flock, "vm-c", [set("output_submit", "tool", 8)]);
  expect(older.flock.settings.output_submit).toMatchObject({ value: "file", from: "vm-b" });
  expect(older.give).toEqual([set("output_submit", "file", 11)]);
});

test("an edit in Desktop is the latest, is checked as the CLI checks it, and differs from nothing", () => {
  const first = takeFrom(NO_FLOCK_SETTINGS, "vm-a", [set("output_submit", "tool", 9)]).flock;
  const edited = editSetting(first, "max_iterations", " 8 ", at(12));
  expect(edited).toMatchObject({
    settings: { max_iterations: { value: 8, at: at(12), from: "Desktop", differed: false } },
  });
  expect(editSetting(first, "max_iterations", "eight", at(12))).toEqual({
    refused: 'max_iterations has to be a whole number, not "eight"',
  });
  // WARNING: A cleared setting is an edit too: it unsets the key on every Machine.
  expect(editSetting(first, "output_submit", "", at(12))).toMatchObject({
    settings: { output_submit: { value: null, from: "Desktop" } },
  });
});

test("Settings shows every setting with its control, its value and its default", () => {
  const flock = takeFrom(NO_FLOCK_SETTINGS, "vm-a", [
    set("output_submit", "tool", 9),
    set("models.claude", ["claude-x"], 9),
    set("quiet_ms", 90_000, 9),
  ]).flock;
  const sections = settingSections(
    takeFrom(flock, "vm-b", [set("output_submit", "file", 11)]).flock,
    {},
    epochMs(at(12)),
    "UTC",
  );
  const rows = Arr.flatMap(sections, (section) => section.rows);
  const row = (key: string, shared = true) =>
    Option.getOrUndefined(Arr.findFirst(rows, (one) => one.key === key && one.shared === shared));

  expect(Arr.map(sections, (section) => section.group)).toEqual([
    "Agents",
    "Runs",
    "Board",
    "Chat",
    "Notifications",
  ]);
  expect(row("output_submit")).toMatchObject({
    label: "How agents hand in their Output",
    kind: "choice",
    choices: ["file", "tool"],
    value: "file",
    fallback: "tool",
    set: true,
  });
  expect(row("max_iterations")).toMatchObject({
    kind: "number",
    value: "",
    fallback: "5",
    set: false,
    edit: null,
  });
  expect(row("quiet_ms")).toMatchObject({
    value: "1.5",
    fallback: "10",
    unit: "minutes",
    defaultSaid: "Default: 10 minutes",
  });
  expect(row("effort")).toMatchObject({ defaultSaid: "Unset: the harness decides" });
  expect(row("claude_auto_compact_window")).toMatchObject({
    group: "Agents",
    kind: "text",
    value: "",
    fallback: "300000",
    unit: "tokens",
    defaultSaid: "Default: 300000 tokens",
  });
  expect(editSetting(flock, "claude_auto_compact_window", "50000", at(12))).toEqual({
    refused:
      'claude_auto_compact_window has to be a whole number of tokens from 100000 to 1000000, or auto, not "50000"',
  });
  expect(row("models.claude")).toMatchObject({ value: "claude-x" });
  expect(row("proactive")).toMatchObject({ kind: "boolean", shared: true });
  expect(Arr.map(rows, (one) => one.key)).not.toContain("gitlab_host");
});

test("Zoom and Record timing are the rows kept on this computer, and the Flock chat's rule and switch are every Machine's", () => {
  const rows = Arr.flatMap(
    settingSections(NO_FLOCK_SETTINGS, { zoom: 1.1 }, epochMs(at(12)), "UTC"),
    (section) => section.rows,
  );
  const row = (key: string) => Option.getOrUndefined(Arr.findFirst(rows, (one) => one.key === key));

  expect(Arr.filter(rows, (one) => !one.shared)).toEqual([
    expect.objectContaining({
      key: "zoom",
      group: "Board",
      value: "110%",
      set: true,
      edit: "Saved on this computer",
    }),
    expect.objectContaining({ key: "record_timing", group: "Board", value: "off", set: false }),
  ]);
  expect(desktopChange("record_timing", "on")).toEqual({ recordTiming: true });
  expect(desktopChange("record_timing", "")).toEqual({ recordTiming: false });
  expect(
    Arr.map(
      Arr.filter(rows, (one) => one.group === "Chat"),
      ({ key, shared }) => [key, shared],
    ),
  ).toEqual([
    ["flock_chat.proactive", true],
    ["machine_rule", true],
    ["standing_direction", true],
    ["proactive", true],
  ]);
  expect(row("standing_direction")).toMatchObject({
    multiline: true,
    set: false,
    defaultSaid: "Unset: nothing kept",
  });
  expect(row("machine_rule")).toMatchObject({
    multiline: true,
    set: false,
    defaultSaid: "Unset: no rule",
  });
  expect(row("fallbacks")!.sub).toBe("Who does the work");
  expect(row("trust")!.sub).toBe("What agents may do");
  expect(row("idle_close_ms")!.sub).toBe("Context and patience");
  expect(row("agent_profile")!.sub).toBe("Advanced");
  expect(row("release.approval_channel")!.sub).toBe("Release approvals");
  expect(row("notifications.run-done")!.sub).toBe("Toasts");
  expect(row("max_iterations")!.sub).toBe("");
  expect(
    Arr.dedupe(
      Arr.map(
        Arr.filter(rows, (one) => one.group === "Agents"),
        ({ sub }) => sub,
      ),
    ),
  ).toEqual(["Who does the work", "What agents may do", "Context and patience", "Advanced"]);
});

test("a row taken over a different value at the first sync says where from, then only its last edit", () => {
  const edit = (flock: FlockSettings) =>
    Option.getOrThrow(
      Arr.findFirst(
        Arr.flatMap(settingSections(flock, {}, epochMs(at(13)), "UTC"), (section) => section.rows),
        (row) => row.key === "output_submit",
      ),
    ).edit;
  const first = takeFrom(NO_FLOCK_SETTINGS, "vm-a", [set("output_submit", "tool", 9)]).flock;
  const differed = takeFrom(first, "vm-b", [set("output_submit", "file", 11)]).flock;

  expect(edit(first)).toBe("Last edit: vm-a · 09:00");
  expect(edit(differed)).toBe("Taken from vm-b over a different value at the first sync");
  expect(edit(takeFrom(differed, "vm-a", [set("output_submit", "tool", 12)]).flock)).toBe(
    "Last edit: vm-a · 12:00",
  );
  expect(edit(NO_FLOCK_SETTINGS)).toBeNull();
});

test("a save says how far it reached, from each Machine's latest sync", () => {
  const live = (name: string) => ({ name, state: "live" as const, settings: { failed: null } });
  const healthy = [live("laptop"), live("vm-build"), live("vm-gpu"), live("old-mini")];
  const outOfReach = [
    ...Arr.take(healthy, 3),
    { name: "old-mini", state: "unreachable" as const, settings: { failed: "timed out" } },
  ];

  expect(flockReach(true, healthy)).toEqual({ said: "Given to all 4 Machines", tone: "ok" });
  expect(syncPill(true, healthy)).toEqual({ said: "In sync with all 4 Machines", tone: "ok" });

  expect(flockReach(true, outOfReach)).toEqual({
    said: "Given to 3 of 4 · old-mini gets it when it connects",
    tone: "warn",
  });
  expect(syncPill(true, outOfReach)).toEqual({
    said: "In sync with 3 of 4 · old-mini out of reach",
    tone: "warn",
  });

  expect(flockReach(false, healthy)).toEqual({
    refused: "Not set: the Flock's settings could not be read",
  });
  expect(syncPill(false, healthy)).toEqual({
    said: "Showing the Flock's settings as last read",
    tone: "warn",
  });
});

test("a live Machine with no settings exchange is still waiting for the saved edit", () => {
  expect(flockReach(true, [{ name: "laptop", state: "live", settings: null }])).toEqual({
    said: "Given to 0 of 1 · laptop gets it when it connects",
    tone: "warn",
  });
  expect(syncPill(true, [{ name: "laptop", state: "live", settings: null }])).toEqual({
    said: "In sync with 0 of 1 · laptop behind",
    tone: "warn",
  });
});

test("a value with a consequence says it on its row, and asks nothing", () => {
  const hint = (key: string, typed: string) => {
    const edited = editSetting(NO_FLOCK_SETTINGS, key, typed, at(12));
    if ("refused" in edited) {
      throw new Error(edited.refused);
    }
    return Option.getOrThrow(
      Arr.findFirst(
        Arr.flatMap(settingSections(edited, {}, 0), (section) => section.rows),
        (row) => row.key === key,
      ),
    ).hint;
  };

  expect(hint("permissions", "bypass")).toBe(
    "No one reviews an agent's tool calls: every Machine's agents run what they choose.",
  );
  expect(hint("compact_at_tokens", "0")).toBe("Compaction between pieces of work is off.");
  expect(hint("quiet_ms", "0")).toBe(
    "A quiet agent is never nudged; it waits as long as it takes.",
  );
  expect(hint("models.pi", "openai-codex/gpt-6.1-sol, gpt-6")).toBe(
    'Pi runs a model written provider/model, such as openai-codex/gpt-6.1-sol, so it cannot run "gpt-6".',
  );
  expect(hint("models.pi", "openai-codex/gpt-6.1-sol")).toBeNull();
  expect(hint("permissions", "auto")).toBeNull();
  expect(hint("quiet_ms", "15")).toBeNull();
});

test("a duration typed in minutes is the Flock's in milliseconds, and Reset unsets it", () => {
  const quiet = (flock: FlockSettings) =>
    Option.getOrUndefined(
      Arr.findFirst(
        Arr.flatMap(settingSections(flock, {}, 0), (section) => section.rows),
        (row) => row.key === "quiet_ms",
      ),
    )!;
  const typed = settingStored("quiet_ms", "15");
  if ("refused" in typed) {
    throw new Error(typed.refused);
  }
  const edited = editSetting(NO_FLOCK_SETTINGS, "quiet_ms", typed.stored, at(12));
  if ("refused" in edited) {
    throw new Error(edited.refused);
  }

  expect(edited.settings.quiet_ms!.value).toBe(900_000);
  expect(quiet(edited)).toMatchObject({ value: "15", set: true });
  const reset = editSetting(edited, "quiet_ms", "", at(13));
  if ("refused" in reset) {
    throw new Error(reset.refused);
  }
  expect(quiet(reset)).toMatchObject({ value: "", fallback: "10", set: false });
});

test("a Machine's GitLab host, a value its setting refuses and a setting this release retired are not the Flock's", () => {
  const { flock } = takeFrom(NO_FLOCK_SETTINGS, "vm-a", [
    set("gitlab_host", "gitlab.elsewhere.com", 9),
    set("output_submit", "everywhere", 9),
    set("agent_sessions", "ticket", 9),
    set("slice_path", "on", 9),
    set("model", "sonnet", 9),
    set("claude_auto_compact_window", 50_000, 9),
  ]);
  expect(Rec.keys(flock.settings)).toEqual(["model"]);
});

test("the agent profile is one shared JSON text: an edit is checked, synced as written, and typed over lines", () => {
  const profile = '{"*": {"env": {"TOKEN": {"file": "~/.secrets/token"}}}}';
  const edited = editSetting(NO_FLOCK_SETTINGS, "agent_profile", profile, at(12));
  if ("refused" in edited) {
    throw new Error(edited.refused);
  }
  expect(takeFrom(edited, "vm-a", []).give).toEqual([
    { key: "agent_profile", value: profile, at: at(12) },
  ]);
  expect(
    editSetting(
      NO_FLOCK_SETTINGS,
      "agent_profile",
      '{"*": {"claude": {"disableAllHooks": true}}}',
      at(12),
    ),
  ).toEqual({ refused: "*.claude.disableAllHooks would switch off Collie's own hooks" });
  const row = Option.getOrUndefined(
    Arr.findFirst(
      Arr.flatMap(settingSections(edited, {}, 0), ({ rows }) => rows),
      ({ key }) => key === "agent_profile",
    ),
  );
  expect(row).toMatchObject({ value: profile, multiline: true, shared: true });
});

const machine = (name: string, held: ReadonlyArray<SharedSetting>, meanwhile = Effect.void) => {
  const asked: Array<ReadonlyArray<SharedSetting>> = [];
  let has = [...held];
  const answer = () => ({ settings: has, flock: null });
  const door = {
    settings: meanwhile.pipe(Effect.map(answer)),
    setSettings: ({ settings }: { settings: ReadonlyArray<SharedSetting> }) =>
      Effect.sync(() => {
        asked.push(settings);
        for (const given of settings) {
          const own = Option.getOrUndefined(Arr.findFirst(has, ({ key }) => key === given.key));
          if (own === undefined || own.at < given.at) {
            has = [...Arr.filter(has, ({ key }) => key !== given.key), given];
          }
        }
        return answer();
      }),
  };
  return { name, door, asked };
};

const syncer = (
  flock: SubscriptionRef.SubscriptionRef<FlockSettings>,
  ...machines: Array<Machine>
) => syncerTelling(flock, () => Effect.void, ...machines);

const syncerTelling = (
  flock: SubscriptionRef.SubscriptionRef<FlockSettings>,
  told: (machine: Machine, failed: string | null) => Effect.Effect<void>,
  ...machines: Array<Machine>
) =>
  flockSync({
    flock,
    machines: () => machines,
    save: () => Effect.void,
    request: Effect.succeed("r"),
    told,
  });

type Machine = ReturnType<typeof machine>;

test("saving one setting or an agent choice waits for a fresh exchange before acknowledging delivery", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const changes of [
        [{ key: "output_submit", value: "tool" }],
        [
          { key: "harness", value: "pi" },
          { key: "model", value: "default" },
          { key: "effort", value: "" },
        ],
      ]) {
        const flock = yield* SubscriptionRef.make(NO_FLOCK_SETTINGS);
        const entered = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        let wait = false;
        const vm = machine(
          "laptop",
          [],
          Effect.suspend(() =>
            wait
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(released)))
              : Effect.void,
          ),
        );
        let reached: Reached = {
          name: "laptop",
          state: "live",
          settings: { failed: null },
        };
        const sync = yield* flockSync({
          flock,
          machines: () => [vm],
          save: () => Effect.void,
          request: Effect.succeed("fresh"),
          told: (_, failed) =>
            Effect.sync(() => {
              reached = { ...reached, settings: { failed } };
            }),
        });
        yield* sync.syncOn(vm);
        wait = true;
        const saving = yield* Effect.forkChild(sync.edit(changes, at(12)));
        yield* Deferred.await(entered);
        yield* Effect.yieldNow;
        expect(saving.pollUnsafe()).toBeUndefined();
        expect(flockReach(true, [reached])).toMatchObject({ tone: "warn" });
        expect(vm.asked).toEqual([[]]);
        yield* Deferred.succeed(released, undefined);
        yield* Fiber.join(saving);
        expect(flockReach(true, [reached])).toEqual({
          said: "Given to all 1 Machines",
          tone: "ok",
        });
        expect(vm.asked.at(-1)).toEqual(
          Arr.map(changes, ({ key, value }) => ({ key, value: value || null, at: at(12) })),
        );
      }
    }),
  ));

test("a key removed from the Flock's settings leaves the shared file, and restoring it reads the same entry back", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-settings-" });
      const retired = { value: "ticket", at: at(9), from: "vm", differed: true };
      const trust = { value: "never", at: at(10), from: "Desktop", differed: false };
      const held: FlockSettings = { settings: { agent_sessions: retired, trust }, synced: ["vm"] };
      yield* writeFlockSettings(dir, held);
      const flock = yield* SubscriptionRef.make(yield* readFlockSettings(dir));
      const sync = yield* flockSync({
        flock,
        machines: () => [],
        save: (saved) => writeFlockSettings(dir, saved).pipe(Effect.provide(BunServices.layer)),
        request: Effect.succeed("r"),
        told: () => Effect.void,
      });
      expect(yield* sync.remove("agent_sessions")).toEqual(retired);
      expect(yield* readFlockSettings(dir)).toEqual({ settings: { trust }, synced: ["vm"] });
      expect(Result.isFailure(yield* Effect.result(sync.remove("agent_sessions")))).toBe(true);
      yield* sync.restore("agent_sessions", retired);
      expect(yield* readFlockSettings(dir)).toEqual(held);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  ));

test("an agent choice is validated and given to a Machine as one save, preserving fallbacks", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const before = editSetting(NO_FLOCK_SETTINGS, "fallbacks", "codex", at(9));
      if ("refused" in before) {
        throw new Error(before.refused);
      }
      const edited = editSettings(
        before,
        [
          { key: "harness", value: "pi" },
          { key: "model", value: "default" },
          { key: "effort", value: "" },
        ],
        at(12),
      );
      if ("refused" in edited) {
        throw new Error(edited.refused);
      }
      const flock = yield* SubscriptionRef.make(edited);
      const vm = machine("vm", [set("fallbacks", ["codex"], 9)]);
      const { syncOn } = yield* syncer(flock, vm);
      yield* syncOn(vm);
      expect(vm.asked).toEqual([
        [set("harness", "pi", 12), set("model", "default", 12), set("effort", null, 12)],
      ]);
      expect((yield* SubscriptionRef.get(flock)).settings.fallbacks?.value).toEqual(["codex"]);
      expect(
        editSettings(
          before,
          [
            { key: "model", value: "default" },
            { key: "harness", value: "missing" },
          ],
          at(12),
        ),
      ).toMatchObject({ refused: expect.stringContaining("harness") });
      expect(before.settings.model).toBeUndefined();
    }),
  ));

test("a Machine is synced through its host: given what it lacks, and asked even with nothing to give", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const edited = editSetting(NO_FLOCK_SETTINGS, "output_submit", "tool", at(12));
      if ("refused" in edited) {
        return yield* Effect.die(edited.refused);
      }
      const flock = yield* SubscriptionRef.make(edited);
      const vmA = machine("vm-a", [set("model", "sonnet", 9)]);
      const { syncOn } = yield* syncer(flock, vmA);

      yield* syncOn(vmA);
      expect(vmA.asked).toEqual([[set("output_submit", "tool", 12)]]);
      expect(
        Arr.sort(Rec.keys((yield* SubscriptionRef.get(flock)).settings), Order.String),
      ).toEqual(["model", "output_submit"]);
      yield* syncOn(vmA);
      expect(vmA.asked).toEqual([[set("output_submit", "tool", 12)], []]);
    }),
  ));

test("an edit made in Desktop during a sync survives it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const flock = yield* SubscriptionRef.make(NO_FLOCK_SETTINGS);
      const editing = SubscriptionRef.update(flock, (now) => {
        const edited = editSetting(now, "max_iterations", "8", at(14));
        return "refused" in edited ? now : edited;
      });
      const vmA = machine("vm-a", [set("model", "sonnet", 9)], editing);
      const { syncOn } = yield* syncer(flock, vmA);

      yield* syncOn(vmA);
      const after = yield* SubscriptionRef.get(flock);
      expect(after.settings.max_iterations).toMatchObject({ value: 8, from: "Desktop" });
      expect(after.settings.model).toMatchObject({ value: "sonnet", from: "vm-a" });
    }),
  ));

test("an edit taken from one Machine goes on to every other connected Machine", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const flock = yield* SubscriptionRef.make(NO_FLOCK_SETTINGS);
      const vmA = machine("vm-a", []);
      const vmB = machine("vm-b", []);
      const { syncOn, syncEvery } = yield* syncer(flock, vmA, vmB);
      yield* syncEvery();

      yield* vmA.door.setSettings({ settings: [set("model", "haiku", 15)] });
      yield* syncOn(vmA);
      expect(vmB.asked.at(-1)).toEqual([set("model", "haiku", 15)]);
    }),
  ));

test("each sync tells how it ended for its Machine: synced, or failed in its host's words", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const flock = yield* SubscriptionRef.make(NO_FLOCK_SETTINGS);
      const told: Array<readonly [string, string | null]> = [];
      const vmA = machine("vm-a", []);
      const vmB = machine("vm-b", [], Effect.die(new HostRefused({ reason: "no such operation" })));
      const { syncOn } = yield* syncerTelling(
        flock,
        (one, failed) => Effect.sync(() => void told.push([one.name, failed])),
        vmA,
        vmB,
      );

      expect(yield* syncOn(vmA)).toBeNull();
      expect(yield* syncOn(vmB)).toBe("no such operation");
      expect(told).toEqual([
        ["vm-a", null],
        ["vm-b", "no such operation"],
      ]);
    }),
  ));

const definer = (name: string, held: ReadonlyArray<SharedDefinition>, refused?: string) => {
  const asked: Array<ReadonlyArray<SharedDefinition>> = [];
  let has = [...held];
  const door = {
    sharedDefinitions:
      refused === undefined
        ? Effect.sync(() => has)
        : Effect.fail(new HostRefused({ reason: refused })),
    setSharedDefinitions: ({ definitions }: { definitions: ReadonlyArray<SharedDefinition> }) =>
      Effect.sync(() => {
        asked.push(definitions);
        for (const given of definitions) {
          const own = Option.getOrUndefined(Arr.findFirst(has, ({ path }) => path === given.path));
          if (own === undefined || own.at < given.at) {
            has = [...Arr.filter(has, ({ path }) => path !== given.path), given];
          }
        }
        return has;
      }),
  };
  return { name, door, asked };
};
type Definer = ReturnType<typeof definer>;

const defined = (path: string, base64: string | null, hour: number) => ({
  path,
  base64,
  at: at(hour),
});

const definitionsSyncer = (
  flock: SubscriptionRef.SubscriptionRef<FlockDefinitions>,
  told: (machine: Definer, failed: string | null) => Effect.Effect<void>,
  ...machines: Array<Definer>
) =>
  definitionsSync({
    flock,
    machines: () => machines,
    save: () => Effect.void,
    request: Effect.succeed("r"),
    told,
  });

test("a definition taken from one Machine is given to the next connected Machine", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const flock = yield* SubscriptionRef.make<FlockDefinitions>({});
      const plan = defined("workflows/plan.workflow.ts", "export default 1", 10);
      const vmA = definer("vm-a", [plan]);
      const vmB = definer("vm-b", []);
      const { syncOn } = yield* definitionsSyncer(flock, () => Effect.void, vmA, vmB);

      yield* syncOn(vmA);
      expect(vmB.asked).toEqual([[plan]]);
      expect((yield* SubscriptionRef.get(flock))["workflows/plan.workflow.ts"]).toEqual({
        base64: "export default 1",
        at: at(10),
        from: "vm-a",
      });
    }),
  ));

test("a Machine's newer edit of a definition wins over the copy Desktop holds", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const path = "personas/builder.md";
      const flock = yield* SubscriptionRef.make<FlockDefinitions>({
        [path]: { base64: "held", at: at(9), from: "vm-b" },
      });
      const vmA = definer("vm-a", [defined(path, "edited on vm-a", 11)]);
      const { syncOn } = yield* definitionsSyncer(flock, () => Effect.void, vmA);

      yield* syncOn(vmA);
      expect(vmA.asked).toEqual([]);
      expect((yield* SubscriptionRef.get(flock))[path]).toEqual({
        base64: "edited on vm-a",
        at: at(11),
        from: "vm-a",
      });
    }),
  ));

test("a host that refuses the definitions leaves its Machine failed in its words, and the others still sync", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const flock = yield* SubscriptionRef.make<FlockDefinitions>({
        "workflows/plan.md": { base64: "plan", at: at(8), from: "Desktop" },
      });
      const told: Array<readonly [string, string | null]> = [];
      const vmA = definer("vm-a", [], "no such operation");
      const vmB = definer("vm-b", []);
      const { syncEvery } = yield* definitionsSyncer(
        flock,
        (one, failed) => Effect.sync(() => void told.push([one.name, failed])),
        vmA,
        vmB,
      );

      yield* syncEvery();
      expect(
        Arr.sort(
          told,
          Order.mapInput(Order.String, ([name]: readonly [string, string | null]) => name),
        ),
      ).toEqual([
        ["vm-a", "no such operation"],
        ["vm-b", null],
      ]);
      expect(vmB.asked).toEqual([[defined("workflows/plan.md", "plan", 8)]]);
    }),
  ));

test("a Machine rule and a quiet Flock chat an earlier Desktop kept as its own are carried into the Flock once", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-settings-" });
      const rule = "Frontend work is on the laptop, everything else is on the vm";
      yield* fs.writeFileString(
        `${dir}/settings.json`,
        `{"proactive":false,"machineRule":"${rule}","zoom":1.25}`,
      );

      const carried = yield* carryIntoFlock(dir, at(12));
      expect(carried.settings).toEqual({
        machine_rule: { value: rule, at: at(12), from: "Desktop", differed: false },
        "flock_chat.proactive": { value: false, at: at(12), from: "Desktop", differed: false },
      });
      expect(yield* readFlockSettings(dir)).toEqual(carried);
      expect(yield* readSettings(dir)).toEqual({ zoom: 1.25 });

      expect(yield* carryIntoFlock(dir, at(13))).toEqual(carried);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  ));

test("Zoom is this computer's, under Board, 100% until set, and kept as a number", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const zoom = (zoom?: number) =>
        Option.getOrUndefined(
          Arr.findFirst(
            Option.getOrUndefined(
              Arr.findFirst(
                settingSections(NO_FLOCK_SETTINGS, { ...(zoom && { zoom }) }, 0),
                (section) => section.group === "Board",
              ),
            )!.rows,
            (row) => row.key === "zoom",
          ),
        )!;
      expect(zoom()).toMatchObject({
        kind: "choice",
        choices: ["80%", "90%", "100%", "110%", "125%", "150%"],
        value: "100%",
        fallback: "100%",
        set: false,
        shared: false,
        defaultSaid: "Default: 100%, the size of your other apps",
      });
      expect(zoom(1.25)).toMatchObject({ value: "125%", set: true });
      expect(desktopChange("zoom", "125%")).toEqual({ zoom: 1.25 });
      expect(desktopChange("zoom", "")).toEqual({ zoom: 1 });

      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-settings-" });
      yield* writeSettings(dir, { proactive: true, zoom: 0.9 });
      expect((yield* readSettings(dir)).zoom).toBe(0.9);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  ));

test("the Flock chat's width is kept on this computer beside Zoom, a reset unsets it, and a file from before it reads unset", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-settings-" });
      const held = yield* heldSettings(dir, () => NO_FLOCK_SETTINGS);
      yield* held.save({ zoom: 1.25 });
      yield* held.save({ chatWidth: 640 });
      expect(yield* readSettings(dir)).toEqual({ zoom: 1.25, chatWidth: 640 });

      yield* held.save({ chatWidth: null });
      expect(yield* readSettings(dir)).toEqual({ zoom: 1.25 });

      yield* fs.writeFileString(`${dir}/settings.json`, '{"proactive":true}');
      expect((yield* readSettings(dir)).chatWidth).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  ));

test("the Flock chat's model is checked as a Run's is, with the Flock's extra models, and a refusal keeps nothing", () => {
  const before = { proactive: true, chatModel: "sonnet" };
  const refused = changeSettings(before, NO_FLOCK_SETTINGS, { chatModel: "gpt-6.1-sol" });
  expect(refused).toEqual({
    refused: expect.stringContaining('"gpt-6.1-sol" is not a model claude takes'),
  });
  expect("refused" in refused && refused.refused).toContain("opus, sonnet");
  expect(changeSettings(before, NO_FLOCK_SETTINGS, { chatModel: "haiku" })).toEqual({
    proactive: true,
    chatModel: "haiku",
  });
  const extra = takeFrom(NO_FLOCK_SETTINGS, "vm-a", [
    set("models.claude", ["proxy-large"], 9),
  ]).flock;
  expect(changeSettings(before, extra, { chatModel: "proxy-large" })).toMatchObject({
    chatModel: "proxy-large",
  });
  expect(changeSettings(before, NO_FLOCK_SETTINGS, { chatModel: "" })).toEqual({ proactive: true });
  expect(changeSettings(before, NO_FLOCK_SETTINGS, { chatHarness: "opencode" })).toEqual({
    proactive: true,
    chatHarness: "opencode",
  });
  expect(changeSettings(before, NO_FLOCK_SETTINGS, { chatHarness: "antigravity" })).toEqual({
    proactive: true,
    chatHarness: "antigravity",
  });
  expect(changeSettings(before, NO_FLOCK_SETTINGS, { chatHarness: "gemini" })).toEqual({
    refused: expect.stringContaining('"gemini"'),
  });
  expect(changeSettings({ chatModel: "gone" }, NO_FLOCK_SETTINGS, { zoom: 1.25 })).toEqual({
    zoom: 1.25,
    chatModel: "gone",
  });
});

test("choosing another harness for the Flock chat clears its model, and the same harness keeps it", () => {
  const before = { proactive: true, chatHarness: "claude", chatModel: "sonnet" };
  expect(applyChange(before, { chatHarness: "pi" })).toEqual({
    proactive: true,
    chatHarness: "pi",
  });
  expect(applyChange(before, { chatHarness: "claude" })).toEqual(before);
  expect(applyChange(before, { chatHarness: "pi", chatModel: "openai-codex/gpt-6.1-sol" })).toEqual(
    { proactive: true, chatHarness: "pi", chatModel: "openai-codex/gpt-6.1-sol" },
  );
  expect(applyChange({ proactive: true, chatModel: "sonnet" }, { chatHarness: "claude" })).toEqual({
    proactive: true,
    chatHarness: "claude",
    chatModel: "sonnet",
  });
});

test("the Flock chat's harness and model are kept on this computer, and a file from before them still reads", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-settings-" });
      yield* writeSettings(dir, { proactive: true, chatHarness: "claude", chatModel: "sonnet" });
      expect(yield* readSettings(dir)).toEqual({
        proactive: true,
        chatHarness: "claude",
        chatModel: "sonnet",
      });
      yield* fs.writeFileString(`${dir}/settings.json`, '{"proactive":true,"machineRule":"vm"}');
      expect(yield* readSettings(dir)).toEqual({ proactive: true, machineRule: "vm" });
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  ));

test("Pi is offered for the Flock chat and checks a provider-qualified model", () => {
  expect(
    changeSettings({ proactive: true }, NO_FLOCK_SETTINGS, {
      chatHarness: "pi",
      chatModel: "openai-codex/gpt-6.1-sol",
    }),
  ).toEqual({ proactive: true, chatHarness: "pi", chatModel: "openai-codex/gpt-6.1-sol" });
  expect(
    changeSettings({ proactive: true, chatHarness: "pi" }, NO_FLOCK_SETTINGS, {
      chatModel: "gpt-6.1-sol",
    }),
  ).toEqual({ refused: expect.stringContaining("provider/model") });
});

test("the Flock chat's effort is kept beside its harness and model, an empty one unsets it, and a file from before it reads unset", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-settings-" });
      yield* writeSettings(dir, { proactive: true, chatHarness: "claude", chatEffort: "high" });
      expect(yield* readSettings(dir)).toEqual({
        proactive: true,
        chatHarness: "claude",
        chatEffort: "high",
      });
      yield* fs.writeFileString(`${dir}/settings.json`, '{"proactive":true,"chatModel":"sonnet"}');
      expect(yield* readSettings(dir)).toEqual({ proactive: true, chatModel: "sonnet" });
      expect(
        changeSettings({ proactive: true, chatEffort: "high" }, NO_FLOCK_SETTINGS, {
          chatEffort: "",
        }),
      ).toEqual({ proactive: true });
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  ));

test("another harness unsets the chat's model and effort unless the change sets them, and another model keeps the effort", () => {
  const before = {
    proactive: true,
    chatHarness: "claude",
    chatModel: "sonnet",
    chatEffort: "high",
  };
  expect(changeSettings(before, NO_FLOCK_SETTINGS, { chatHarness: "pi" })).toEqual({
    proactive: true,
    chatHarness: "pi",
  });
  expect(
    changeSettings(before, NO_FLOCK_SETTINGS, { chatHarness: "pi", chatEffort: "off" }),
  ).toEqual({ proactive: true, chatHarness: "pi", chatEffort: "off" });
  expect(changeSettings(before, NO_FLOCK_SETTINGS, { chatModel: "haiku" })).toEqual({
    ...before,
    chatModel: "haiku",
  });
});

test("an effort the chat's harness does not take is refused with the ones it takes", () => {
  const onPi = { proactive: true, chatHarness: "pi", chatEffort: "off" };
  expect(
    changeSettings(onPi, NO_FLOCK_SETTINGS, { chatHarness: "claude", chatEffort: "off" }),
  ).toEqual({ refused: '"off" is not an effort claude takes (low, medium, high, xhigh, max)' });
});

test("a change of only the chat's effort is checked too", () => {
  expect(changeSettings({ proactive: true }, NO_FLOCK_SETTINGS, { chatEffort: "off" })).toEqual({
    refused: '"off" is not an effort claude takes (low, medium, high, xhigh, max)',
  });
  expect(changeSettings({ proactive: true }, NO_FLOCK_SETTINGS, { chatEffort: "max" })).toEqual({
    proactive: true,
    chatEffort: "max",
  });
});

test("Desktop's settings are saved through the check in one place and told to every window, and a refused change tells nothing", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-settings-" });
      yield* writeSettings(dir, { proactive: true, chatModel: "sonnet" });
      const held = yield* heldSettings(dir, () => NO_FLOCK_SETTINGS);
      const told = yield* held.changes.pipe(Stream.take(3), Stream.runCollect, Effect.forkChild);
      yield* Effect.yieldNow;

      expect(yield* held.save({ chatHarness: "pi", chatEffort: "off" })).toEqual({
        proactive: true,
        chatHarness: "pi",
        chatEffort: "off",
      });
      const refused = yield* Effect.flip(held.save({ chatHarness: "claude", chatEffort: "off" }));
      expect(refused.reason).toBe(
        '"off" is not an effort claude takes (low, medium, high, xhigh, max)',
      );
      yield* held.save({ zoom: 1.25 });

      expect(yield* Fiber.join(told)).toEqual([
        { proactive: true, chatModel: "sonnet" },
        { proactive: true, chatHarness: "pi", chatEffort: "off" },
        { proactive: true, chatHarness: "pi", chatEffort: "off", zoom: 1.25 },
      ]);
      expect(held.now()).toEqual({
        proactive: true,
        chatHarness: "pi",
        chatEffort: "off",
        zoom: 1.25,
      });
      expect(yield* readSettings(dir)).toEqual(held.now());
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  ));

const HAIKU = "claude-haiku-4-5-20251001";
const OFFERS: Offers = {
  claude: {
    from: "harness",
    unset: { harness: "claude", model: "opus", effort: "medium" },
    models: [
      {
        id: "opus",
        label: "Opus 5.5",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        unsetEffort: "medium",
      },
      {
        id: "sonnet",
        label: "Sonnet 5.5",
        efforts: ["low", "medium", "high"],
        unsetEffort: "medium",
      },
      { id: HAIKU, label: "Haiku 4.5", efforts: [], unsetEffort: null },
    ],
  },
};

test("an effort the chosen model does not list is refused, and any effort on a model that lists none", () => {
  expect(
    changeSettings(
      { proactive: true, chatModel: "sonnet" },
      NO_FLOCK_SETTINGS,
      { chatEffort: "max" },
      OFFERS,
    ),
  ).toEqual({
    refused: '"max" is not an effort this computer\'s claude/sonnet takes (low, medium, high)',
  });
  expect(
    changeSettings(
      { proactive: true },
      NO_FLOCK_SETTINGS,
      { chatModel: "sonnet", chatEffort: "xhigh" },
      OFFERS,
    ),
  ).toEqual({
    refused: '"xhigh" is not an effort this computer\'s claude/sonnet takes (low, medium, high)',
  });
  expect(
    changeSettings(
      { proactive: true, chatModel: HAIKU },
      NO_FLOCK_SETTINGS,
      { chatEffort: "low" },
      OFFERS,
    ),
  ).toEqual({
    refused:
      '"low" is not an effort this computer\'s claude/claude-haiku-4-5-20251001 takes (none)',
  });
  expect(
    changeSettings({ proactive: true }, NO_FLOCK_SETTINGS, { chatEffort: "max" }, OFFERS),
  ).toEqual({
    proactive: true,
    chatEffort: "max",
  });
});

test("another model keeps the effort only when it lists it, and unsetting the model changes to the one it runs as", () => {
  const at = (chatModel: string, chatEffort: string) => ({
    proactive: true,
    chatModel,
    chatEffort,
  });
  expect(
    changeSettings(at("opus", "high"), NO_FLOCK_SETTINGS, { chatModel: "sonnet" }, OFFERS),
  ).toEqual(at("sonnet", "high"));
  expect(
    changeSettings(at("opus", "max"), NO_FLOCK_SETTINGS, { chatModel: "sonnet" }, OFFERS),
  ).toEqual({
    proactive: true,
    chatModel: "sonnet",
  });
  expect(
    changeSettings(at("sonnet", "low"), NO_FLOCK_SETTINGS, { chatModel: HAIKU }, OFFERS),
  ).toEqual({
    proactive: true,
    chatModel: HAIKU,
  });
  expect(
    changeSettings(at("sonnet", "high"), NO_FLOCK_SETTINGS, { chatModel: "" }, OFFERS),
  ).toEqual({
    proactive: true,
    chatEffort: "high",
  });
  const unsetIsHaiku: Offers = {
    claude: { ...OFFERS.claude!, unset: { harness: "claude", model: HAIKU, effort: null } },
  };
  expect(
    changeSettings(at("sonnet", "high"), NO_FLOCK_SETTINGS, { chatModel: "" }, unsetIsHaiku),
  ).toEqual({
    proactive: true,
  });
});

test("a failed reading checks typed models against the table and names the fallback source", () => {
  const offers: Offers = { claude: { ...OFFERS.claude!, from: "table", why: "Login expired" } };
  expect(
    changeSettings(
      { proactive: true },
      NO_FLOCK_SETTINGS,
      { chatModel: "claude-opus-5", chatEffort: "xhigh" },
      offers,
    ),
  ).toEqual({ proactive: true, chatModel: "claude-opus-5", chatEffort: "xhigh" });
  expect(
    changeSettings({ proactive: true }, NO_FLOCK_SETTINGS, { chatModel: "gpt-6.1-sol" }, offers),
  ).toEqual({
    refused: expect.stringContaining('this computer\'s claude has no model "gpt-6.1-sol"'),
  });
  expect(
    changeSettings(
      { proactive: true, chatHarness: "pi" },
      NO_FLOCK_SETTINGS,
      { chatModel: "gpt-6.1-sol" },
      offers,
    ),
  ).toEqual({
    refused: expect.stringContaining("Write provider/model, for example openai-codex/gpt-6.1-sol."),
  });
  expect(
    changeSettings({ proactive: true }, NO_FLOCK_SETTINGS, { chatEffort: "off" }, offers),
  ).toEqual({
    refused:
      "\"off\" is not an effort this computer's claude/opus takes (low, medium, high, xhigh, max); from Collie's table: Login expired",
  });
});

test("the default model id checks effort against the model it resolves to", () => {
  const offers: Offers = {
    claude: { ...OFFERS.claude!, unset: { harness: "claude", model: HAIKU, effort: null } },
  };
  expect(
    changeSettings(
      { proactive: true, chatModel: "sonnet", chatEffort: "high" },
      NO_FLOCK_SETTINGS,
      { chatModel: "default" },
      offers,
    ),
  ).toEqual({ proactive: true, chatModel: "default" });
  expect(
    changeSettings(
      { proactive: true, chatModel: "default" },
      NO_FLOCK_SETTINGS,
      { chatEffort: "high" },
      offers,
    ),
  ).toEqual({
    refused:
      '"high" is not an effort this computer\'s claude/claude-haiku-4-5-20251001 takes (none)',
  });
});

test("a change saved through Desktop's settings is checked against the models offered then", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-settings-" });
      const held = yield* heldSettings(
        dir,
        () => NO_FLOCK_SETTINGS,
        () => Effect.succeed(OFFERS),
      );
      const refused = yield* Effect.flip(held.save({ chatModel: HAIKU, chatEffort: "high" }));
      expect(refused.reason).toBe(
        '"high" is not an effort this computer\'s claude/claude-haiku-4-5-20251001 takes (none)',
      );
      yield* held.save({ chatModel: "opus", chatEffort: "max" });
      expect(yield* held.save({ chatModel: "sonnet" })).toEqual({ chatModel: "sonnet" });
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  ));
