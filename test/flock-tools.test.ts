import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { platformLayer } from "../src/platform";
import { Effect, Fiber, FileSystem, Schema, Stream } from "effect";
import type { Artefact, ArtefactSearch } from "../src/artefact-model";
import { FlockArtefacts } from "../src/artefact-search";
import type { FlockSearch } from "../src/artefact-search";
import { runOwnerOn, searchMachines } from "../desktop/src/bun/machine";
import { TestClock } from "effect/testing";
import { RpcClientDefect, RpcClientError } from "effect/rpc/RpcClientError";
import { ATTACHMENT_BYTES } from "../src/attachments";
import type { HelleProject } from "../src/helle";
import { epochMs } from "../src/time";
import { conversationIn, PROTOCOL, VOICE_HEADER } from "../src/board-model";
import * as RpcClient from "effect/rpc/RpcClient";
import type { Declaration, TaskView } from "../src/board-model";
import type { JsonObject } from "../src/schema";
import { callFileTool } from "../desktop/src/bun/file-tools";
import type { ToolContent } from "../desktop/src/bun/file-tools";
import { callFlockTool, projectFocus } from "../desktop/src/bun/flock-tools";
import type { ChatDoor, ChatMachine, FlockChat, Reached } from "../desktop/src/bun/flock-tools";
import type { ChatBoard, DesktopSettings } from "../desktop/src/shared/flock";
import {
  editSettings,
  NO_FLOCK_SETTINGS,
  standingDirectionOf,
} from "../desktop/src/shared/flock-settings";
import type { FlockSettings } from "../desktop/src/shared/flock-settings";
import type { Attempted } from "../desktop/src/bun/sent";
import { changeSettings } from "../desktop/src/bun/settings";
import { tableOffer } from "../desktop/src/bun/chat-choices";
import type { ChatChoices } from "../desktop/src/shared/chat-choices";
import { fastForward } from "./support/effect";
import { task } from "./support/task";
import { parseJson, stringifyJson } from "../src/json";
import type { ProjectAbout } from "../src/project-model";

interface Asked {
  readonly machine: string;
  readonly op: string;
  readonly payload: unknown;
}

const machine = (
  name: string,
  tasks: ReadonlyArray<TaskView>,
  asked: Array<Asked>,
  protocol = PROTOCOL,
  files = true,
  archived: ReadonlyArray<string> = [],
) => {
  const note = <P>(op: string, payload: P) => asked.push({ machine: name, op, payload });
  const door: ChatDoor & { readonly board: () => Stream.Stream<never> } = {
    board: () => Stream.die("the chat subscribed to a host's board"),
    artefactSeen: (payload) =>
      Effect.sync(() => {
        note("artefactSeen", payload);
        return {
          id: payload.id,
          run: payload.runId,
          kind: "file",
          role: "handoff",
          title: "note.txt",
          ref: "handoff:note.txt",
          source: "/note.txt",
          mediaType: "text/plain",
          size: 4,
          revision: 3,
          digest: "abc",
          registeredAt: "2026-01-01",
          observedAt: "2026-11-01",
          detectedAt: "2026-11-01",
          seen: payload.revision === null ? null : { revision: payload.revision, at: "2026-11-01" },
          sourceAvailability: "available",
          retainedAvailability: "available",
          reason: null,
        };
      }),
    artefactRegister: (payload) =>
      Effect.sync(() => {
        note("artefactRegister", payload);
        return {
          address: {
            installation: `inst-${name}`,
            run: payload.runId,
            id: "a9",
          },
          item: {
            id: "a9",
            run: payload.runId,
            kind: payload.kind ?? "file",
            role: "deliverable",
            title: "report.md",
            ref: `registered:${payload.path ?? payload.url}`,
            source: payload.path ?? payload.url ?? "",
            mediaType: "text/markdown",
            size: 5,
            revision: 1,
            digest: "abc",
            registeredAt: "2026-11-01",
            observedAt: "2026-11-01",
            detectedAt: "2026-11-01",
            seen: null,
            sourceAvailability: "available",
            retainedAvailability: "available",
            reason: null,
          },
          retained: { revision: 1, digest: "abc", size: 5 },
        };
      }),
    declare: (payload: Declaration) =>
      Effect.sync(() => {
        note("declare", payload);
      }),
    act: (payload) =>
      Effect.sync(() => {
        note("act", payload);
        return [{ kind: "stop", state: "applied", note: "" }];
      }),
    control: (payload) =>
      Effect.sync(() => {
        note("control", payload);
        return {
          runId: payload.runId,
          control: payload.control,
          set: payload.set,
          applied: true,
          detail: `Held ${payload.runId}`,
          left: [],
        };
      }),
    confirm: (payload) =>
      Effect.sync(() => {
        note("confirm", payload);
        return { proposal: payload.proposal, results: [] };
      }),
    decline: (payload) =>
      Effect.sync(() => {
        note("decline", payload);
        return { proposal: payload.proposal };
      }),
    dispose: (payload) =>
      Effect.sync(() => {
        note("dispose", payload);
        return {
          at: "",
          by: "chat",
          kind: payload.kind,
          ref: payload.ref,
          note: null,
        };
      }),
    seen: (payload) =>
      Effect.sync(() => {
        note("seen", payload);
        return { at: "", by: "chat" };
      }),
    propose: (payload) =>
      Effect.sync(() => {
        note("propose", payload);
        return { ok: true, code: null, human: "Carried out.", data: null };
      }),
    news: (payload) =>
      Effect.sync(() => {
        note("news", payload);
        return {
          items: [
            {
              key: "k1",
              run: "r-1",
              text: "r-1 finished.",
              at: "",
              significance: "consequential" as const,
              project: { installation: `inst-${name}`, id: "project-r1" },
            },
          ],
          omitted: 0,
        };
      }),
    readFile: (payload) =>
      Effect.sync(() => {
        note("readFile", payload);
        const [mediaType = "text/plain", bytes = ""] = ON_DISK.get(payload.path) ?? [];
        return {
          path: payload.path,
          size: bytes.length,
          mediaType,
          content: Buffer.from(
            pipe_(
              bytes,
              Str.slice(
                payload.offset ?? 0,
                (payload.offset ?? 0) + (payload.length ?? bytes.length),
              ),
            ),
            "latin1",
          ).toString("base64"),
        };
      }),
    glob: (payload) =>
      Effect.sync(() => {
        note("glob", payload);
        return { paths: ["/src/a.ts"], omitted: 0 };
      }),
    grep: (payload) =>
      Effect.sync(() => {
        note("grep", payload);
        return { text: "/src/a.ts", omitted: 0 };
      }),
    writeFile: (payload) =>
      Effect.sync(() => {
        note("writeFile", payload);
        return { path: payload.path, bytes: payload.content.length };
      }),
    upload: (payload) =>
      Effect.sync(() => {
        note("upload", payload);
        return { path: `/state/uploads/${payload.sha256}/${payload.name}` };
      }),
    editFile: (payload) =>
      Effect.sync(() => {
        note("editFile", payload);
        return { path: payload.path, replaced: 1 };
      }),
    progress: () => Effect.succeed(null),
    projectAbout: (payload) =>
      Effect.sync(() => {
        note("projectAbout", payload);
        return {
          project: payload.project,
          name: "Payments",
          archived: false,
          proposals: [],
        };
      }),
    workspaceRepository: () => Effect.succeed(null),
    projectDescriptionSources: (payload) =>
      Effect.sync(() => {
        note("projectDescriptionSources", payload);
        return {
          sources: [
            {
              kind: "readme" as const,
              name: "README",
              source: name,
              text: 'Example "project": "payments"',
            },
          ],
        };
      }),
    taskRuns: (payload) =>
      Effect.sync(() => {
        note("taskRuns", payload);
        return archived.includes(payload.task)
          ? { task: payload.task, runs: [], older: 0, unreadable: null }
          : null;
      }),
    read: (payload) =>
      Effect.sync(() => {
        note("read", payload);
        return `${payload.tool} answered by ${name}`;
      }),
    models: () =>
      Effect.sync(() => {
        note("models", {});
        const opus = {
          model: "opus",
          label: "Opus 5.5",
          description: null,
          efforts: ["low", "high"],
          defaultEffort: null,
          hidden: false,
          from: "harness" as const,
        };
        const qwen = {
          ...opus,
          model: "ollama/qwen3-coder:30b",
          label: "qwen3-coder:30b",
        };
        const at = "2026-10-29T09:00:00.000Z";
        return [
          { harness: "claude", at, table: null, entries: [opus] },
          ...(name === "vm-mk" ? [{ harness: "pi", at, table: null, entries: [qwen] }] : []),
        ];
      }),
    connections: () =>
      Effect.sync(() => {
        note("connections", {});
        return [
          {
            id: "gitlab" as const,
            reading:
              name === "mk-pc"
                ? {
                    state: "ok" as const,
                    account: "mk",
                    detail: "gitlab.example as mk",
                  }
                : {
                    state: "absent" as const,
                    detail: "no token",
                    fix: "glab auth login --hostname gitlab.example",
                  },
          },
        ];
      }),
    schedules: () =>
      Effect.sync(() => {
        note("schedules", {});
        const host = { installation: `i-${name}`, hostname: name };
        const vm = name === "vm-mk";
        return {
          machine: host,
          schedules: [
            {
              machine: host,
              name: vm ? "daily" : "nightly",
              workflow: "proof",
              checkout: "/src/collie",
              cron: "0 7 * * *",
              tz: "UTC",
              paused: !vm,
              start: {
                workflow: "proof",
                inputs: { note: "daily" },
                workspace: "/src/collie",
                verify: [],
              },
              next: "2026-10-14T07:00:00.000Z",
              last: {
                occurrence: "2026-10-13T07:00:00.000Z",
                outcome: {
                  kind: "run" as const,
                  run: "r-2",
                  status: "complete",
                },
              },
            },
          ],
        };
      }),
    changeSchedule: (payload) =>
      Effect.sync(() => {
        note("changeSchedule", payload);
        return {
          machine: { installation: `i-${name}`, hostname: name },
          change: payload.change.change,
          name: payload.change.name,
          schedule: null,
        };
      }),
    claimedInHelle: (payload) =>
      Effect.sync(() => {
        note("claimedInHelle", payload);
        return [];
      }),
  };
  const returned: Reached = {
    name,
    door,
    board: { _tag: "Live", herds: [{ id: "h1" }], tasks, protocol, files },
  };
  return returned;
};

const unread = (name: string, board: ChatBoard) => ({ name, board });

const png = (width: number, height: number) => {
  const header = Buffer.alloc(24);
  Buffer.from("\u0089PNG\r\n\u001a\n\0\0\0\rIHDR", "latin1").copy(header);
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header.toString("latin1");
};

const ON_DISK = new Map([
  ["/var/log/app.log", ["text/plain", "one\ntwo\nthree\nfour\n"]],
  ["/tmp/shot.png", ["image/png", png(640, 480)]],
  ["/tmp/wide.png", ["image/png", png(2560, 1600)]],
  ["/tmp/bundle.js", ["text/javascript", Str.repeat(20 * 1024 * 1024)("x")]],
  ["/tmp/trace.zip", ["application/zip", "PK\u0003\u0004"]],
]);
let saved: string | undefined;
const savedRule = () => saved;
let chat: DesktopSettings = { proactive: true };
let flockSettings: FlockSettings = NO_FLOCK_SETTINGS;

const flockOf = (asked: Array<Asked>) => ({
  machines: () => [
    machine("mk-pc", [task({ id: "t-a", run: "r-1", runs: ["r-1"] })], asked),
    machine(
      "vm-mk",
      [
        task({ id: "t-b", run: "r-2", runs: ["r-2"], name: "Fix board bugs" }),
        task({ id: "t-c", run: "r-1", runs: ["r-1"] }),
      ],
      asked,
    ),
  ],
  conversation: "flock@mk-pc",
  said: () => "stop the board bugs one",
  machineRule: () => saved,
  setMachineRule: (rule: string) => Effect.sync(() => (saved = rule)),
  standingDirection: () => standingDirectionOf(flockSettings),
  setStandingDirection: (text: string) =>
    Effect.sync(() => {
      const edited = editSettings(
        flockSettings,
        [{ key: "standing_direction", value: text }],
        "2026-11-04T10:00:00.000Z",
      );
      if ("refused" in edited) {
        return edited.refused;
      }
      flockSettings = edited;
      return null;
    }),
  chatHarness: () => ({
    harness: chat.chatHarness ?? "claude",
    model: chat.chatModel,
    effort: chat.chatEffort,
  }),
  chatChoices: Effect.sync(() => ({
    heldOn: "claude",
    runsOn: { harness: "claude", model: "opus", effort: "medium" },
    turning: false,
    harnesses: [
      {
        harness: "claude",
        label: "Claude Code",
        installed: true,
        offered: tableOffer("claude", chat, NO_FLOCK_SETTINGS, {}),
      },
      {
        harness: "pi",
        label: "Pi",
        installed: false,
        offered: tableOffer("pi", chat, NO_FLOCK_SETTINGS, {}),
      },
    ],
  })),
  setChatHarness: ({
    harness,
    model,
    effort,
  }: {
    harness?: string;
    model?: string;
    effort?: string;
  }) =>
    Effect.sync(() => {
      const changed: Partial<Record<"chatHarness" | "chatModel" | "chatEffort", string>> = {};
      if (harness !== undefined) {
        changed.chatHarness = harness;
      }
      if (model !== undefined) {
        changed.chatModel = model;
      }
      if (effort !== undefined) {
        changed.chatEffort = effort;
      }
      const next = changeSettings(chat, NO_FLOCK_SETTINGS, changed);
      if ("refused" in next) {
        return next.refused;
      }
      chat = next;
      return null;
    }),
  inSync: (sync: string | undefined) =>
    Effect.succeed(sync === undefined ? "every Machine is in sync" : `synced ${sync}`),
  attachments: () => undefined,
  uploaded: new Map(),
});

const call = (asked: Array<Asked>, name: string, input: JsonObject) =>
  callFlockTool(flockOf(asked), name, input).pipe(Effect.provide(platformLayer));

test("collie_herd is every Machine's board, each Run named by its Machine", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const said = yield* call([], "collie_herd", {});
      expect(said).toContain("run mk-pc:r-1:");
      expect(said).toContain("run vm-mk:r-2: Fix board bugs");
      expect(said).toContain("run vm-mk:r-1:");
    }),
  ));

test("Flock material reads and receipts keep the selected revision on the qualified Run", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const read = yield* call(asked, "collie_artefacts", {
        run: "vm-mk:r-2",
        id: "a1",
        revision: 3,
        offset: 9,
      });
      expect(read).toContain("vm-mk");
      expect(asked).toContainEqual({
        machine: "vm-mk",
        op: "read",
        payload: {
          tool: "collie_artefacts",
          input: { run: "r-2", id: "a1", revision: 3, offset: 9 },
        },
      });
      const marked = yield* call(asked, "collie_do", {
        actions: [{ kind: "artefact_seen", run: "vm-mk:r-2", id: "a1", revision: 3 }],
      });
      expect(marked).toContain("applied");
      expect(asked).toContainEqual({
        machine: "vm-mk",
        op: "artefactSeen",
        payload: {
          runId: "r-2",
          id: "a1",
          revision: 3,
          request: expect.any(String),
        },
      });
    }),
  ));

test("Flock chat searches every connected Machine once, by installation, and names one it is not connected to", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const searched: Array<{
        installation: string;
        query: string | undefined;
      }> = [];
      const item = (installation: string, id: string, detectedAt: string) => ({
        installation,
        id,
        run: "r-1",
        kind: "file",
        role: "handoff",
        title: `${id}.md`,
        ref: `handoff:${id}.md`,
        source: `/runs/r-1/handoffs/${id}.md`,
        mediaType: "text/markdown",
        size: 4,
        revision: 1,
        digest: id,
        registeredAt: detectedAt,
        observedAt: detectedAt,
        detectedAt,
        seen: null,
        sourceAvailability: "available",
        retainedAvailability: "available",
        reason: null,
      });
      const machineOf = (
        installation: string,
        profile: string,
        name: string,
        id: string,
        at: string,
      ) =>
        [
          installation,
          {
            machine: { profile, name },
            desktop: {
              artefactSearch: (query: ArtefactSearch) =>
                Effect.sync(() => {
                  searched.push({ installation, query: query.query });
                  return {
                    items:
                      query.run === undefined || query.run === "r-1"
                        ? [item(installation, id, at)]
                        : [],
                    more: false,
                    coverage: { runs: 1, indexed: 1 },
                  };
                }),
              progress: ({ runId }: { readonly runId: string }) =>
                Effect.succeed(runId === "r-1" ? {} : null),
            },
          },
        ] as const;
      const doors = new Map([
        machineOf("inst-pc", "local", "mk-pc", "notes-pc", "2026-11-01T00:00:01.000Z"),
        machineOf("inst-vm", "vm", "vm-mk", "notes-vm", "2026-11-01T00:00:02.000Z"),
      ]);
      const known = [
        { profile: "local", name: "mk-pc" },
        { profile: "vm", name: "vm-mk" },
        { profile: "laptop", name: "laptop" },
      ];
      const flock = {
        ...flockOf(asked),
        searchArtefacts: (query: FlockSearch) => searchMachines(doors, known, query),
        artefactRunOwner: (named: string) => runOwnerOn(doors, known, named),
      };
      const said = yield* callFlockTool(flock, "collie_artefacts", {
        query: "notes",
      }).pipe(Effect.provide(platformLayer));
      const page = yield* Schema.decodeEffect(Schema.fromJsonString(FlockArtefacts))(said);
      expect(Arr.map(page.items, (one) => [one.installation, one.machine, one.item.id])).toEqual([
        ["inst-vm", "vm-mk", "notes-vm"],
        ["inst-pc", "mk-pc", "notes-pc"],
      ]);
      expect(page.complete).toBe(false);
      expect(page.machines).toContainEqual({
        installation: null,
        machine: "laptop",
        state: "unreachable",
        reason: "Desktop is not connected to it",
        runs: 0,
        indexed: 0,
      });
      expect(searched).toEqual([
        { installation: "inst-pc", query: "notes" },
        { installation: "inst-vm", query: "notes" },
      ]);
      expect(asked).toEqual([]);
      const read = yield* callFlockTool(flock, "collie_artefacts", {
        run: "inst-vm:r-1",
        id: "notes-vm",
      }).pipe(Effect.provide(platformLayer));
      expect(read).toContain("vm-mk");
      expect(asked).toContainEqual({
        machine: "vm-mk",
        op: "read",
        payload: {
          tool: "collie_artefacts",
          input: { run: "r-1", id: "notes-vm" },
        },
      });
      const ambiguous = yield* callFlockTool(flock, "collie_artefacts", {
        run: "r-1",
        kind: "file",
      }).pipe(Effect.provide(platformLayer));
      expect(ambiguous).toContain("Run r-1 is on mk-pc (inst-pc) and vm-mk (inst-vm)");
    }),
  ));

test("chat registers a path on the Run's Machine as tracked, one from this computer as a sent snapshot, and a link as itself", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const here = `${yield* fs.makeTempDirectoryScoped()}/local.md`;
      yield* fs.writeFileString(here, "# Here");
      const asked: Array<Asked> = [];
      const said = yield* call(asked, "collie_do", {
        actions: [
          {
            kind: "artefact_register",
            run: "vm-mk:r-2",
            path: "vm-mk:/srv/report.md",
          },
          {
            kind: "artefact_register",
            run: "vm-mk:r-2",
            path: here,
            title: "Local",
          },
          {
            kind: "artefact_register",
            run: "vm-mk:r-2",
            url: "https://claude.ai/code/artifact/0b8c",
            artefactKind: "claude-artefact",
            provider: {
              name: "claude",
              namespace: "org-1",
              resource: "0b8c",
              version: "3",
            },
            metadata: { pages: 2 },
            created: "2026-11-01T00:00:00Z",
          },
        ],
      });
      expect(said).toContain("artefact_register: applied");
      const registered = Arr.filter(asked, (one) => one.op === "artefactRegister");
      expect(Arr.map(registered, (one) => one.payload)).toEqual([
        expect.objectContaining({
          runId: "r-2",
          path: "/srv/report.md",
          snapshot: false,
        }),
        expect.objectContaining({
          runId: "r-2",
          path: expect.stringMatching(/^\/state\/uploads\/[0-9a-f]{64}\/local\.md$/),
          title: "Local",
          snapshot: true,
        }),
        {
          runId: "r-2",
          request: expect.any(String),
          url: "https://claude.ai/code/artifact/0b8c",
          kind: "claude-artefact",
          provider: {
            name: "claude",
            namespace: "org-1",
            resource: "0b8c",
            version: "3",
          },
          metadata: { pages: 2 },
          created: "2026-11-01T00:00:00Z",
        },
      ]);
      expect(
        Arr.map(
          Arr.filter(asked, (one) => one.op === "upload"),
          (one) => one.machine,
        ),
      ).toEqual(["vm-mk"]);
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));

test("chat metadata updates preserve an omitted snapshot choice and forward an explicit false", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      yield* call(asked, "collie_do", {
        actions: [
          {
            kind: "artefact_register",
            run: "vm-mk:r-2",
            id: "kept",
            title: "Renamed",
          },
          {
            kind: "artefact_register",
            run: "vm-mk:r-2",
            id: "kept",
            snapshot: false,
          },
        ],
      });
      const registered = Arr.filter(asked, (one) => one.op === "artefactRegister");
      expect(registered[0]?.payload).not.toHaveProperty("snapshot");
      expect(registered[1]?.payload).toHaveProperty("snapshot", false);
    }),
  ));

test("a bare id only one Machine has acts there, under its own id, in the human's words", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* call(asked, "collie_do", {
        actions: [{ kind: "stop", run: "r-2" }],
      });
      expect(said).toBe("stop: applied");
      expect(Arr.map(asked, ({ machine, op }) => `${machine} ${op}`)).toEqual([
        "vm-mk declare",
        "vm-mk act",
      ]);
      expect(asked[0]!.payload).toEqual({
        frontDoor: "chat",
        conversation: "flock@mk-pc",
        said: "stop the board bugs one",
      });
      expect(asked[1]!.payload).toMatchObject({
        actions: [{ kind: "stop", run: "r-2" }],
      });
    }),
  ));

test("a Task archived off one of two Machines' boards is restored there by its bare id", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      let archived = false;
      const flock = {
        ...flockOf(asked),
        machines: () => [
          machine("mk-pc", [task({ id: "t-a", run: "r-1", runs: ["r-1"] })], asked),
          machine(
            "vm-mk",
            archived ? [] : [task({ id: "t-b", run: "r-2", runs: ["r-2"] })],
            asked,
            PROTOCOL,
            true,
            archived ? ["t-b"] : [],
          ),
        ],
      };
      const doing = (kind: string) =>
        callFlockTool(flock, "collie_do", {
          actions: [{ kind, task: "t-b" }],
        }).pipe(Effect.provide(platformLayer));
      yield* doing("task_archive");
      archived = true;
      yield* doing("task_restore");
      expect(
        Arr.map(
          Arr.filter(asked, ({ op }) => op === "act"),
          ({ machine, payload }) => [machine, payload],
        ),
      ).toEqual([
        [
          "vm-mk",
          expect.objectContaining({
            actions: [{ kind: "task_archive", task: "t-b" }],
          }),
        ],
        [
          "vm-mk",
          expect.objectContaining({
            actions: [{ kind: "task_restore", task: "t-b" }],
          }),
        ],
      ]);
    }),
  ));

test("an id two Machines have is refused with both candidates, and nothing is done", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* call(asked, "collie_do", {
        actions: [{ kind: "stop", run: "r-1" }],
      });
      expect(said).toContain("mk-pc:r-1");
      expect(said).toContain("vm-mk:r-1");
      expect(asked).toEqual([]);
    }),
  ));

test("a Run named with its Machine goes to that Machine", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      yield* call(asked, "collie_hold", { run: "mk-pc:r-1", reason: "lunch" });
      expect(Arr.map(asked, ({ machine, op }) => `${machine} ${op}`)).toEqual([
        "mk-pc declare",
        "mk-pc control",
      ]);
      expect(asked[1]!.payload).toMatchObject({
        runId: "r-1",
        control: "hold",
        set: true,
        reason: "lunch",
      });
    }),
  ));

test("a disposition's ref naming a Run on the Machine it goes to reaches that host by the bare id", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      yield* call(asked, "collie_do", {
        actions: [
          {
            kind: "disposition",
            run: "vm-mk:r-1",
            became: "superseded",
            ref: "vm-mk:r-2; mk-pc:r-1, https://x/vm-mk:r-2",
          },
        ],
      });
      expect(asked.at(-1)).toMatchObject({
        machine: "vm-mk",
        op: "dispose",
        payload: {
          runId: "r-1",
          kind: "superseded",
          ref: "r-2; mk-pc:r-1, https://x/vm-mk:r-2",
        },
      });
    }),
  ));

test("a proposal's actions go to the one Machine they name, with their own ids", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* call(asked, "collie_propose", {
        interpretation: "release it",
        actions: [{ kind: "release", run: "vm-mk:r-1" }],
        request_id: "req-1",
      });
      expect(said).toBe("Request: req-1\nCarried out.");
      expect(asked.at(-1)).toEqual({
        machine: "vm-mk",
        op: "propose",
        payload: {
          herd: null,
          interpretation: "release it",
          actions: [{ kind: "release", run: "r-1" }],
          request: "req-1",
        },
      });
    }),
  ));

test("an escalation goes to the Machine whose board has its Task, and a Task and Run on two Machines send nothing", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      yield* call(asked, "collie_propose", {
        interpretation: "drop the board bugs' half-written branch",
        actions: [{ kind: "stop", run: "r-2" }],
        escalate: "t-b",
        request_id: "req-1",
      });
      expect(asked.at(-1)).toEqual({
        machine: "vm-mk",
        op: "propose",
        payload: {
          herd: null,
          interpretation: "drop the board bugs' half-written branch",
          actions: [{ kind: "stop", run: "r-2" }],
          request: "req-1",
          escalate: "t-b",
        },
      });
      asked.length = 0;
      const split = yield* call(asked, "collie_propose", {
        interpretation: "drop it",
        actions: [{ kind: "stop", run: "r-2" }],
        escalate: "t-a",
      });
      expect(split).toContain("propose each Machine's separately");
      expect(Arr.filter(asked, (one) => one.op === "propose")).toEqual([]);
    }),
  ));

test("the Flock lists each Machine's Schedules and pauses a remote one by its qualified name", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const listed = yield* call(asked, "collie_schedules", {});
      expect(listed).toContain("vm-mk:daily");
      expect(listed).toContain("mk-pc:nightly");
      expect(listed).toContain("UTC\tproof\t/src/collie\tpaused");
      expect(listed).toContain("2026-10-14T07:00:00.000Z");
      expect(listed).toContain("r-2 complete");
      asked.length = 0;
      const said = yield* call(asked, "collie_propose", {
        interpretation: "pause the vm's daily run",
        actions: [{ kind: "schedule_pause", name: "vm-mk:daily" }],
      });
      expect(said).toContain("vm-mk:daily");
      expect(Arr.map(asked, ({ machine, op }) => `${machine} ${op}`)).toEqual([
        "vm-mk declare",
        "vm-mk propose",
      ]);
      expect(asked.at(-1)?.payload).toMatchObject({
        actions: [{ kind: "schedule_pause", name: "daily" }],
      });
    }),
  ));

test("a Schedule add names its Machine, and an unnamed or conflicting target changes nothing", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const add = {
        kind: "schedule_add",
        name: "daily",
        cron: "0 7 * * *",
        start: {
          workflow: "proof",
          inputs: { note: "daily" },
          workspace: "/src/collie",
        },
      };
      const proposing = (action: JsonObject) =>
        call(asked, "collie_propose", {
          interpretation: "schedule a daily proof on the vm",
          actions: [action],
        });
      expect(yield* proposing(add)).toContain("Name the Machine");
      expect(asked).toEqual([]);
      expect(
        yield* call(asked, "collie_propose", {
          interpretation: "add one and pause the vm's daily Schedule",
          actions: [add, { kind: "schedule_pause", name: "vm-mk:daily" }],
        }),
      ).toContain("Name the Machine");
      expect(asked).toEqual([]);
      expect(yield* proposing({ ...add, machine: "vm-mk" })).toContain("vm-mk:daily");
      expect(Arr.map(asked, ({ machine, op }) => `${machine} ${op}`)).toEqual([
        "vm-mk declare",
        "vm-mk propose",
      ]);
      expect(asked.at(-1)?.payload).toMatchObject({ actions: [add] });
      expect(asked[0]?.payload).toMatchObject({
        frontDoor: "chat",
        conversation: "flock@mk-pc",
        said: "stop the board bugs one",
      });
      asked.length = 0;
      const qualified = {
        ...add,
        start: { ...add.start, workspace: "vm-mk:/src/collie" },
      };
      yield* proposing(qualified);
      expect(asked.at(-1)?.payload).toMatchObject({ actions: [add] });
      expect(Arr.every(asked, ({ machine }) => machine === "vm-mk")).toBe(true);
      asked.length = 0;
      expect(yield* proposing({ ...qualified, machine: "mk-pc" })).toContain("different Machines");
      expect(asked).toEqual([]);
      expect(yield* proposing({ ...add, machine: "unknown" })).toContain('No Machine "unknown"');
      expect(asked).toEqual([]);
      expect(
        yield* proposing({
          ...add,
          machine: "vm-mk",
          start: { ...add.start, here: true },
        }),
      ).toContain("refused");
      expect(asked).toEqual([]);
    }),
  ));

test("the reasoning and evidence given with an act or a proposal reach the Machine that carries it out", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const reasons = { why: "The vm is out of disk.", evidence: ["post-4"] };
      yield* call(asked, "collie_do", {
        actions: [{ kind: "stop", run: "r-2" }],
        ...reasons,
      });
      yield* call(asked, "collie_propose", {
        interpretation: "clean up the vm",
        actions: [{ kind: "cleanup", machine: "vm-mk" }],
        ...reasons,
      });
      expect(
        Arr.map(
          Arr.filter(asked, ({ op }) => op === "act" || op === "propose"),
          ({ op, payload }) => [op, payload],
        ),
      ).toEqual([
        ["act", expect.objectContaining(reasons)],
        ["propose", expect.objectContaining(reasons)],
      ]);
    }),
  ));

test("a cleanup goes to the Machine it names, and naming none of several changes nothing", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      for (const kind of ["cleanup", "home_cleanup"]) {
        asked.length = 0;
        const proposing = (action: JsonObject) =>
          call(asked, "collie_propose", {
            interpretation: "clean up the vm",
            actions: [action],
          });
        expect(yield* proposing({ kind, machine: "vm-mk" })).toContain("Carried out.");
        expect(Arr.map(asked, ({ machine, op }) => `${machine} ${op}`)).toEqual([
          "vm-mk declare",
          "vm-mk propose",
        ]);
        expect(asked.at(-1)?.payload).toMatchObject({ actions: [{ kind }] });
        asked.length = 0;
        const refused = yield* call(asked, "collie_do", {
          actions: [{ kind, machine: "vm-mk" }],
        });
        expect(refused).toContain(`kind "${kind}"`);
        expect(refused).toContain("collie_propose");
        expect(asked).toEqual([]);
        const unnamed = 'Name the Machine this is for in its "machine" field. Nothing was done.';
        expect(yield* proposing({ kind })).toBe(unnamed);
        expect(yield* proposing({ kind, machine: "unknown" })).toContain('No Machine "unknown"');
        expect(asked).toEqual([]);
      }
    }),
  ));

test("Connections are read per Machine through the Flock chat, and an explicit Machine limits the read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const every = yield* call(asked, "collie_connections", {});
      expect(every).toContain("## mk-pc");
      expect(every).toContain("gitlab    ok · mk");
      expect(every).toContain("## vm-mk");
      expect(every).toContain("Fix: glab auth login --hostname gitlab.example");
      asked.length = 0;
      const one = yield* call(asked, "collie_connections", {
        machine: "vm-mk",
      });
      expect(one).not.toContain("## mk-pc");
      expect(
        Arr.map(
          Arr.filter(asked, ({ op }) => op === "connections"),
          ({ machine }) => machine,
        ),
      ).toEqual(["vm-mk"]);
      expect(yield* call([], "collie_connections", { machine: "missing" })).toContain(
        'No Machine "missing"',
      );
    }),
  ));

test("which models a Machine can run is asked of that Machine alone", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const every = yield* call(asked, "collie_models", {});
      const [, pc, vm] = Str.split(every, /^## /m);
      expect(pc).toStartWith("mk-pc");
      expect(pc).toContain("claude    opus (Opus 5.5)");
      expect(pc).not.toContain("qwen3-coder");
      expect(vm).toStartWith("vm-mk");
      expect(vm).toContain("pi        ollama/qwen3-coder:30b");

      asked.length = 0;
      const one = yield* call(asked, "collie_models", {
        machine: "vm-mk",
        harness: "pi",
      });
      expect(one).toContain("ollama/qwen3-coder:30b");
      expect(one).not.toContain("opus");
      expect(
        Arr.map(
          Arr.filter(asked, ({ op }) => op === "models"),
          ({ machine }) => machine,
        ),
      ).toEqual(["vm-mk"]);
      expect(yield* call([], "collie_models", { machine: "mk-pc", harness: "pi" })).toContain(
        "pi is not installed",
      );
    }),
  ));

test("a Machine whose Schedules cannot be read is named, with no empty list claimed", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const live = machine("vm-mk", [], asked);
      const flock = {
        ...flockOf(asked),
        machines: () => [
          machine("mk-pc", [], asked),
          {
            ...live,
            door: {
              ...live.door,
              schedules: () => Effect.die("Unknown request tag: schedules"),
            },
          },
          unread("away", {
            _tag: "Lost",
            state: "unreachable",
            reason: "asleep",
          }),
        ],
      };
      const said = yield* callFlockTool(flock, "collie_schedules", {}).pipe(
        Effect.provide(platformLayer),
      );
      expect(said).toContain("mk-pc:nightly");
      expect(said).toContain("upgrade Collie on vm-mk");
      expect(said).toContain("## away");
      expect(said).not.toContain("- (none)");
    }),
  ));

test("input a tool does not take is refused in the tool's own terms", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const said = yield* call([], "collie_do", {
        actions: [{ kind: "stop", run: "r-2", goal: "x" }],
      });
      expect(said).toContain("refused the request (InvalidInput)");
      expect(said).toContain("does not take goal");
    }),
  ));

test("News is read from every Herd on every Machine, and only what was handed over is settled", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* call(asked, "collie_news", {});
      expect(said).toContain(
        "[consequential] mk-pc:r-1: [Project inst-mk-pc:project-r1] r-1 finished.",
      );
      expect(said).toContain(
        "[consequential] vm-mk:r-1: [Project inst-vm-mk:project-r1] r-1 finished.",
      );
      const reads = Arr.filter(asked, ({ op }) => op === "news");
      expect(Arr.map(reads, ({ machine, payload }) => [machine, payload])).toEqual([
        ["mk-pc", expect.objectContaining({ herd: "h1", as: "sent", keys: [] })],
        ["vm-mk", expect.objectContaining({ herd: "h1", as: "sent", keys: [] })],
        ["mk-pc", expect.objectContaining({ herd: "h1", as: "read", keys: ["k1"] })],
        ["vm-mk", expect.objectContaining({ herd: "h1", as: "read", keys: ["k1"] })],
      ]);
    }),
  ));

test("a Machine nobody has is said to be no Machine, and nothing is done", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* call(asked, "collie_hold", { run: "vm-typo:r-2" });
      expect(said).toContain('No Machine "vm-typo"');
      expect(said).toContain("mk-pc, vm-mk");
      expect(asked).toEqual([]);
    }),
  ));

test("a Machine whose host is older than the Flock chat is written to by nothing, and says why", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = {
        machines: () => [machine("old-pc", [task({ id: "t-a", run: "r-1" })], asked, 1)],
        conversation: "flock@mk-pc",
        machineRule: () => undefined,
        setMachineRule: () => Effect.void,
        standingDirection: () => undefined,
        setStandingDirection: () => Effect.succeed(null),
        chatHarness: () => ({
          harness: "claude",
          model: undefined,
          effort: undefined,
        }),
        chatChoices: Effect.die("not asked"),
        setChatHarness: () => Effect.succeed(null),
        inSync: () => Effect.succeed(""),
        attachments: () => undefined,
        uploaded: new Map(),
        said: () => "hold it",
      };
      const hold = yield* callFlockTool(flock, "collie_hold", {
        run: "old-pc:r-1",
      });
      const news = yield* callFlockTool(flock, "collie_news", {});
      expect(asked).toEqual([]);
      expect(hold).toContain("upgrade Collie on old-pc");
      expect(news).toContain("upgrade Collie on old-pc");
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a Machine that stops answering costs a look for News its time, and the others still speak", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const wedged = machine("vm-mk", [], asked);
      const flock = {
        machines: () => [
          machine("mk-pc", [], asked),
          { ...wedged, door: { ...wedged.door, news: () => Effect.never } },
        ],
        conversation: "flock@mk-pc",
        machineRule: () => undefined,
        setMachineRule: () => Effect.void,
        standingDirection: () => undefined,
        setStandingDirection: () => Effect.succeed(null),
        chatHarness: () => ({
          harness: "claude",
          model: undefined,
          effort: undefined,
        }),
        chatChoices: Effect.die("not asked"),
        setChatHarness: () => Effect.succeed(null),
        inSync: () => Effect.succeed(""),
        attachments: () => undefined,
        uploaded: new Map(),
        said: () => undefined,
      };
      const looking = yield* callFlockTool(flock, "collie_news", {}).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      const said = yield* Fiber.join(looking);
      expect(said).toContain("[consequential] mk-pc:r-1");
      expect(said).toContain("vm-mk's News could not be read");
    }).pipe(Effect.provide([platformLayer, TestClock.layer()])),
  ));

const withUnread = (asked: Array<Asked>, board: ChatBoard) => ({
  machines: () => [
    machine("mk-pc", [task({ id: "t-a", run: "r-1", runs: ["r-1"] })], asked),
    unread("vm-mk", board),
  ],
  conversation: "flock@mk-pc",
  machineRule: () => undefined,
  setMachineRule: () => Effect.void,
  standingDirection: () => undefined,
  setStandingDirection: () => Effect.succeed(null),
  chatHarness: () => ({
    harness: "claude",
    model: undefined,
    effort: undefined,
  }),
  chatChoices: Effect.die("not asked"),
  setChatHarness: () => Effect.succeed(null),
  inSync: () => Effect.succeed(""),
  attachments: () => undefined,
  uploaded: new Map(),
  said: () => "hold it",
});

const UNREAD: ReadonlyArray<readonly [ChatBoard, string]> = [
  [
    { _tag: "Connecting", since: 0 },
    "vm-mk is still connecting; Desktop has waited 1 min 30 s for its first board",
  ],
  [
    {
      _tag: "Lost",
      state: "unreachable",
      reason: "ssh: connect to host vm-mk: Connection refused",
    },
    "vm-mk is out of reach: ssh: connect to host vm-mk: Connection refused",
  ],
  [
    { _tag: "Saved", at: epochMs("2026-10-07T12:00:00Z") },
    "vm-mk is only a board Desktop saved at 2026-10-07T12:00:00.000Z, with no live host since",
  ],
];

for (const [board, why] of UNREAD) {
  test(`a Machine with no live board (${board._tag}) is said with why in herd and News, and a write to it is refused with it`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.adjust("90 seconds");
        const asked: Array<Asked> = [];
        const flock = withUnread(asked, board);
        const herd = yield* callFlockTool(flock, "collie_herd", {});
        expect(herd).toContain("run mk-pc:r-1:");
        expect(herd).toContain(`- (${why})`);
        const news = yield* callFlockTool(flock, "collie_news", {});
        expect(news).toContain(`- (vm-mk's News could not be read: ${why})`);
        const named = yield* callFlockTool(flock, "collie_hold", {
          run: "vm-mk:r-1",
        });
        expect(named).toBe(`hold: failed — ${why}. Nothing was done on vm-mk.`);
        const bare = yield* callFlockTool(flock, "collie_hold", { run: "r-1" });
        expect(bare).toContain(why);
        expect(bare).toContain("name it as mk-pc:r-1");
        const workspaces = yield* callFlockTool(flock, "collie_workspaces", {});
        expect(workspaces).toContain(`## vm-mk\n\n${why}`);
        expect(
          Arr.filter(asked, ({ op }) => op !== "news" && op !== "declare" && op !== "read"),
        ).toEqual([]);
        expect(Arr.filter(asked, ({ machine }) => machine === "vm-mk")).toEqual([]);
      }).pipe(Effect.provide([platformLayer, TestClock.layer()])),
    ));
}

test("startup read tools: workspaces use an open chat door while the first board is still connecting", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const board: ChatBoard = { _tag: "Connecting", since: 0 };
      const vm: ChatMachine = { ...machine("vm-mk", [], asked), board };
      const flock = { ...withUnread(asked, board), machines: () => [vm] };

      const workspaces = yield* callFlockTool(flock, "collie_workspaces", {});
      expect(workspaces).toContain("## vm-mk\n\ncollie_workspaces answered by vm-mk");
      expect(vm.board).toEqual({ _tag: "Connecting", since: 0 });
      expect(yield* callFlockTool(flock, "collie_herd", {})).toContain("still connecting");
      expect(yield* callFlockTool(flock, "collie_hold", { run: "vm-mk:r-history" })).toContain(
        "Nothing was done on vm-mk",
      );
      expect(asked).toEqual([
        {
          machine: "vm-mk",
          op: "read",
          payload: { tool: "collie_workspaces", input: {} },
        },
      ]);
    }).pipe(Effect.provide(platformLayer)),
  ));

test("startup read tools: explicitly qualified receipts use the connecting Machine without enabling writes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const board: ChatBoard = { _tag: "Connecting", since: 0 };
      const vm: ChatMachine = { ...machine("vm-mk", [], asked), board };
      const local = machine(
        "mk-pc",
        [task({ id: "t-local", run: "r-history", runs: ["r-history"] })],
        asked,
      );
      const flock = {
        ...withUnread(asked, board),
        machines: () => [local, vm],
      };

      const receipts = yield* callFlockTool(flock, "collie_receipts", {
        run: "vm-mk:r-history",
      });
      expect(receipts).toContain("collie_receipts answered by vm-mk");
      expect(receipts).not.toContain("answered by mk-pc");
      expect(vm.board._tag).toBe("Connecting");
      expect(yield* callFlockTool(flock, "collie_hold", { run: "vm-mk:r-history" })).toContain(
        "Nothing was done on vm-mk",
      );
      expect(asked).toEqual([
        {
          machine: "vm-mk",
          op: "read",
          payload: { tool: "collie_receipts", input: { run: "r-history" } },
        },
      ]);
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a live Machine whose chat channel is not open yet is still a Machine, and says so", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const { door: _, ...doorless } = machine("vm-mk", [], asked);
      const said = yield* callFlockTool(
        { ...withUnread(asked, doorless.board), machines: () => [doorless] },
        "collie_hold",
        { run: "vm-mk:r-1" },
      );
      expect(said).toBe(
        "hold: failed — vm-mk's chat channel is not open yet. Nothing was done on vm-mk.",
      );
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a live Machine's board is read before its chat channel opens", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const { door: _, ...doorless } = machine(
        "vm-mk",
        [
          task({
            id: "t-b",
            run: "r-2",
            runs: ["r-2"],
            name: "Fix board bugs",
          }),
        ],
        asked,
      );
      const herd = yield* callFlockTool(
        { ...withUnread(asked, doorless.board), machines: () => [doorless] },
        "collie_herd",
        {},
      );
      expect(herd).toContain("run vm-mk:r-2: Fix board bugs");
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a Repo run is reached on its Machine by its bare id", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const fan = task({
        id: "t-fan",
        run: "r-fan",
        runs: ["r-fan"],
        state: "blocked",
        children: [{ repo: "api", run: "r-api", state: "blocked", mr: null }],
      });
      const flock = {
        ...flockOf(asked),
        machines: () => [machine("mk-pc", [], asked), machine("vm-mk", [fan], asked)],
      };
      const bare = yield* callFlockTool(flock, "collie_hold", { run: "r-api" });
      expect(bare).toBe("Held r-api");
      expect(asked.at(-1)).toMatchObject({ machine: "vm-mk", op: "control" });
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a live Machine is read from the board Desktop follows, with no board of its host's", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const herd = yield* call(asked, "collie_herd", {});
      expect(herd).toContain("run vm-mk:r-2: Fix board bugs");
      const workspaces = yield* call(asked, "collie_workspaces", {});
      expect(workspaces).toContain("collie_workspaces answered by vm-mk");
      const news = yield* call(asked, "collie_news", {});
      expect(news).toContain("[consequential] vm-mk:r-1");
    }),
  ));

const textOf = (content: ReadonlyArray<ToolContent>) =>
  Arr.join(
    Arr.map(content, (one) => (one.type === "text" ? one.text : "")),
    "\n",
  );

const callFile = (asked: Array<Asked>, name: string, input: JsonObject, files = true) =>
  callFileTool(
    {
      ...flockOf(asked),
      machines: () => [machine("vm-mk", [], asked, PROTOCOL, files)],
    },
    name,
    input,
  ).pipe(Effect.provide(platformLayer));

test("startup read tools: files can be read through the open door while writes still await the first board", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const board: ChatBoard = { _tag: "Connecting", since: 0 };
      const vm: ChatMachine = { ...machine("vm-mk", [], asked), board };
      const flock = { ...withUnread(asked, board), machines: () => [vm] };

      const read = yield* callFileTool(flock, "collie_read", {
        file_path: "vm-mk:/var/log/app.log",
        offset: 2,
        limit: 2,
      });
      expect(read).toEqual([{ type: "text", text: "     2\ttwo\n     3\tthree" }]);
      expect(vm.board._tag).toBe("Connecting");

      const written = yield* callFileTool(flock, "collie_write", {
        file_path: "vm-mk:/var/log/app.log",
        content: "replaced",
      });
      expect(textOf(written)).toContain("still connecting");
      expect(Arr.some(asked, ({ op }) => op === "readFile")).toBe(true);
      expect(Arr.filter(asked, ({ op }) => op !== "readFile")).toEqual([]);
    }).pipe(Effect.provide(platformLayer)),
  ));

test("collie_read reaches the named Machine's host with the bare path, and answers numbered lines", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const read = yield* callFile(asked, "collie_read", {
        file_path: "vm-mk:/var/log/app.log",
        offset: 2,
        limit: 2,
      });
      expect(read).toEqual([{ type: "text", text: "     2\ttwo\n     3\tthree" }]);
      expect(
        Option.getOrUndefined(Arr.findFirst(asked, ({ op }) => op === "readFile"))?.payload,
      ).toMatchObject({
        path: "/var/log/app.log",
      });
    }),
  ));

test("collie_read of an image is the image, and of another binary its name, size and type", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect(
        yield* callFile([], "collie_read", {
          file_path: "vm-mk:/tmp/shot.png",
        }),
      ).toEqual([
        {
          type: "image",
          data: Buffer.from(png(640, 480), "latin1").toString("base64"),
          mimeType: "image/png",
        },
      ]);
      const wide = yield* callFile([], "collie_read", {
        file_path: "vm-mk:/tmp/wide.png",
      });
      expect(textOf(wide)).toContain("2560×1600: not shown");
      const zip = yield* callFile([], "collie_read", {
        file_path: "vm-mk:/tmp/trace.zip",
      });
      expect(zip[0]).toMatchObject({ type: "text" });
      expect(textOf(zip)).toContain("vm-mk:/tmp/trace.zip is application/zip, 4 bytes");
    }),
  ));

test("collie_read takes 8 MB of a text file with no newlines, and shows 2000 characters of its line", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const read = yield* callFile(asked, "collie_read", {
        file_path: "vm-mk:/tmp/bundle.js",
      });
      expect(textOf(read).length).toBeLessThan(2100);
      expect(Arr.filter(asked, ({ op }) => op === "readFile")).toHaveLength(3);
    }),
  ));

test("a file tool on a Machine without them is told to upgrade, and a bare path to name one", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const old = yield* callFile(
        asked,
        "collie_glob",
        { pattern: "*.ts", path: "vm-mk:/src" },
        false,
      );
      expect(textOf(old)).toContain("upgrade Collie on vm-mk");
      const bare = yield* callFile(asked, "collie_read", {
        file_path: "/var/log/app.log",
      });
      expect(textOf(bare)).toContain("<machine>:<path>");
      expect(Arr.filter(asked, ({ op }) => op !== "declare")).toEqual([]);
    }),
  ));

test("collie_write and collie_edit go to the Machine's host in the human's words, under a request", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      yield* callFile(asked, "collie_edit", {
        file_path: "vm-mk:/etc/app.ini",
        old_string: "a=1",
        new_string: "a=2",
        replace_all: true,
      });
      expect(Arr.map(asked, ({ op }) => op)).toEqual(["declare", "editFile"]);
      expect(asked[0]!.payload).toMatchObject({
        said: "stop the board bugs one",
      });
      expect(asked[1]!.payload).toMatchObject({
        path: "/etc/app.ini",
        oldString: "a=1",
        newString: "a=2",
        replaceAll: true,
      });
      const grep = yield* callFile(asked, "collie_grep", {
        pattern: "TODO",
        path: "vm-mk:/src",
        "-i": true,
        output_mode: "content",
      });
      expect(grep).toEqual([{ type: "text", text: "vm-mk:/src/a.ts" }]);
      expect(asked.at(-1)?.payload).toMatchObject({
        pattern: "TODO",
        path: "/src",
        ignoreCase: true,
        outputMode: "content",
      });
    }),
  ));

const reads = (asked: Array<Asked>) =>
  Arr.map(
    Arr.filter(asked, ({ op }) => op === "read"),
    ({ machine, payload }) => ({ machine, payload }),
  );

test("a Run named on a Machine is read by that Machine's host, under its own id, and headed with its name", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* call(asked, "collie_run", { run: "vm-mk:r-2" });
      expect(reads(asked)).toEqual([
        {
          machine: "vm-mk",
          payload: { tool: "collie_run", input: { run: "r-2" } },
        },
      ]);
      expect(said).toBe("## vm-mk\n\ncollie_run answered by vm-mk");
    }),
  ));

test("a bare id only one Machine has is read there", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* call(asked, "collie_receipts", { run: "r-2" });
      expect(reads(asked)).toEqual([
        {
          machine: "vm-mk",
          payload: { tool: "collie_receipts", input: { run: "r-2" } },
        },
      ]);
      expect(said).toStartWith("## vm-mk");
      const both: Array<Asked> = [];
      expect(yield* call(both, "collie_run", { run: "r-1" })).toContain(
        "is on more than one Machine",
      );
      expect(reads(both)).toEqual([]);
    }),
  ));

test("a change's diff is read by the host of the Machine whose Run names it, under the Run's own id", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const input = {
        mr: "mr:gitlab.example.com/a/b!7",
        file: "src/a.ts",
        start: 201,
      };
      const said = yield* call(asked, "collie_change_diff", {
        run: "vm-mk:r-2",
        ...input,
      });
      expect(reads(asked)).toEqual([
        {
          machine: "vm-mk",
          payload: {
            tool: "collie_change_diff",
            input: { ...input, run: "r-2" },
          },
        },
      ]);
      expect(said).toBe("## vm-mk\n\ncollie_change_diff answered by vm-mk");
    }),
  ));

test("where work can start is every Machine's own answer, a section each, and a naming rule with no example path", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* call(asked, "collie_workspaces", {});
      expect(Arr.map(reads(asked), ({ machine }) => machine).sort()).toEqual(["mk-pc", "vm-mk"]);
      expect(said).toContain("## mk-pc\n\ncollie_workspaces answered by mk-pc");
      expect(said).toContain("## vm-mk\n\ncollie_workspaces answered by vm-mk");
      expect(said).toContain("as <machine>: followed by a workspace id");
      expect(said).not.toContain("/home/");
    }),
  ));

test("a broken chat transport is reported truthfully, a slow host times out, and the rest still answer", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const old = machine("vm-mk", [], asked);
      const slow = machine("vm-slow", [], asked);
      const flock = {
        machines: () => [
          machine("mk-pc", [], asked),
          {
            ...old,
            door: {
              ...old.door,
              read: () =>
                Effect.fail(
                  new RpcClientError({
                    reason: new RpcClientDefect({
                      message: "Unknown socket error",
                      cause: null,
                    }),
                  }),
                ),
            },
          },
          { ...slow, door: { ...slow.door, read: () => Effect.never } },
        ],
        conversation: "flock@mk-pc",
        said: () => undefined,
        machineRule: () => undefined,
        setMachineRule: () => Effect.void,
        standingDirection: () => undefined,
        setStandingDirection: () => Effect.succeed(null),
        chatHarness: () => ({
          harness: "claude",
          model: undefined,
          effort: undefined,
        }),
        chatChoices: Effect.die("not asked"),
        setChatHarness: () => Effect.succeed(null),
        inSync: () => Effect.succeed(""),
        attachments: () => undefined,
        uploaded: new Map(),
      };
      const reading = yield* callFlockTool(flock, "collie_workspaces", {}).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      const said = yield* Fiber.join(reading);
      expect(said).toContain("vm-mk's chat connection failed");
      expect(said).toContain("Unknown socket error");
      expect(said).not.toContain("upgrade Collie on vm-mk");
      expect(said).toContain("## vm-slow\n\nvm-slow did not answer within 10 s.");
      expect(said).not.toContain("upgrade Collie on vm-slow");
      expect(said).toContain("collie_workspaces answered by mk-pc");
    }).pipe(Effect.provide([platformLayer, TestClock.layer()])),
  ));

test("the chat reads whether each Machine is in sync, and syncs the one it names", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect(yield* call([], "collie_in_sync", {})).toBe("every Machine is in sync");
      expect(yield* call([], "collie_in_sync", { sync: "vm-mk" })).toBe("synced vm-mk");
    }),
  ));

test("the Machine rule is read back as saved, and replaced with what the human asked for", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      saved = undefined;
      expect(yield* call([], "collie_machine_rule", {})).toBe(
        "There is no Machine rule: the human has not said which Machine work goes to.",
      );
      expect(
        yield* call([], "collie_machine_rule", {
          rule: " Frontend work is on the laptop\n",
        }),
      ).toBe('The Machine rule is now: "Frontend work is on the laptop"');
      expect(savedRule()).toBe("Frontend work is on the laptop");
      expect(yield* call([], "collie_machine_rule", {})).toBe(
        'The Machine rule is: "Frontend work is on the laptop"',
      );
      expect(yield* call([], "collie_machine_rule", { rule: "" })).toBe(
        "The Machine rule is cleared.",
      );
      expect(savedRule()).toBe("");
    }),
  ));

test("the Standing direction is read back, replaced by exactly what is asked, refused over 4,000 characters and cleared", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      flockSettings = NO_FLOCK_SETTINGS;
      const kept = () => flockSettings.settings.standing_direction?.value ?? null;
      expect(yield* call([], "collie_direction", {})).toBe(
        "There is no standing direction: the human has not asked any chat to keep one.",
      );
      const replaced = yield* call([], "collie_direction", {
        text: "  Stage only;\nproduction waits for my go.\n",
      });
      expect(replaced).toContain('"Stage only;\nproduction waits for my go."');
      expect(kept()).toBe("Stage only;\nproduction waits for my go.");
      const read = yield* call([], "collie_direction", {});
      expect(read).toContain('"Stage only;\nproduction waits for my go."');
      expect(read).toContain("2026-11-04");

      const tooLong = yield* call([], "collie_direction", {
        text: Str.repeat(4001)("x"),
      });
      expect(tooLong).toContain("4,000");
      expect(kept()).toBe("Stage only;\nproduction waits for my go.");

      expect(yield* call([], "collie_direction", { text: "" })).toBe(
        "The standing direction is cleared.",
      );
      expect(kept()).toBeNull();
    }),
  ));

const HELD =
  "The conversation is held on claude. Its session runs on claude/opus at medium effort now.";

test("the chat's model listing explains reads in progress and the table fallback reason", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const read = (offered: ChatChoices["harnesses"][number]["offered"]) =>
        callFlockTool(
          {
            ...flockOf([]),
            chatChoices: Effect.succeed({
              heldOn: "claude",
              runsOn: null,
              turning: false,
              harnesses: [
                {
                  harness: "claude",
                  label: "Claude Code",
                  installed: true,
                  offered,
                },
              ],
            }),
          },
          "collie_chat_harness",
          {},
        ).pipe(Effect.provide(platformLayer));
      expect(yield* read({ from: "reading" })).toContain("claude's models are still being read.");
      const failed = yield* read({
        from: "table",
        why: "Claude Code exited before answering",
        unset: { harness: "claude", model: "opus", effort: "medium" },
        models: [
          {
            id: "opus",
            label: "opus",
            efforts: ["low", "medium", "high"],
            unsetEffort: "medium",
          },
        ],
      });
      expect(failed).toContain(
        "Claude Code's list could not be read: Claude Code exited before answering. Showing Collie's table.",
      );
      expect(failed).toContain("claude offers opus (low, medium, high).");
    }),
  ));

test("the chat reads what it runs on, and changes its model with Settings' checks, from the next message", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      chat = { proactive: true };
      const read = yield* call([], "collie_chat_harness", {});
      expect(Str.split(read, "\n").slice(0, 2)).toEqual([
        "The Flock chat is set to claude, with no model set, so it runs as opus, with no effort set, so it runs at medium.",
        HELD,
      ]);
      expect(read).toContain(
        "claude offers fable (low, medium, high, xhigh, max), opus (low, medium, high, xhigh, max),",
      );
      expect(yield* call([], "collie_chat_harness", { model: "sonnet" })).toBe(
        "The Flock chat is now set to claude, model sonnet, with no effort set, so it runs at medium. It applies with the next message.",
      );
      expect(chat.chatModel).toBe("sonnet");
      const refused = yield* call([], "collie_chat_harness", {
        model: "gpt-6.1-sol",
      });
      expect(refused).toContain('"gpt-6.1-sol" is not a model claude takes');
      expect(refused).toContain("Nothing was changed.");
      expect(yield* call([], "collie_chat_harness", { harness: "unknown" })).toContain(
        "Nothing was changed.",
      );
      expect(chat).toEqual({ proactive: true, chatModel: "sonnet" });
      expect(yield* call([], "collie_chat_harness", { model: "" })).toBe(
        "The Flock chat is now set to claude, with no model set, so it runs as opus, with no effort set, so it runs at medium. It applies with the next message.",
      );
      expect(chat).toEqual({ proactive: true });
    }),
  ));

test("the chat sets, refuses, unsets and reads back its effort", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      chat = { proactive: true, chatModel: "sonnet" };
      const firstLine = (said: string) => Str.split(said, "\n")[0];
      expect(firstLine(yield* call([], "collie_chat_harness", {}))).toBe(
        "The Flock chat is set to claude, model sonnet, with no effort set, so it runs at medium.",
      );
      expect(yield* call([], "collie_chat_harness", { effort: "high" })).toBe(
        "The Flock chat is now set to claude, model sonnet, at high effort. It applies with the next message.",
      );
      expect(chat).toEqual({
        proactive: true,
        chatModel: "sonnet",
        chatEffort: "high",
      });
      expect(firstLine(yield* call([], "collie_chat_harness", {}))).toBe(
        "The Flock chat is set to claude, model sonnet, at high effort.",
      );
      expect(yield* call([], "collie_chat_harness", { effort: "off" })).toBe(
        '"off" is not an effort claude takes (low, medium, high, xhigh, max). Nothing was changed.',
      );
      expect(chat).toEqual({
        proactive: true,
        chatModel: "sonnet",
        chatEffort: "high",
      });
      expect(yield* call([], "collie_chat_harness", { effort: "" })).toBe(
        "The Flock chat is now set to claude, model sonnet, with no effort set, so it runs at medium. It applies with the next message.",
      );
      expect(chat).toEqual({ proactive: true, chatModel: "sonnet" });
    }),
  ));

test("the chat's read names where the conversation is held, that no session is warm, and each installed harness's models with their efforts", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      chat = { proactive: true, chatHarness: "pi" };
      const account: ChatChoices = {
        heldOn: "claude",
        runsOn: null,
        turning: false,
        harnesses: [
          {
            harness: "claude",
            label: "Claude Code",
            installed: true,
            offered: {
              from: "table",
              unset: { harness: "claude", model: "opus", effort: "medium" },
              models: [
                {
                  id: "opus",
                  label: "Opus 5.5",
                  efforts: ["low", "medium", "high"],
                  unsetEffort: "medium",
                },
                {
                  id: "claude-haiku-4-5-20251001",
                  label: "Haiku 4.5",
                  efforts: [],
                  unsetEffort: null,
                },
              ],
            },
          },
          {
            harness: "pi",
            label: "Pi",
            installed: true,
            offered: {
              from: "table",
              unset: {
                harness: "pi",
                model: "openai-codex/gpt-6.1-sol",
                effort: "high",
              },
              models: [
                {
                  id: "openai-codex/gpt-5.5",
                  label: "openai-codex/gpt-5.5",
                  efforts: ["low", "high"],
                  unsetEffort: "low",
                },
              ],
            },
          },
          {
            harness: "codex",
            label: "Codex",
            installed: false,
            offered: {
              from: "table",
              unset: { harness: "codex", model: "default", effort: null },
              models: [
                {
                  id: "gpt-5-codex",
                  label: "gpt-5-codex",
                  efforts: [],
                  unsetEffort: null,
                },
              ],
            },
          },
        ],
      };
      expect(
        yield* callFlockTool(
          { ...flockOf([]), chatChoices: Effect.succeed(account) },
          "collie_chat_harness",
          {},
        ).pipe(Effect.provide(platformLayer)),
      ).toBe(
        Arr.join(
          [
            "The Flock chat is set to pi, with no model set, so it runs as openai-codex/gpt-6.1-sol, with no effort set, so it runs at high.",
            "The conversation is held on claude; the next message starts a new one on pi. No session is warm.",
            "Claude Code's models are from Collie's table.",
            "claude offers opus (low, medium, high), claude-haiku-4-5-20251001 (no effort).",
            "Pi's models are from Collie's table.",
            "pi offers openai-codex/gpt-5.5 (low, high).",
          ],
          "\n",
        ),
      );
    }),
  ));

test("a start that names no Machine while several are reachable is still refused, rule or no rule", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      saved = "Everything is on the vm";
      const asked: Array<Asked> = [];
      const said = yield* call(asked, "collie_do", {
        actions: [{ kind: "start", workflow: "plan", inputs: {} }],
      });
      expect(said).toBe("start: failed — name the Machine it is for, as <machine>:<workspace>");
      expect(asked).toEqual([]);
      saved = undefined;
    }),
  ));

const carrying = (asked: Array<Asked>, dir: string, files: { readonly vm?: boolean } = {}) => ({
  ...flockOf(asked),
  machines: () => [
    machine("mk-pc", [], asked),
    machine(
      "vm-mk",
      [task({ id: "t-b", run: "r-2", runs: ["r-2"] })],
      asked,
      PROTOCOL,
      files.vm ?? true,
    ),
  ],
  attachments: () => [
    {
      id: `${pipe_("c", Str.repeat(64))}/shot.png`,
      name: "shot.png",
      size: 4,
      mediaType: "image/png",
      path: `${dir}/shot.png`,
    },
  ],
  uploaded: new Map(),
});

const withShot = <A, E>(body: (dir: string) => Effect.Effect<A, E, FileSystem.FileSystem>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "flock-carry-" });
      yield* fs.writeFileString(`${dir}/shot.png`, "PNG!");
      return yield* body(dir);
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  );

const start = (extra: JsonObject = {}) => ({
  actions: [
    {
      kind: "start",
      workflow: "plan",
      workspace: "vm-mk:/src/collie",
      inputs: {},
      project: "none",
      ...extra,
    },
  ],
});

const shotSha = new Bun.CryptoHasher("sha256").update("PNG!").digest("hex");

test("a start carries the turn's files, uploaded to its Machine once and handed over as paths there", () =>
  withShot((dir) =>
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = carrying(asked, dir);
      const said = yield* callFlockTool(flock, "collie_do", start()).pipe(
        Effect.provide(platformLayer),
      );
      expect(said).toBe("start: applied");
      const uploads = Arr.filter(asked, ({ op }) => op === "upload");
      expect(uploads).toEqual([
        {
          machine: "vm-mk",
          op: "upload",
          payload: {
            name: "shot.png",
            size: 4,
            sha256: shotSha,
            offset: 0,
            content: "UE5HIQ==",
          },
        },
      ]);
      expect(
        Option.getOrUndefined(Arr.findFirst(asked, ({ op }) => op === "act"))?.payload,
      ).toMatchObject({
        actions: [{ attachments: [`/state/uploads/${shotSha}/shot.png`] }],
      });
      expect(
        Option.getOrUndefined(Arr.findFirst(asked, ({ op }) => op === "declare"))?.payload,
      ).toMatchObject({
        said: "stop the board bugs one",
        attachments: ["shot.png"],
      });

      yield* callFlockTool(flock, "collie_do", start()).pipe(Effect.provide(platformLayer));
      expect(Arr.filter(asked, ({ op }) => op === "upload")).toHaveLength(1);

      const held = flock.uploaded.get("vm-mk")!.get(shotSha)!;
      flock.uploaded.get("vm-mk")!.set(shotSha, { ...held, at: held.at - 2 * 24 * 60 * 60 * 1000 });
      yield* callFlockTool(flock, "collie_do", start()).pipe(Effect.provide(platformLayer));
      expect(Arr.filter(asked, ({ op }) => op === "upload")).toHaveLength(2);
    }),
  ));

test("an offer taken on a Run named with its Machine goes to that Machine's host with the bare id and the turn's files", () =>
  withShot((dir) =>
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      yield* callFlockTool(carrying(asked, dir), "collie_do", {
        actions: [{ kind: "take_offer", run: "vm-mk:r-2", offer: "release" }],
      }).pipe(Effect.provide(platformLayer));
      expect(Option.getOrUndefined(Arr.findFirst(asked, ({ op }) => op === "act"))).toEqual({
        machine: "vm-mk",
        op: "act",
        payload: {
          actions: [
            {
              kind: "take_offer",
              run: "r-2",
              offer: "release",
              attachments: [`/state/uploads/${shotSha}/shot.png`],
            },
          ],
          request: expect.any(String),
        },
      });
    }),
  ));

test("a file over 100 MB, here or on another Machine, is refused before it is read whole", () =>
  withShot((dir) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${dir}/huge.bin`, "");
      yield* fs.truncate(`${dir}/huge.bin`, ATTACHMENT_BYTES + 1);
      const asked: Array<Asked> = [];
      const flock = carrying(asked, dir);
      const here = yield* callFlockTool(
        flock,
        "collie_do",
        start({ attachments: [`${dir}/huge.bin`] }),
      ).pipe(Effect.provide(platformLayer));
      expect(here).toContain(`${dir}/huge.bin is larger than 100 MB`);

      const [pc, vm] = flock.machines();
      const big = {
        ...pc!,
        door: {
          ...pc!.door,
          readFile: () =>
            Effect.succeed({
              path: "/big.log",
              size: ATTACHMENT_BYTES + 1,
              mediaType: "text/plain",
              content: "",
            }),
        },
      };
      const there = yield* callFlockTool(
        { ...flock, machines: () => [big, vm!] },
        "collie_do",
        start({ attachments: ["mk-pc:/big.log"] }),
      ).pipe(Effect.provide(platformLayer));
      expect(there).toContain("mk-pc:/big.log is larger than 100 MB");
      expect(Arr.filter(asked, ({ op }) => op === "upload" || op === "act")).toEqual([]);
    }),
  ));

test("[] carries no files, and a file already on the start's Machine goes as its own path", () =>
  withShot((dir) =>
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = carrying(asked, dir);
      yield* callFlockTool(flock, "collie_do", start({ attachments: [] })).pipe(
        Effect.provide(platformLayer),
      );
      yield* callFlockTool(
        flock,
        "collie_do",
        start({ attachments: ["vm-mk:/var/log/app.log"] }),
      ).pipe(Effect.provide(platformLayer));
      expect(Arr.filter(asked, ({ op }) => op === "upload")).toEqual([]);
      expect(
        Arr.map(
          Arr.filter(asked, ({ op }) => op === "act"),
          ({ payload }) => payload,
        ),
      ).toMatchObject([
        { actions: [{ attachments: [] }] },
        { actions: [{ attachments: ["/var/log/app.log"] }] },
      ]);
    }),
  ));

test("a turn of Desktop's own carries no files", () =>
  withShot((dir) =>
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = {
        ...carrying(asked, dir),
        said: () => undefined,
        attachments: () => undefined,
      };
      yield* callFlockTool(flock, "collie_do", start()).pipe(Effect.provide(platformLayer));
      expect(Arr.filter(asked, ({ op }) => op === "upload")).toEqual([]);
      expect(
        Option.getOrUndefined(Arr.findFirst(asked, ({ op }) => op === "act"))?.payload,
      ).not.toMatchObject({
        actions: [{ attachments: expect.anything() }],
      });
    }),
  ));

test("a start carrying files to a Machine whose Collie predates them is refused, and nothing starts", () =>
  withShot((dir) =>
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* callFlockTool(
        carrying(asked, dir, { vm: false }),
        "collie_do",
        start(),
      ).pipe(Effect.provide(platformLayer));
      expect(said).toContain("upgrade Collie on vm-mk");
      expect(Arr.filter(asked, ({ op }) => op === "act" || op === "upload")).toEqual([]);
    }),
  ));

test("a Machine whose Collie has no such operation is told to upgrade, and the rest still answer", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const old = machine("vm-mk", [], asked);
      const flock = {
        machines: () => [
          machine("mk-pc", [], asked),
          {
            ...old,
            door: {
              ...old.door,
              read: () => Effect.die("Unknown request tag: read"),
            },
          },
        ],
        conversation: "flock@mk-pc",
        said: () => undefined,
        machineRule: () => undefined,
        setMachineRule: () => Effect.void,
        standingDirection: () => undefined,
        setStandingDirection: () => Effect.succeed(null),
        chatHarness: () => ({
          harness: "claude",
          model: undefined,
          effort: undefined,
        }),
        chatChoices: Effect.die("not asked"),
        setChatHarness: () => Effect.succeed(null),
        inSync: () => Effect.succeed(""),
        attachments: () => undefined,
        uploaded: new Map(),
      };
      const said = yield* callFlockTool(flock, "collie_workspaces", {});
      expect(said).toContain("upgrade Collie on vm-mk");
      expect(said).toContain("collie_workspaces answered by mk-pc");
    }).pipe(Effect.provide(platformLayer)),
  ));

test("the Flock chat moves a Schedule between two Machines through the shared sequence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* call(asked, "collie_move_schedule", {
        schedule: "vm-mk:daily",
        to: "mk-pc",
        checkout: "/home/mk/collie",
      });
      expect(said).toContain('Moved "daily" from vm-mk to mk-pc');
      const changes = Arr.map(
        Arr.filter(asked, ({ op }) => op === "changeSchedule"),
        ({ machine, payload }) => [machine, payload],
      );
      expect(changes).toMatchObject([
        [
          "mk-pc",
          {
            change: {
              change: "add",
              paused: true,
              start: { workspace: "/home/mk/collie" },
            },
          },
        ],
        ["vm-mk", { change: { change: "remove", name: "daily" } }],
        ["mk-pc", { change: { change: "resume", name: "daily" } }],
      ]);
      for (const on of ["mk-pc", "vm-mk"]) {
        expect(Arr.some(asked, ({ machine, op }) => machine === on && op === "declare")).toBe(true);
      }
    }),
  ));

test("a Flock chat move to a Machine it cannot reach is refused, and nothing is changed", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* callFlockTool(
        {
          ...flockOf(asked),
          machines: () => [
            machine("vm-mk", [], asked),
            unread("mk-pc", {
              _tag: "Lost",
              state: "unreachable",
              reason: "ssh timed out",
            }),
          ],
        },
        "collie_move_schedule",
        { schedule: "vm-mk:daily", to: "mk-pc" },
      ).pipe(Effect.provide(platformLayer));
      expect(said).toContain("machine_unreachable");
      expect(Arr.filter(asked, ({ op }) => op === "changeSchedule")).toEqual([]);
    }),
  ));

test("a deliver to a Machine whose board speaks an older protocol is refused before anything is sent", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = {
        ...flockOf(asked),
        machines: () => [
          machine("old-pc", [task({ id: "t-a", run: "r-1", runs: ["r-1"] })], asked, PROTOCOL - 1),
          machine("vm-mk", [task({ id: "t-b", run: "r-2", runs: ["r-2"] })], asked),
        ],
      };
      const deliver = (run: string) => ({
        actions: [{ kind: "deliver", run, text: "look again" }],
      });
      expect(yield* callFlockTool(flock, "collie_do", deliver("r-1"))).toBe(
        "deliver: failed — its Collie is older than Desktop's chat; upgrade Collie on old-pc. Nothing was done there.",
      );
      expect(asked).toEqual([]);
      expect(yield* callFlockTool(flock, "collie_do", deliver("r-2"))).toBe("deliver: applied");
      expect(Arr.map(asked, ({ machine, op }) => `${machine} ${op}`)).toEqual([
        "vm-mk declare",
        "vm-mk act",
      ]);
    }).pipe(Effect.provide(platformLayer)),
  ));

const holding = (
  name: string,
  asked: Array<Asked>,
  runs: ReadonlyArray<string>,
  answer?: ChatDoor["progress"],
) => {
  const reached = machine(name, [], asked);
  const progress: ChatDoor["progress"] =
    answer ??
    (({ runId }) =>
      Effect.succeed(
        runs.includes(runId) ? { ready: { ready: false, missing: [] }, ci: null, steps: [] } : null,
      ));
  return { ...reached, door: { ...reached.door, progress } };
};

const flockOn = (asked: Array<Asked>, machines: ReadonlyArray<ChatMachine>) => ({
  ...flockOf(asked),
  machines: () => machines,
});

test("collie_herd lists each Machine's suggested Projects with the Machine that takes them", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const offering: ChatMachine = {
        ...machine("vm-mk", [], asked),
        board: {
          _tag: "Live",
          herds: [{ id: "h1" }],
          tasks: [],
          protocol: PROTOCOL,
          files: true,
          suggestions: [
            {
              key: "repo:github.com/cego/alpha",
              name: "Alpha",
              repository: "github.com/cego/alpha",
              forge: "github",
              tasks: ["task-1"],
            },
          ],
        },
      };
      const said = yield* callFlockTool(
        flockOn(asked, [machine("mk-pc", [], asked), offering]),
        "collie_herd",
        {},
      ).pipe(Effect.provide(platformLayer));
      expect(said).toContain(
        '- repo:github.com/cego/alpha on vm-mk: "Alpha", repository github.com/cego/alpha, Tasks task-1',
      );
    }),
  ));

test("a bare id no board lists yet is read on the one Machine whose host has it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = flockOn(asked, [
        holding("mk-pc", asked, []),
        holding("vm-mk", asked, ["r-new"]),
      ]);
      expect(yield* callFlockTool(flock, "collie_run", { run: "r-new" })).toBe(
        "## vm-mk\n\ncollie_run answered by vm-mk",
      );
      expect(reads(asked)).toEqual([
        {
          machine: "vm-mk",
          payload: { tool: "collie_run", input: { run: "r-new" } },
        },
      ]);
      const nowhere: Array<Asked> = [];
      const none = flockOn(nowhere, [holding("mk-pc", nowhere, []), holding("vm-mk", nowhere, [])]);
      expect(yield* callFlockTool(none, "collie_run", { run: "r-new" })).toBe(
        'No Run "r-new" on any Machine. Nothing was done; collie_herd lists them as <machine>:<id>.',
      );
      expect(nowhere).toEqual([]);
    }).pipe(Effect.provide(platformLayer)),
  ));

for (const [why, answer, said] of [
  ["fails", () => Effect.die("no progress"), "no progress"],
  ["does not answer", () => Effect.never, "mk-pc did not answer within 10 s"],
] as const) {
  test(`a Machine whose host ${why} when asked about a bare id is unread, and nothing is done`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const asked: Array<Asked> = [];
        const flock = flockOn(asked, [
          holding("mk-pc", asked, [], answer),
          holding("vm-mk", asked, ["r-new"]),
        ]);
        const reading = yield* callFlockTool(flock, "collie_run", {
          run: "r-new",
        }).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 minute");
        const refused = yield* Fiber.join(reading);
        expect(refused).toStartWith(
          'Run "r-new" is on vm-mk, and mk-pc could not be checked for one too (',
        );
        expect(refused).toContain(said);
        expect(refused).toContain("name it as vm-mk:r-new");
        expect(asked).toEqual([]);
      }).pipe(Effect.provide([platformLayer, TestClock.layer()])),
    ));
}

test("a hold and a run-scoped action on a bare id no board lists go to the Machine whose host has it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = flockOn(asked, [
        holding("mk-pc", asked, []),
        holding("vm-mk", asked, ["r-new"]),
      ]);
      expect(yield* callFlockTool(flock, "collie_hold", { run: "r-new" })).toBe("Held r-new");
      expect(
        yield* callFlockTool(flock, "collie_do", {
          actions: [{ kind: "stop", run: "r-new" }],
        }),
      ).toBe("stop: applied");
      expect(Arr.map(asked, ({ machine, op }) => `${machine} ${op}`)).toEqual([
        "vm-mk declare",
        "vm-mk control",
        "vm-mk declare",
        "vm-mk act",
      ]);
      expect(asked[3]!.payload).toMatchObject({
        actions: [{ kind: "stop", run: "r-new" }],
      });
    }).pipe(Effect.provide(platformLayer)),
  ));

test("an answer its Machine never confirms is said as not confirmed, and nothing after it is sent", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const silent = machine("vm-mk", [task({ id: "t-b", run: "r-2", runs: ["r-2"] })], asked);
      const flock = flockOn(asked, [
        {
          ...silent,
          door: {
            ...silent.door,
            act: (payload) =>
              Effect.sync(() => asked.push({ machine: "vm-mk", op: "act", payload })).pipe(
                Effect.andThen(Effect.never),
              ),
          },
        },
      ]);
      const said = yield* fastForward(
        callFlockTool(flock, "collie_do", {
          actions: [
            { kind: "answer", run: "r-2", choiceId: "next-1", answer: "yes" },
            { kind: "stop", run: "r-2" },
          ],
        }),
        1000,
      );
      expect(said).toContain(
        "answer: not confirmed — vm-mk did not confirm the answer to r-2 within 30 s, 3 times. It may still land; Try again sends the same request, which vm-mk takes at most once.",
      );
      const acts = Arr.filter(asked, ({ op }) => op === "act");
      expect(acts).toHaveLength(3);
      expect(new Set(Arr.map(acts, ({ payload }) => stringifyJson(payload))).size).toBe(1);
    }).pipe(Effect.provide(platformLayer)),
  ));

const keeping = () => {
  const lines: Array<Attempted> = [];
  return {
    lines,
    log: (line: Attempted) => Effect.sync(() => void lines.push(line)),
  };
};

for (const kind of ["start", "deliver"] as const) {
  test(`a disconnected ${kind} is unknown, is not replayed, and an explicit retry keeps its identity`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const asked: Array<Asked> = [];
        const live = machine("vm-mk", [task({ id: "t-b", run: "r-2", runs: ["r-2"] })], asked);
        const submitted: Array<string> = [];
        const accepted = new Set<string>();
        let outcomes = 0;
        let disconnected = true;
        const flock = flockOn(asked, [
          {
            ...live,
            door: {
              ...live.door,
              act: ({ request }) =>
                Effect.suspend(() => {
                  submitted.push(request);
                  if (!accepted.has(request)) {
                    accepted.add(request);
                    outcomes++;
                  }
                  if (disconnected) {
                    disconnected = false;
                    return Effect.fail(
                      new RpcClientError({
                        reason: new RpcClientDefect({
                          message: "reply lost after submission",
                          cause: null,
                        }),
                      }),
                    );
                  }
                  return Effect.succeed([{ kind, state: "applied" as const, note: "received" }]);
                }),
            },
          },
        ]);
        const actions =
          kind === "start"
            ? [
                {
                  kind,
                  workflow: "general",
                  workspace: "vm-mk:projects-root",
                  inputs: { goal: "fixture" },
                  project: "none",
                },
              ]
            : [{ kind, run: "vm-mk:r-2", agent: "build", text: "fixture" }];
        const first = yield* callFlockTool(flock, "collie_do", { actions });
        expect(first).toContain(`${kind}: not confirmed`);
        expect(first).toContain("outcome is unknown");
        expect(first).toMatch(/^Request: \S+\n/);
        expect(submitted).toHaveLength(1);
        const request_id = pipe_(Str.split(first, "\n")[0], Str.slice("Request: ".length));
        const retry = yield* callFlockTool(flock, "collie_do", {
          actions,
          request_id,
        });
        expect(retry).toContain(`${kind}: applied`);
        expect(submitted).toEqual([`${request_id}-0`, `${request_id}-0`]);
        expect(outcomes).toBe(1);
      }).pipe(Effect.provide(platformLayer)),
    ));
}

test("a host that never takes the chat's declaration ends the write as not confirmed, logged each try", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const { lines, log } = keeping();
      const mute = machine("vm-mk", [task({ id: "t-b", run: "r-2", runs: ["r-2"] })], asked);
      const flock = {
        ...flockOn(asked, [{ ...mute, door: { ...mute.door, declare: () => Effect.never } }]),
        actionsLog: log,
      };
      const stop = yield* fastForward(
        callFlockTool(flock, "collie_do", {
          actions: [{ kind: "stop", run: "r-2" }],
        }),
        1000,
      );
      expect(stop).toContain("stop: not confirmed — vm-mk did not confirm the stop to r-2");
      const held = yield* fastForward(callFlockTool(flock, "collie_hold", { run: "r-2" }), 1000);
      expect(held).toStartWith("hold: not confirmed — vm-mk did not confirm the hold to r-2");
      expect(Arr.map(lines, ({ kind, ended }) => `${kind} ${ended}`)).toEqual([
        "stop timed-out",
        "stop timed-out",
        "stop timed-out",
        "hold timed-out",
        "hold timed-out",
        "hold timed-out",
      ]);
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a disconnected proposal returns its retry id without submitting a second write", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const live = machine("vm-mk", [], asked);
      const submitted: Array<string> = [];
      const flock = flockOn(asked, [
        {
          ...live,
          door: {
            ...live.door,
            propose: ({ request }) =>
              Effect.sync(() => submitted.push(request)).pipe(
                Effect.andThen(
                  Effect.fail(
                    new RpcClientError({
                      reason: new RpcClientDefect({
                        message: "lost acknowledgement",
                        cause: null,
                      }),
                    }),
                  ),
                ),
              ),
          },
        },
      ]);
      const said = yield* callFlockTool(flock, "collie_propose", {
        interpretation: "fixture",
        actions: [
          {
            kind: "start",
            workflow: "general",
            workspace: "vm-mk:projects-root",
            inputs: { goal: "fixture" },
          },
        ],
      });
      expect(said).toContain("outcome is unknown");
      expect(said).toMatch(/^Request: \S+\n/);
      expect(submitted).toEqual([pipe_(Str.split(said, "\n")[0], Str.slice("Request: ".length))]);
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a chat write refused before it is sent is logged as not sent, with Desktop's reason", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const { lines, log } = keeping();
      const flock = {
        ...flockOn(asked, [
          machine("old-pc", [task({ id: "t-a", run: "r-1", runs: ["r-1"] })], asked, PROTOCOL - 1),
        ]),
        actionsLog: log,
      };
      yield* callFlockTool(flock, "collie_do", {
        actions: [{ kind: "stop", run: "r-1" }],
      });
      yield* callFlockTool(flock, "collie_hold", { run: "r-1" });
      expect(asked).toEqual([]);
      expect(lines).toMatchObject([
        {
          door: "chat",
          machine: "old-pc",
          kind: "stop",
          about: "r-1",
          attempt: 0,
          ended: "not-sent",
        },
        {
          door: "chat",
          machine: "old-pc",
          kind: "hold",
          about: "r-1",
          attempt: 0,
          ended: "not-sent",
        },
      ]);
      expect(lines[0]!.reason).toContain("its Collie is older than Desktop's chat");
      expect(lines[0]!.request).toBeString();
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a refusal that quotes what the chat sent is logged without it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const { lines, log } = keeping();
      const quoting = machine("vm-mk", [task({ id: "t-b", run: "r-2", runs: ["r-2"] })], asked);
      const flock = {
        ...flockOn(asked, [
          {
            ...quoting,
            door: {
              ...quoting.door,
              act: () =>
                Effect.succeed([
                  {
                    kind: "answer",
                    state: "failed",
                    note: '"PRIVATE_ANSWER_123" is not one of A, B',
                  },
                ]),
            },
          },
        ]),
        actionsLog: log,
      };
      const said = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "answer",
            run: "r-2",
            choiceId: "next-1",
            answer: "PRIVATE_ANSWER_123",
          },
        ],
      });
      expect(said).toContain("PRIVATE_ANSWER_123");
      expect(lines).toHaveLength(1);
      expect(lines[0]!.ended).toBe("refused");
      expect(lines[0]!.reason).toContain("is not one of A, B");
      expect(lines[0]!.reason).not.toContain("PRIVATE_ANSWER_123");
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a confirmation whose proposed action fails is logged with its kinds and states only", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const { lines, log } = keeping();
      const proposing = machine(
        "vm-mk",
        [
          task({
            id: "t-b",
            run: "r-2",
            runs: ["r-2"],
            decision: {
              kind: "proposal",
              id: "p-1",
              hash: "h",
              text: "Answer it",
              actions: [],
            },
          }),
        ],
        asked,
      );
      const flock = {
        ...flockOn(asked, [
          {
            ...proposing,
            door: {
              ...proposing.door,
              confirm: ({ proposal }) =>
                Effect.succeed({
                  proposal,
                  results: [
                    {
                      index: 0,
                      kind: "answer",
                      state: "failed",
                      note: '"PRIVATE_CONFIRM_ANSWER_123" is not one of A, B',
                      run: "r-2",
                    },
                  ],
                }),
            },
          },
        ]),
        actionsLog: log,
      };
      const said = yield* callFlockTool(flock, "collie_do", {
        actions: [{ kind: "confirm", proposal: "p-1", hash: "h" }],
      });
      expect(said).toContain("PRIVATE_CONFIRM_ANSWER_123");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        kind: "confirm",
        ended: "refused",
        reason: "answer failed",
      });
    }).pipe(Effect.provide(platformLayer)),
  ));

const standInHelle = (projects: ReadonlyArray<HelleProject>, calls: Array<string>) =>
  Bun.serve({
    port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      calls.push(`${request.method} ${pathname}`);
      if (request.headers.get("authorization") !== "Bearer token-abc") {
        return Response.json({ detail: "unauthorized" }, { status: 401 });
      }
      if (pathname === "/api/v1/me") {
        return Response.json({ user_id: "u-mk", display_name: "mk" });
      }
      if (pathname === "/api/v1/projects") {
        return Response.json(projects);
      }
      if (pathname === "/api/v1/projects/frontend/claim") {
        return Response.json({ position: 2, already_queued: false });
      }
      if (pipe_(pathname, Str.endsWith("/release"))) {
        return Response.json({ released: true });
      }
      return Response.json({ detail: "not found" }, { status: 404 });
    },
  });

const askHelle = (token: string | null, input: JsonObject) =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        standInHelle(
          [
            {
              slug: "frontend",
              group: "Players",
              holder: { user_id: "u-ann", display_name: "ann" },
              queue: [{ user_id: "u-bo", display_name: "bo" }],
            },
            {
              slug: "backend",
              group: null,
              holder: { user_id: "u-mk", display_name: "mk" },
            },
            { slug: "docs" },
          ],
          calls,
        ),
      ),
      (server) => Effect.promise(() => server.stop(true)),
    );
    const flock = {
      ...flockOf([]),
      helle: Effect.succeed(
        token === null ? null : { url: `http://127.0.0.1:${server.port}`, token },
      ),
    };
    const said = yield* callFlockTool(flock, "collie_helle", input);
    return { said, calls };
  }).pipe(Effect.scoped, Effect.provide(platformLayer));

test("collie_helle lists every Helle project with its holder and queue, the human's own marked", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { said, calls } = yield* askHelle("token-abc", {});
      expect(said).toContain("Players/frontend: held by ann; queued: bo");
      expect(said).toContain("backend: held by you (mk)");
      expect(said).toContain("docs: free");
      expect(calls).toEqual(["GET /api/v1/me", "GET /api/v1/projects"]);
    }),
  ));

test("collie_helle claims a project, saying where the human stands, and releases one", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const claimed = yield* askHelle("token-abc", { claim: "frontend" });
      expect(claimed.said).toBe("Claimed frontend in Helle: queued at position 2.");
      expect(claimed.calls).toEqual(["POST /api/v1/projects/frontend/claim"]);
      const released = yield* askHelle("token-abc", { release: "frontend" });
      expect(released.said).toBe("Released frontend in Helle.");
      expect(released.calls).toEqual(["POST /api/v1/projects/frontend/release"]);
    }),
  ));

test("collie_helle asked to claim one project and release another does both, the release first", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { said, calls } = yield* askHelle("token-abc", {
        claim: "frontend",
        release: "backend",
      });
      expect(calls).toEqual([
        "POST /api/v1/projects/backend/release",
        "POST /api/v1/projects/frontend/claim",
      ]);
      expect(said).toBe(
        "Released backend in Helle.\nClaimed frontend in Helle: queued at position 2.",
      );
    }),
  ));

test("collie_helle still says what it released when the claim after it fails", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { said, calls } = yield* askHelle("token-abc", {
        claim: "nope",
        release: "backend",
      });
      expect(calls).toEqual([
        "POST /api/v1/projects/backend/release",
        "POST /api/v1/projects/nope/claim",
      ]);
      expect(said).toStartWith("Released backend in Helle.\n");
      expect(said).toContain("answered 404");
    }),
  ));

test("collie_helle says what Helle answered when it refuses, and how to give Desktop a token it lacks", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect((yield* askHelle("token-old", {})).said).toContain("answered 401");
      const missing = yield* askHelle(null, {});
      expect(missing.said).toContain("Desktop holds no Helle token");
      expect(missing.said).toContain("/helle token");
      expect(missing.calls).toEqual([]);
      expect((yield* askHelle("token-abc", { claim: "nope" })).said).toContain("answered 404");
    }),
  ));

const PAYMENTS = { installation: "i-vm-mk", id: "payments" };

test("Flock chat creates a Project on the named Machine and changes a repository on the Project's owner", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const pc = machine("mk-pc", [], asked);
      const vm = machine("vm-mk", [], asked);
      const payments = {
        ...PAYMENTS,
        name: "Payments",
        archived: false,
        starred: false,
        tasks: 0,
        needs: 0,
      };
      const flock = {
        ...flockOf(asked),
        machines: () => [pc, { ...vm, board: { ...vm.board, projects: [payments] } }],
      };
      const repository = "github.com/cego/payments";
      const said = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "project_create",
            name: "Collie",
            machine: "mk-pc",
            repository: "github.com/cego/collie",
          },
          { kind: "project_set_repository", project: PAYMENTS.id, repository },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(said).toBe("project_create: applied\nproject_set_repository: applied");
      const actions = Arr.filter(asked, ({ op }) => op === "act");
      expect(actions).toMatchObject([
        {
          machine: "mk-pc",
          payload: {
            actions: [
              {
                kind: "project_create",
                name: "Collie",
                repository: "github.com/cego/collie",
              },
            ],
          },
        },
        {
          machine: "vm-mk",
          payload: {
            actions: [
              {
                kind: "project_set_repository",
                project: PAYMENTS.id,
                repository,
              },
            ],
          },
        },
      ]);
      expect(actions[0]?.payload).not.toHaveProperty("actions.0.machine");
    }),
  ));

test("a Project created with no Machine named goes to this computer's Machine, and with none here changes nothing", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const creating = (machines: ReadonlyArray<ChatMachine>) =>
        callFlockTool({ ...flockOf(asked), machines: () => machines }, "collie_do", {
          actions: [{ kind: "project_create", name: "Reviews" }],
        }).pipe(Effect.provide(platformLayer));
      const pc = machine("mk-pc", [], asked);
      const vm = machine("vm-mk", [], asked);
      expect(yield* creating([vm, { ...pc, local: true }])).toBe("project_create: applied");
      expect(Arr.map(asked, ({ machine, op }) => `${machine} ${op}`)).toEqual([
        "mk-pc declare",
        "mk-pc act",
      ]);
      expect(asked.at(-1)?.payload).toMatchObject({
        actions: [{ kind: "project_create", name: "Reviews" }],
      });
      asked.length = 0;
      expect(yield* creating([vm, pc])).toBe(
        'project_create: failed — Name the Machine this is for in its "machine" field. Nothing was done.',
      );
      expect(asked).toEqual([]);
    }),
  ));

test("the Project footer's actions reach its Machine without rewriting the description or sources", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const text = 'Refunds go to {"project": "payments"}.';
      const about: ProjectAbout = {
        project: "payments",
        name: "Payments",
        archived: false,
        description: { text, revision: 2, at: "2026-12-01", by: "human:r-0" },
        proposals: [],
      };
      const vm = machine("vm-mk", [], asked);
      const keeper = {
        ...vm,
        door: { ...vm.door, projectAbout: () => Effect.succeed(about) },
      };
      const flock = { ...flockOf(asked), machines: () => [machine("mk-pc", [], asked), keeper] };
      const read = yield* callFlockTool(flock, "collie_project", {
        project: "vm-mk:payments",
        sources: true,
      });
      expect(read).toContain(text);
      expect(read).toContain('Example "project": "payments"');
      expect(asked).toEqual([
        { machine: "vm-mk", op: "projectDescriptionSources", payload: { project: "payments" } },
      ]);
      const example = (kind: string) =>
        parseJson(
          Schema.Record(Schema.String, Schema.Json),
          Option.getOrThrow(pipe_(read, Str.match(new RegExp(`\\{"kind": "${kind}"[^}]*\\}`))))[0],
        );
      yield* callFlockTool(flock, "collie_do", { actions: [example("project_describe")] });
      yield* callFlockTool(flock, "collie_propose", {
        interpretation: "the human settled the refund window",
        actions: [example("project_description")],
      });
      expect(Arr.filter(asked, ({ op }) => op === "act" || op === "propose")).toMatchObject([
        {
          machine: "vm-mk",
          op: "act",
          payload: { actions: [{ kind: "project_describe", project: "payments", base: 2 }] },
        },
        {
          machine: "vm-mk",
          op: "propose",
          payload: { actions: [{ kind: "project_description", project: "payments", base: 2 }] },
        },
      ]);
    }).pipe(Effect.provide(platformLayer)),
  ));

const projectFlock = (asked: Array<Asked>) => ({
  ...flockOf(asked),
  scope: PAYMENTS,
  projectName: () => "Payments",
  machines: () => [
    machine("mk-pc", [task({ id: "t-a", run: "r-1", runs: ["r-1"] })], asked),
    {
      ...machine(
        "vm-mk",
        [
          task({
            id: "t-b",
            run: "r-2",
            runs: ["r-2"],
            name: "Fix refunds",
            projectId: PAYMENTS,
          }),
          task({ id: "t-c", run: "r-3", runs: ["r-3"], name: "Tune CI" }),
        ],
        asked,
      ),
      installation: "i-vm-mk",
    },
  ],
});

test("a Project's chat lists its Project's Tasks first and the rest of the Flock after, and acts anywhere", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = projectFlock(asked);
      const herd = yield* callFlockTool(flock, "collie_herd", {}).pipe(
        Effect.provide(platformLayer),
      );
      const [here, elsewhere] = Str.split(herd, "# Elsewhere in the Flock");
      expect(here).toContain("# This Project's Tasks");
      expect(here).toContain("run vm-mk:r-2: Fix refunds");
      expect(here).not.toContain("r-3");
      expect(elsewhere).toContain("run vm-mk:r-3: Tune CI");
      expect(elsewhere).toContain("run mk-pc:r-1");

      expect(
        yield* callFlockTool(flock, "collie_do", {
          actions: [{ kind: "stop", run: "r-3" }],
        }).pipe(Effect.provide(platformLayer)),
      ).toBe("stop: applied");

      const focus = (yield* projectFocus(flock)) ?? "";
      expect(focus).toContain('Project "Payments" (id payments, kept on vm-mk)');
      expect(focus).toContain("Open new work for this Project with one start without task");
      expect(focus).toContain("vm-mk:r-2");
      expect(focus).not.toContain("r-3");
      expect(yield* projectFocus(flockOf([]))).toBe("The human is outside any Project.");
    }),
  ));

test("a Project's chat declares its Project as the Manager's with each request; a Task's chat and the Flock's declare none", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const doing = (flock: FlockChat) =>
        callFlockTool(flock, "collie_do", {
          actions: [{ kind: "stop", run: "vm-mk:r-2" }],
        });
      yield* doing(projectFlock(asked));
      yield* doing({
        ...projectFlock(asked),
        scope: { installation: "i-vm-mk", id: "t-b", kind: "task" as const },
      });
      yield* doing(flockOf(asked));
      const declared = Arr.map(
        Arr.filter(asked, ({ op }) => op === "declare"),
        ({ payload }) => payload,
      );
      expect(declared).toHaveLength(3);
      expect(declared[0]).toMatchObject({ project: PAYMENTS });
      expect(declared[1]).not.toHaveProperty("project");
      expect(declared[2]).not.toHaveProperty("project");
    }).pipe(Effect.provide(platformLayer)),
  ));

test("each request a chat sends a Machine names the conversation it came from, so two chats sharing the channel stay apart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const heard: Array<string> = [];
      const hearing = <F extends ReturnType<typeof flockOf>>(flock: F) => ({
        ...flock,
        machines: () =>
          Arr.map(flock.machines(), (one) => ({
            ...one,
            door: {
              ...one.door,
              control: (payload: Parameters<ChatDoor["control"]>[0]) =>
                Effect.gen(function* () {
                  heard.push((yield* RpcClient.CurrentHeaders)[VOICE_HEADER] ?? "none");
                  return yield* one.door.control(payload);
                }),
              writeFile: (payload: Parameters<ChatDoor["writeFile"]>[0]) =>
                Effect.gen(function* () {
                  heard.push((yield* RpcClient.CurrentHeaders)[VOICE_HEADER] ?? "none");
                  return yield* one.door.writeFile(payload);
                }),
            },
          })),
      });
      const asked: Array<Asked> = [];
      const payments = hearing({
        ...projectFlock(asked),
        conversation: "flock@mk-pc/i-vm-mk:betalinger-æøå",
        said: () => `hold the refunds, æøå 🐑 ${Str.repeat(20_000)("x")}`,
      });
      const flock = hearing(flockOf(asked));
      yield* callFlockTool(payments, "collie_hold", { run: "vm-mk:r-2" });
      yield* callFlockTool(flock, "collie_hold", { run: "vm-mk:r-2" });
      yield* callFileTool(payments, "collie_write", {
        file_path: "vm-mk:/tmp/a",
        content: "a",
      });

      expect(Arr.every(heard, (header) => /^[\w-]{1,1024}$/.test(header))).toBe(true);
      expect(Arr.map(heard, (header) => Option.getOrUndefined(conversationIn(header)))).toEqual([
        "flock@mk-pc/i-vm-mk:betalinger-æøå",
        "flock@mk-pc",
        "flock@mk-pc/i-vm-mk:betalinger-æøå",
      ]);
    }).pipe(Effect.provide(platformLayer), Effect.orDie),
  ));

test("a Project chat reads its Linear backlog on the Machine that keeps the Project and its key", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* callFlockTool(projectFlock(asked), "collie_linear", {
        after: "c-50",
      });
      expect(said).toContain("collie_linear answered by vm-mk");
      expect(Arr.filter(asked, (one) => one.op === "read")).toEqual([
        {
          machine: "vm-mk",
          op: "read",
          payload: {
            tool: "collie_linear",
            input: { after: "c-50", project: "payments" },
          },
        },
      ]);

      asked.length = 0;
      expect(yield* callFlockTool(flockOf(asked), "collie_linear", {})).toContain(
        "<machine>:<project>",
      );
      expect(asked).toEqual([]);
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a Project chat reads its backlog on the Machine that keeps the Project", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* callFlockTool(projectFlock(asked), "collie_backlog", {
        after: "c-50",
      });
      expect(said).toContain("collie_backlog answered by vm-mk");
      expect(Arr.filter(asked, (one) => one.op === "read")).toEqual([
        {
          machine: "vm-mk",
          op: "read",
          payload: {
            tool: "collie_backlog",
            input: { after: "c-50", project: "payments" },
          },
        },
      ]);
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a Project chat's turn carries the handover its own Machine keeps, and the Manager's commitments are kept there", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = {
        ...projectFlock(asked),
        said: () => "where are the refunds?",
      };
      const focus = (yield* projectFocus(flock)) ?? "";
      expect(focus).toContain("collie_handover answered by vm-mk");
      expect(focus).toContain("commitment_close");
      expect(Arr.filter(asked, (one) => one.op === "read" || one.op === "projectAbout")).toEqual([
        {
          machine: "vm-mk",
          op: "read",
          payload: {
            tool: "collie_handover",
            input: {
              project: "payments",
              about: "where are the refunds?",
              limit: 8,
            },
          },
        },
        {
          machine: "vm-mk",
          op: "projectAbout",
          payload: { project: "payments" },
        },
      ]);

      asked.length = 0;
      yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "commitment_open",
            project: "payments",
            text: "Report the refund fix",
          },
        ],
      });
      yield* callFlockTool(flock, "collie_handover", {});
      const done = Arr.filter(asked, (one) => one.op !== "declare");
      expect(Arr.map(done, (one) => [one.machine, one.op])).toEqual([
        ["vm-mk", "act"],
        ["vm-mk", "read"],
      ]);
      expect(done[1]?.payload).toEqual({
        tool: "collie_handover",
        input: { project: "payments" },
      });

      asked.length = 0;
      const other = yield* callFlockTool(flockOf(asked), "collie_do", {
        actions: [
          {
            kind: "commitment_open",
            project: "payments",
            text: "Report the refund fix",
          },
        ],
      });
      expect(other).toContain("<machine>:<project>");
      expect(asked).toEqual([]);
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a Manager's grants set from the Flock's chat reach the Machine that keeps its Project", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      yield* callFlockTool(flockOf(asked), "collie_do", {
        actions: [
          {
            kind: "manager_set",
            project: "vm-mk:payments",
            grants: { heal: "own" },
          },
        ],
      });
      const acted = Arr.filter(asked, (one) => one.op === "act");
      expect(Arr.map(acted, (one) => one.machine)).toEqual(["vm-mk"]);
      expect(acted[0]?.payload).toMatchObject({
        actions: [{ kind: "manager_set", project: "payments", grants: { heal: "own" } }],
      });
    }).pipe(Effect.provide(platformLayer)),
  ));

test("guidance is proposed to and read from the Machine that keeps its Project, and the operator's wording reaches it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = projectFlock(asked);
      yield* callFlockTool(flock, "collie_propose", {
        interpretation: "refunds went out twice last week",
        actions: [
          {
            kind: "guidance",
            project: "payments",
            text: "Two approvers for refunds",
          },
        ],
        request_id: "g-1",
      });
      expect(asked.at(-1)).toMatchObject({
        machine: "vm-mk",
        op: "propose",
        payload: {
          actions: [
            {
              kind: "guidance",
              project: "payments",
              text: "Two approvers for refunds",
            },
          ],
        },
      });

      const reads = () => Arr.filter(asked, ({ op }) => op === "read");
      asked.length = 0;
      const everywhere = yield* callFlockTool(flock, "collie_guidance", {});
      expect(everywhere).toContain("<machine>:<proposal id>");
      expect(Arr.map(reads(), ({ machine, payload }) => [machine, payload])).toEqual([
        ["mk-pc", { tool: "collie_guidance", input: {} }],
        ["vm-mk", { tool: "collie_guidance", input: {} }],
      ]);
      asked.length = 0;
      yield* callFlockTool(flock, "collie_guidance", { project: "payments" });
      expect(Arr.map(reads(), ({ machine, payload }) => [machine, payload])).toEqual([
        ["vm-mk", { tool: "collie_guidance", input: { project: "payments" } }],
      ]);

      asked.length = 0;
      yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "confirm",
            proposal: "vm-mk:p-1",
            hash: "h",
            text: "Two approvers, one from Finance",
          },
        ],
        request_id: "yes-1",
      });
      expect(Arr.filter(asked, ({ op }) => op === "confirm")).toEqual([
        {
          machine: "vm-mk",
          op: "confirm",
          payload: {
            proposal: "p-1",
            hash: "h",
            request: "yes-1-0",
            text: "Two approvers, one from Finance",
          },
        },
      ]);
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a Project's description is written and proposed on the Machine that keeps it, and an empty wording reaches it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = projectFlock(asked);
      yield* callFlockTool(flock, "collie_propose", {
        interpretation: "the human settled the refund window",
        actions: [
          {
            kind: "project_description",
            project: "payments",
            text: "Refunds in 14 days",
            base: 1,
          },
        ],
        request_id: "d-1",
      });
      expect(asked.at(-1)).toMatchObject({
        machine: "vm-mk",
        op: "propose",
        payload: {
          actions: [
            {
              kind: "project_description",
              project: "payments",
              text: "Refunds in 14 days",
              base: 1,
            },
          ],
        },
      });

      asked.length = 0;
      yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "project_describe",
            project: "vm-mk:payments",
            text: "Refunds in 14 days",
            base: 1,
          },
        ],
        request_id: "d-2",
      });
      expect(Arr.filter(asked, ({ op }) => op === "act")).toMatchObject([
        {
          machine: "vm-mk",
          payload: {
            actions: [
              {
                kind: "project_describe",
                project: "payments",
                text: "Refunds in 14 days",
                base: 1,
              },
            ],
          },
        },
      ]);

      asked.length = 0;
      yield* callFlockTool(flock, "collie_do", {
        actions: [{ kind: "confirm", proposal: "vm-mk:p-1", hash: "h", text: "" }],
        request_id: "yes-1",
      });
      expect(Arr.filter(asked, ({ op }) => op === "confirm")).toEqual([
        {
          machine: "vm-mk",
          op: "confirm",
          payload: { proposal: "p-1", hash: "h", request: "yes-1-0", text: "" },
        },
      ]);
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a closed commitment's outcome is posted to its Task on the Machine that keeps it, once", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const outcome = "Commitment fulfilled: Report the refund fix — Merged.";
      const keeper = machine(
        "vm-mk",
        [
          task({
            id: "t-b",
            run: "r-2",
            runs: ["r-2"],
            name: "Fix refunds",
            projectId: PAYMENTS,
          }),
        ],
        asked,
      );
      const flock = {
        ...projectFlock(asked),
        machines: () => [
          machine("mk-pc", [task({ id: "t-a", run: "r-1", runs: ["r-1"] })], asked),
          {
            ...keeper,
            installation: "i-vm-mk",
            door: {
              ...keeper.door,
              act: (payload: { readonly actions: ReadonlyArray<unknown> }) =>
                Effect.sync(() => {
                  asked.push({ machine: "vm-mk", op: "act", payload });
                  return [
                    {
                      kind: "commitment_close",
                      state: "applied",
                      note: "c-1 fulfilled; its Task t-a is not on this Machine",
                      project: "payments",
                      task: "t-a",
                      outcome,
                    },
                  ];
                }),
            },
          },
        ],
      };
      const said = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "commitment_close",
            project: "payments",
            commitment: "c-1",
            outcome: "fulfilled",
            text: "Merged.",
          },
        ],
        request_id: "close-1",
      });
      expect(said).toContain("task_post: applied");
      const acts = Arr.filter(asked, (one) => one.op === "act");
      expect(Arr.map(acts, (one) => one.machine)).toEqual(["vm-mk", "mk-pc"]);
      expect(acts[1]?.payload).toEqual({
        actions: [
          {
            kind: "task_post",
            task: "t-a",
            text: outcome,
            commitment: "payments:c-1",
          },
        ],
        request: "close-1-0-outcome",
      });
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a Task's action goes to the Machine whose board has the Task, among several", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* callFlockTool(flockOf(asked), "collie_do", {
        actions: [{ kind: "task_post", task: "t-b", text: "keep the ledger row" }],
      }).pipe(Effect.provide(platformLayer));
      expect(said).not.toContain("failed");
      const acts = Arr.filter(asked, ({ op }) => op === "act");
      expect(Arr.map(acts, ({ machine }) => machine)).toEqual(["vm-mk"]);
      expect(acts[0]?.payload).toMatchObject({
        actions: [{ kind: "task_post", task: "t-b", text: "keep the ledger row" }],
      });
    }),
  ));

test("a Task's chat never reads its Task id as a Project's handover", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = {
        ...projectFlock(asked),
        scope: { installation: "i-vm-mk", id: "t-b", kind: "task" as const },
      };
      const said = yield* callFlockTool(flock, "collie_handover", {});
      expect(said).toContain("<machine>:<project>");
      expect(Arr.filter(asked, ({ op }) => op === "read")).toEqual([]);
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a Project chat's turn names the Project's artefacts when they are new to the conversation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const attached = (id: string, title: string, kind: string) =>
        ({
          id,
          owner: "payments",
          kind,
          role: "input",
          title,
          ref: `registered:/${id}`,
          source: `/${id}`,
          mediaType: "text/markdown",
          size: 1,
          revision: 1,
          digest: "",
          registeredAt: "2026-12-01T09:00:00.000Z",
          observedAt: "2026-12-01T09:00:00.000Z",
          detectedAt: "2026-12-01T09:00:00.000Z",
          seen: null,
          sourceAvailability: "available",
          retainedAvailability: "none",
          reason: null,
        }) satisfies Artefact;
      let about: ProjectAbout = {
        project: "payments",
        name: "Payments",
        archived: false,
        proposals: [],
        artefacts: [attached("a-1", "The design", "link")],
      };
      const base = projectFlock(asked);
      const flock = {
        ...base,
        machines: () =>
          Arr.map(base.machines(), (one) =>
            one.name !== "vm-mk" || one.door === undefined
              ? one
              : {
                  ...one,
                  door: {
                    ...one.door,
                    projectAbout: () => Effect.succeed(about),
                  },
                },
          ),
      };
      const told = { last: undefined };
      const first = (yield* projectFocus(flock, told)) ?? "";
      expect(first).toContain('"The design" (link');

      const second = (yield* projectFocus(flock, told)) ?? "";
      expect(second).not.toContain("The design");

      about = {
        ...about,
        artefacts: [...(about.artefacts ?? []), attached("a-2", "brief.md", "file")],
      };
      const third = (yield* projectFocus(flock, told)) ?? "";
      expect(third).toContain('"brief.md" (file');
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a Task's changes are read on the Machine whose board holds the Task", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const said = yield* callFlockTool(flockOf(asked), "collie_task_changes", {
        task: "t-b",
      });
      expect(said).toContain("collie_task_changes answered by vm-mk");
      expect(Arr.filter(asked, (one) => one.op === "read")).toEqual([
        {
          machine: "vm-mk",
          op: "read",
          payload: { tool: "collie_task_changes", input: { task: "t-b" } },
        },
      ]);
      asked.length = 0;
      const missing = yield* callFlockTool(flockOf(asked), "collie_task_changes", { task: "t-z" });
      expect(missing).toContain('No Task "t-z" on any Machine');
      expect(Arr.filter(asked, (one) => one.op === "read")).toEqual([]);
    }).pipe(Effect.provide(platformLayer)),
  ));

test("a Project chat's turn carries the description whole when it is new to the conversation, and its revision otherwise", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const once = {
        text: "Refunds settle once.",
        revision: 1,
        at: "2026-12-01T09:00:00.000Z",
        by: "human",
      };
      let about: ProjectAbout = {
        project: "payments",
        name: "Payments\nIt handles refunds",
        archived: false,
        description: once,
        proposals: [],
      };
      const base = projectFlock(asked);
      const flock = {
        ...base,
        machines: () =>
          Arr.map(base.machines(), (one) =>
            one.name !== "vm-mk" || one.door === undefined
              ? one
              : {
                  ...one,
                  door: {
                    ...one.door,
                    projectAbout: () => Effect.succeed(about),
                  },
                },
          ),
      };
      const told = { last: undefined };
      const first = (yield* projectFocus(flock, told)) ?? "";
      expect(first).toContain("Refunds settle once.");
      expect(first).toContain("project_description");

      const second = (yield* projectFocus(flock, told)) ?? "";
      expect(second).not.toContain("Refunds settle once.");
      expect(second).toContain("revision 1, written by human on 2026-12-01");

      about = {
        ...about,
        proposals: [
          {
            id: "p-1",
            hash: "h-1",
            text: "Refunds settle twice.",
            base: 1,
            rationale: "the bank says so",
            proposed_by: "chat",
            proposed_at: "2026-12-01T10:00:00.000Z",
          },
        ],
      };
      const proposed = (yield* projectFocus(flock, told)) ?? "";
      expect(proposed).not.toContain("Refunds settle once.");
      expect(proposed).toContain("revision 1, written by human on 2026-12-01");

      about = {
        ...about,
        description: {
          ...once,
          text: "Refunds settle by bank transfer.",
          revision: 2,
        },
      };
      const third = (yield* projectFocus(flock, told)) ?? "";
      expect(third).toContain("Refunds settle by bank transfer.");
    }).pipe(Effect.provide(platformLayer)),
  ));

test("collie_ask_managers tells a Project's host Manager the question with manager_tell, and consults in Desktop for a Project whose host serves none", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const vm = machine("vm-mk", [], asked);
      const project = (id: string, name: string) => ({
        installation: "i-vm-mk",
        id,
        name,
        archived: false,
        starred: false,
        tasks: 0,
        needs: 0,
      });
      const payments = {
        ...project("payments", "Payments"),
        manager: {
          terminal: "collie-manager-payments",
          harness: "claude",
          model: "opus",
          effort: "high",
          state: "asleep" as const,
          overridden: false,
          held: 0,
          paused: false,
        },
      };
      const consulted: Array<string> = [];
      const flock: FlockChat = {
        ...flockOf(asked),
        machines: () => [
          {
            ...vm,
            installation: "i-vm-mk",
            board: { ...vm.board, projects: [payments, project("ledger", "Ledger")] },
          },
        ],
        consult: (scope) =>
          Effect.sync(() => {
            consulted.push(scope.id);
            return { session: "s-1", answer: "The books close Friday." };
          }),
      };
      const said = yield* callFlockTool(flock, "collie_ask_managers", {
        projects: ["vm-mk:payments", "vm-mk:ledger"],
        question: "Where do refunds stand?",
      }).pipe(Effect.provide(platformLayer));
      const told = Arr.filter(asked, ({ op }) => op === "act");
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({
        machine: "vm-mk",
        payload: {
          actions: [
            {
              kind: "manager_tell",
              project: "payments",
              words: expect.stringMatching(/Where do refunds stand\?[\s\S]*manager_reply/),
            },
          ],
        },
      });
      expect(consulted).toEqual(["ledger"]);
      expect(said).toContain("## vm-mk:payments\nasked; its answer will arrive here as News");
      expect(said).toContain("The books close Friday.");
    }),
  ));

test("collie_ask_managers says a manager_tell whose reply was lost is not confirmed, and one the host answered nothing to was not asked", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const vm = machine("vm-mk", [], asked);
      const served = (id: string, name: string) => ({
        installation: "i-vm-mk",
        id,
        name,
        archived: false,
        starred: false,
        tasks: 0,
        needs: 0,
        manager: {
          terminal: `collie-manager-${id}`,
          harness: "claude",
          model: "opus",
          effort: "high",
          state: "asleep" as const,
          overridden: false,
          held: 0,
          paused: false,
        },
      });
      const { lines, log } = keeping();
      const flock: FlockChat = {
        ...flockOf(asked),
        actionsLog: log,
        machines: () => [
          {
            ...vm,
            installation: "i-vm-mk",
            board: {
              ...vm.board,
              projects: [served("payments", "Payments"), served("ledger", "Ledger")],
            },
            door: {
              ...vm.door,
              act: ({ actions }) =>
                Effect.suspend(() => {
                  const [first] = actions;
                  const payments =
                    Predicate.hasProperty(first, "project") && first.project === "payments";
                  return payments
                    ? Effect.fail(
                        new RpcClientError({
                          reason: new RpcClientDefect({ message: "reply lost", cause: null }),
                        }),
                      )
                    : Effect.succeed([]);
                }),
            },
          },
        ],
      };
      const said = yield* callFlockTool(flock, "collie_ask_managers", {
        projects: ["vm-mk:payments", "vm-mk:ledger"],
        question: "Where do refunds stand?",
      }).pipe(Effect.provide(platformLayer));
      expect(said).toMatch(/## vm-mk:payments\nnot confirmed — .*Request: \S+/);
      expect(said).not.toContain("## vm-mk:payments\nIts Manager was not asked");
      expect(said).toContain("## vm-mk:ledger\nIts Manager was not asked: the host said nothing");
      expect(lines).toContainEqual(
        expect.objectContaining({ door: "chat", kind: "manager_tell", about: "payments" }),
      );
    }),
  ));

test("guided choices and the human's pick travel to the Machine with its local ids", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const hold = { kind: "hold", run: "vm-mk:r-2" };
      const choice = {
        id: "hold",
        title: "Hold",
        detail: "Pause work.",
        recommended: true,
        actions: [hold],
      };
      const wait = { id: "wait", title: "Wait", detail: "Let it finish." };
      yield* call(asked, "collie_propose", {
        interpretation: "Hold the Run?",
        actions: [],
        escalate: { task: "vm-mk:t-b", question: "Hold?", options: [choice, wait] },
      });
      expect(asked.at(-1)).toMatchObject({
        machine: "vm-mk",
        op: "propose",
        payload: {
          escalate: {
            task: "t-b",
            options: [{ actions: [{ kind: "hold", run: "r-2" }] }, wait],
          },
        },
      });
      yield* call(asked, "collie_do", {
        actions: [
          {
            kind: "confirm",
            proposal: "vm-mk:p-1",
            hash: "h",
            option: "hold",
            words: "Until Friday",
          },
        ],
      });
      expect(asked.at(-1)).toMatchObject({
        machine: "vm-mk",
        op: "confirm",
        payload: { proposal: "p-1", hash: "h", option: "hold", words: "Until Friday" },
      });
    }),
  ));

test("collie_projects lists unarchived Projects across Machines with excerpts, Suggested Projects with counts, and unreadable Machines", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const pc = machine("mk-pc", [], asked);
      const vm = machine("vm-mk", [], asked);
      const flock: FlockChat = {
        ...flockOf(asked),
        machines: () => [
          {
            ...pc,
            installation: "inst-mk-pc",
            board: {
              ...pc.board,
              projects: [
                {
                  installation: "inst-mk-pc",
                  id: "p-pay",
                  name: "Payments",
                  starred: false,
                  archived: false,
                  tasks: 3,
                  needs: 0,
                  repository: "gitlab.example/team/payments",
                  linear: {
                    name: "Payments Q4",
                    url: "https://linear.app/cego/project/payments",
                  },
                },
                {
                  installation: "inst-mk-pc",
                  id: "p-old",
                  name: "Legacy",
                  starred: false,
                  archived: true,
                  tasks: 1,
                  needs: 0,
                },
              ],
              suggestions: [
                {
                  key: "repo:gitlab.example/team/billing",
                  name: "Billing",
                  repository: "gitlab.example/team/billing",
                  tasks: ["t-1", "t-2"],
                },
              ],
            },
            door: {
              ...pc.door,
              projectAbout: ({ project }) =>
                Effect.succeed({
                  project,
                  name: "Payments",
                  archived: false,
                  description: {
                    text: "Handles card billing and refunds.",
                    revision: 1,
                    at: "2026-12-01T00:00:00Z",
                    by: "mk",
                  },
                  proposals: [],
                }),
            },
          },
          {
            ...vm,
            installation: "inst-vm-mk",
            board: {
              ...vm.board,
              projects: [
                {
                  installation: "inst-vm-mk",
                  id: "p-api",
                  name: "Core API",
                  starred: false,
                  archived: false,
                  tasks: 1,
                  needs: 0,
                  repository: "gitlab.example/team/api",
                },
              ],
            },
            door: {
              ...vm.door,
              projectAbout: ({ project }) =>
                Effect.succeed({
                  project,
                  name: "Core API",
                  archived: false,
                  description: {
                    text: "Public HTTP endpoints.",
                    revision: 1,
                    at: "2026-12-01T00:00:00Z",
                    by: "mk",
                  },
                  proposals: [],
                }),
            },
          },
          unread("away", {
            _tag: "Lost",
            state: "unreachable",
            reason: "asleep",
          }),
        ],
      };
      const said = yield* callFlockTool(flock, "collie_projects", {}).pipe(
        Effect.provide(platformLayer),
      );
      expect(said).toContain("mk-pc:p-pay");
      expect(said).toContain("Payments");
      expect(said).toContain("gitlab.example/team/payments");
      expect(said).toContain("Payments Q4");
      expect(said).toContain("https://linear.app/cego/project/payments");
      expect(said).toContain("3 Tasks");
      expect(said).toContain("Handles card billing and refunds.");
      expect(said).toContain("vm-mk:p-api");
      expect(said).toContain("Core API");
      expect(said).toContain("gitlab.example/team/api");
      expect(said).toContain("1 Task");
      expect(said).toContain("Public HTTP endpoints.");
      expect(said).not.toContain("p-old");
      expect(said).not.toContain("Legacy");
      expect(said).toContain("repo:gitlab.example/team/billing");
      expect(said).toContain("Billing");
      expect(said).toContain("2 Tasks");
      expect(said).toContain("away");
      expect(said).toContain("asleep");
    }),
  ));

const ActPayload = Schema.Struct({
  actions: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
});
const decodeActPayload = Schema.decodeUnknownEffect(ActPayload);

const twoMachinesWithProjects = (asked: Array<Asked>) => {
  const pc = machine("mk-pc", [], asked);
  const vm = machine("vm-mk", [], asked);
  return {
    ...flockOf(asked),
    machines: () => [
      {
        ...pc,
        installation: "inst-mk-pc",
        board: {
          ...pc.board,
          projects: [
            {
              installation: "inst-mk-pc",
              id: "p-pay",
              name: "Payments",
              starred: false,
              archived: false,
              tasks: 2,
              needs: 0,
            },
            {
              installation: "inst-mk-pc",
              id: "shared",
              name: "Shared PC",
              starred: false,
              archived: false,
              tasks: 1,
              needs: 0,
            },
            {
              installation: "inst-mk-pc",
              id: "p-old",
              name: "Legacy",
              starred: false,
              archived: true,
              tasks: 0,
              needs: 0,
            },
          ],
        },
      },
      {
        ...vm,
        installation: "inst-vm-mk",
        board: {
          ...vm.board,
          projects: [
            {
              installation: "inst-vm-mk",
              id: "shared",
              name: "Shared VM",
              starred: false,
              archived: false,
              tasks: 1,
              needs: 0,
            },
          ],
        },
      },
    ],
  } satisfies FlockChat;
};

test("start on Machine B with project A:<id> reaches B's door with A's ProjectRef", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = twoMachinesWithProjects(asked);
      const said = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "plan",
            workspace: "vm-mk:/src/app",
            inputs: {},
            project: "mk-pc:p-pay",
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(said).toBe("start: applied");
      expect(Arr.filter(asked, ({ op }) => op === "act")).toMatchObject([
        {
          machine: "vm-mk",
          op: "act",
          payload: {
            actions: [
              {
                kind: "start",
                workflow: "plan",
                workspace: "/src/app",
                inputs: {},
                project: { installation: "inst-mk-pc", id: "p-pay" },
              },
            ],
          },
        },
      ]);
    }),
  ));

test("a bare project id resolves uniquely, refuses ambiguous matches naming both Machines, and refuses unknown or archived Projects", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = twoMachinesWithProjects(asked);
      const unique = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "plan",
            workspace: "vm-mk:/src/app",
            inputs: {},
            project: "p-pay",
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(unique).toBe("start: applied");
      expect(Arr.filter(asked, ({ op }) => op === "act")).toMatchObject([
        {
          machine: "vm-mk",
          op: "act",
          payload: {
            actions: [
              {
                kind: "start",
                project: { installation: "inst-mk-pc", id: "p-pay" },
              },
            ],
          },
        },
      ]);

      asked.length = 0;
      const ambiguous = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "plan",
            workspace: "vm-mk:/src/app",
            inputs: {},
            project: "shared",
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(ambiguous).toContain("start: failed");
      expect(ambiguous).toContain("mk-pc:shared");
      expect(ambiguous).toContain("vm-mk:shared");
      expect(asked).toEqual([]);

      const unknown = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "plan",
            workspace: "vm-mk:/src/app",
            inputs: {},
            project: "no-such-project",
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(unknown).toContain("start: failed");
      expect(unknown).toContain("no-such-project");
      expect(asked).toEqual([]);

      const archived = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "plan",
            workspace: "vm-mk:/src/app",
            inputs: {},
            project: "mk-pc:p-old",
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(archived).toContain("start: failed");
      expect(archived).toContain("archived");
      expect(asked).toEqual([]);
    }),
  ));

test('project: "none" is stripped before reaching the door', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = twoMachinesWithProjects(asked);
      const said = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "plan",
            workspace: "vm-mk:/src/app",
            inputs: {},
            project: "none",
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(said).toBe("start: applied");
      const [acted] = Arr.filter(asked, ({ op }) => op === "act");
      const sent = (yield* decodeActPayload(acted!.payload)).actions[0]!;
      expect(sent).not.toHaveProperty("project");
    }),
  ));

test("create_task with project A:<id> and workspace B:<w> reaches B's door with A's ProjectRef and the workspace", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = twoMachinesWithProjects(asked);
      const said = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "create_task",
            instruction: "Fix retry backoff",
            workspace: "vm-mk:/src/app",
            project: "mk-pc:p-pay",
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(said).toBe("create_task: applied");
      expect(Arr.filter(asked, ({ op }) => op === "act")).toMatchObject([
        {
          machine: "vm-mk",
          op: "act",
          payload: {
            actions: [
              {
                kind: "create_task",
                instruction: "Fix retry backoff",
                workspace: "/src/app",
                project: { installation: "inst-mk-pc", id: "p-pay" },
              },
            ],
          },
        },
      ]);
    }),
  ));

test("create_task routes by machine, refuses neither workspace nor machine when two are reachable, and uses the only reachable Machine when one is", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = twoMachinesWithProjects(asked);
      const byMachine = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "create_task",
            instruction: "Audit billing webhooks",
            machine: "vm-mk",
            project: "mk-pc:p-pay",
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(byMachine).toBe("create_task: applied");
      expect(Arr.filter(asked, ({ op }) => op === "act")).toMatchObject([
        {
          machine: "vm-mk",
          op: "act",
          payload: {
            actions: [
              {
                kind: "create_task",
                instruction: "Audit billing webhooks",
                project: { installation: "inst-mk-pc", id: "p-pay" },
              },
            ],
          },
        },
      ]);
      const sentByMachine = (yield* decodeActPayload(
        Arr.filter(asked, ({ op }) => op === "act")[0]!.payload,
      )).actions[0]!;
      expect(sentByMachine).not.toHaveProperty("machine");

      asked.length = 0;
      const refused = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "create_task",
            instruction: "Unclear target",
            project: "mk-pc:p-pay",
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(refused).toContain("create_task: failed");
      expect(refused).toContain("mk-pc");
      expect(refused).toContain("vm-mk");
      expect(asked).toEqual([]);

      const vm = machine("vm-mk", [], asked);
      const oneReachable: FlockChat = {
        ...flockOf(asked),
        machines: () => [
          unread("mk-pc", { _tag: "Lost", state: "unreachable", reason: "asleep" }),
          { ...vm, installation: "inst-vm-mk" },
        ],
      };
      const solo = yield* callFlockTool(oneReachable, "collie_do", {
        actions: [
          {
            kind: "create_task",
            instruction: "Only one reachable",
            project: "none",
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(solo).toBe("create_task: applied");
      expect(Arr.filter(asked, ({ op }) => op === "act")).toMatchObject([
        {
          machine: "vm-mk",
          op: "act",
          payload: {
            actions: [
              {
                kind: "create_task",
                instruction: "Only one reachable",
              },
            ],
          },
        },
      ]);
      const sentSolo = (yield* decodeActPayload(
        Arr.filter(asked, ({ op }) => op === "act")[0]!.payload,
      )).actions[0]!;
      expect(sentSolo).not.toHaveProperty("project");
    }),
  ));

const guardrailFlock = (
  asked: Array<Asked>,
  opts: {
    readonly open?: { readonly installation: string; readonly id: string };
    readonly scope?: FlockChat["scope"];
    readonly vmAct?: ChatDoor["act"];
  } = {},
) => {
  const pc = machine("mk-pc", [], asked);
  const vm = machine(
    "vm-mk",
    [task({ id: "t-existing", run: "r-existing", runs: ["r-existing"] })],
    asked,
  );
  return {
    ...flockOf(asked),
    ...(opts.scope !== undefined && { scope: opts.scope }),
    ...(opts.open !== undefined && { openProject: () => opts.open }),
    machines: () => [
      {
        ...pc,
        installation: "inst-mk-pc",
        board: {
          ...pc.board,
          projects: [
            {
              installation: "inst-mk-pc",
              id: "p-pay",
              name: "Payments",
              starred: false,
              archived: false,
              tasks: 3,
              needs: 0,
              repository: "gitlab.example/team/payments",
              manager: {
                terminal: "collie-manager-p-pay",
                harness: "claude",
                model: "opus",
                effort: "high",
                state: "asleep" as const,
                overridden: false,
                held: 0,
                paused: false,
              },
            },
            {
              installation: "inst-mk-pc",
              id: "p-notes",
              name: "Notes",
              starred: false,
              archived: false,
              tasks: 1,
              needs: 0,
            },
            {
              installation: "inst-mk-pc",
              id: "p-old",
              name: "Legacy",
              starred: false,
              archived: true,
              tasks: 0,
              needs: 0,
              repository: "gitlab.example/team/legacy",
            },
          ],
          suggestions: [
            {
              key: "repo:gitlab.example/team/api",
              name: "API Cleanup",
              repository: "gitlab.example/team/api",
              tasks: ["t-1", "t-2"],
            },
            {
              key: "repo:gitlab.example/team/payments",
              name: "Billing Cleanup",
              repository: "gitlab.example/team/payments",
              tasks: ["t-3"],
            },
          ],
        },
        door: {
          ...pc.door,
          projectAbout: ({ project }) =>
            Effect.succeed({
              project,
              name: project === "p-pay" ? "Payments" : "Notes",
              archived: false,
              description: {
                text: project === "p-pay" ? "Card billing and refunds." : "Ad-hoc notes.",
                revision: 1,
                at: "2026-12-01T00:00:00Z",
                by: "mk",
              },
              proposals: [],
            }),
        },
      },
      {
        ...vm,
        installation: "inst-vm-mk",
        board: {
          ...vm.board,
          projects: [
            {
              installation: "inst-vm-mk",
              id: "p-api",
              name: "Core API",
              starred: false,
              archived: false,
              tasks: 1,
              needs: 0,
              repository: "gitlab.example/team/api",
            },
          ],
        },
        door: {
          ...vm.door,
          ...(opts.vmAct !== undefined && { act: opts.vmAct }),
          workspaceRepository: ({ workspace }: { readonly workspace: string }) =>
            Effect.succeed(
              workspace === "/src/api"
                ? "gitlab.example/team/api"
                : workspace === "/src/payments"
                  ? "gitlab.example/team/payments"
                  : null,
            ),
          projectAbout: ({ project }) =>
            Effect.succeed({
              project,
              name: "Core API",
              archived: false,
              description: {
                text: "Public HTTP endpoints.",
                revision: 1,
                at: "2026-12-01T00:00:00Z",
                by: "mk",
              },
              proposals: [],
            }),
        },
      },
    ],
  } satisfies FlockChat;
};

test("turn focus names the Open Project's name, <machine>:<id> and repository, omits repository when unset, and says outside any Project when there is none", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const withRepo =
        (yield* projectFocus(
          guardrailFlock(asked, { open: { installation: "inst-mk-pc", id: "p-pay" } }),
        )) ?? "";
      expect(withRepo).toContain("Payments");
      expect(withRepo).toContain("mk-pc:p-pay");
      expect(withRepo).toContain("gitlab.example/team/payments");

      const withoutRepo =
        (yield* projectFocus(
          guardrailFlock(asked, { open: { installation: "inst-mk-pc", id: "p-notes" } }),
        )) ?? "";
      expect(withoutRepo).toContain("Notes");
      expect(withoutRepo).toContain("mk-pc:p-notes");
      expect(withoutRepo).not.toContain("repository");

      const outside = (yield* projectFocus(guardrailFlock(asked))) ?? "";
      expect(outside).toContain("outside any Project");

      const archived =
        (yield* projectFocus(
          guardrailFlock(asked, { open: { installation: "inst-mk-pc", id: "p-old" } }),
        )) ?? "";
      expect(archived).toContain("outside any Project");
    }).pipe(Effect.provide(platformLayer)),
  ));

test("start with no project while a served Project on Machine A is open reaches Machine B's door with A's ref and fit: true, and names the Project", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = guardrailFlock(asked, {
        open: { installation: "inst-mk-pc", id: "p-pay" },
      });
      const said = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "plan",
            workspace: "vm-mk:/src/payments",
            inputs: {},
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(said).toContain("start: applied");
      expect(said).toContain("Payments");
      expect(said).toContain("mk-pc:p-pay");
      expect(Arr.filter(asked, ({ op }) => op === "act")).toMatchObject([
        {
          machine: "vm-mk",
          op: "act",
          payload: {
            actions: [
              {
                kind: "start",
                workflow: "plan",
                workspace: "/src/payments",
                inputs: {},
                project: { installation: "inst-mk-pc", id: "p-pay" },
                fit: true,
              },
            ],
          },
        },
      ]);
    }),
  ));

test("start with no project whose host refuses for a repository mismatch returns a refusal naming Open Project, target repository, matching Project, matching Suggested Project with count, and AskUserQuestion", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = guardrailFlock(asked, {
        open: { installation: "inst-mk-pc", id: "p-pay" },
        vmAct: (payload) =>
          Effect.sync(() => {
            asked.push({ machine: "vm-mk", op: "act", payload });
            return [
              {
                kind: "start",
                state: "failed",
                note: "Project Payments (p-pay) is for gitlab.example/team/payments, not gitlab.example/team/api; nothing was created",
                mismatch: {
                  target: "gitlab.example/team/api",
                  project: "gitlab.example/team/payments",
                },
              },
            ];
          }),
      });
      const said = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "plan",
            workspace: "vm-mk:/src/api",
            inputs: {},
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(said).toContain("start: failed");
      expect(said).toContain("Payments");
      expect(said).toContain("mk-pc:p-pay");
      expect(said).toContain("gitlab.example/team/api");
      expect(said).toContain("vm-mk:p-api");
      expect(said).toContain("Core API");
      expect(said).toContain("Public HTTP endpoints.");
      expect(said).toContain("API Cleanup");
      expect(said).toContain("2 Tasks");
      expect(said).toContain("AskUserQuestion");
    }),
  ));

test("create_task and start with no project and no Open Project are refused with nothing sent to any door", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = guardrailFlock(asked);
      const created = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "create_task",
            instruction: "Investigate webhook retries",
            workspace: "vm-mk:/src/api",
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(created).toContain("create_task: failed");
      expect(created).toContain("AskUserQuestion");
      expect(created).toContain("gitlab.example/team/api");
      expect(created).toContain("vm-mk:p-api");
      expect(created).toContain("API Cleanup");
      expect(created).not.toContain("mk-pc:p-pay");
      expect(created).not.toContain("mk-pc:p-notes");
      expect(created).not.toContain("Billing Cleanup");
      expect(Arr.filter(asked, ({ op }) => op === "act")).toEqual([]);

      asked.length = 0;
      const started = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "plan",
            workspace: "vm-mk:/src/api",
            inputs: {},
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(started).toContain("start: failed");
      expect(started).toContain("AskUserQuestion");
      expect(started).toContain("gitlab.example/team/api");
      expect(started).toContain("vm-mk:p-api");
      expect(started).toContain("API Cleanup");
      expect(started).not.toContain("mk-pc:p-pay");
      expect(started).not.toContain("mk-pc:p-notes");
      expect(started).not.toContain("Billing Cleanup");
      expect(Arr.filter(asked, ({ op }) => op === "act")).toEqual([]);

      asked.length = 0;
      const untargeted = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "create_task",
            instruction: "Sketch quarterly roadmap",
            machine: "vm-mk",
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(untargeted).toContain("create_task: failed");
      expect(untargeted).toContain("AskUserQuestion");
      expect(untargeted).toContain("mk-pc:p-pay");
      expect(untargeted).toContain("mk-pc:p-notes");
      expect(untargeted).toContain("vm-mk:p-api");
      expect(untargeted).toContain("API Cleanup");
      expect(untargeted).toContain("Billing Cleanup");
      expect(Arr.filter(asked, ({ op }) => op === "act")).toEqual([]);
    }),
  ));

test("a start in an Open Project that joins an existing Task does not claim to have filed it in the Open Project", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = guardrailFlock(asked, {
        open: { installation: "inst-mk-pc", id: "p-pay" },
        vmAct: (payload) =>
          Effect.sync(() => {
            asked.push({ machine: "vm-mk", op: "act", payload });
            return [
              {
                kind: "start",
                state: "applied",
                note: "started run-9",
                run: "run-9",
                joinedTask: true,
              },
            ];
          }),
      });
      const said = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "plan",
            workspace: "vm-mk:/src/payments",
            inputs: {},
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(said).toBe("start: applied — started run-9");
      expect(said).not.toContain("filed in Project");
    }),
  ));

test("an open ref naming an archived Project is treated as no Open Project", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = guardrailFlock(asked, {
        open: { installation: "inst-mk-pc", id: "p-old" },
      });
      const said = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "plan",
            workspace: "vm-mk:/src/legacy",
            inputs: {},
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(said).toContain("start: failed");
      expect(said).toContain("AskUserQuestion");
      expect(Arr.filter(asked, ({ op }) => op === "act")).toEqual([]);
    }),
  ));

test("a non-served Project chat applies its own Project as the Open Project regardless of open", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = guardrailFlock(asked, {
        scope: { installation: "inst-vm-mk", id: "p-api" },
        open: { installation: "inst-mk-pc", id: "p-pay" },
      });
      const said = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "plan",
            workspace: "vm-mk:/src/api",
            inputs: {},
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(said).toContain("start: applied");
      expect(said).toContain("Core API");
      expect(said).toContain("vm-mk:p-api");
      expect(Arr.filter(asked, ({ op }) => op === "act")).toMatchObject([
        {
          machine: "vm-mk",
          op: "act",
          payload: {
            actions: [
              {
                kind: "start",
                project: { installation: "inst-vm-mk", id: "p-api" },
                fit: true,
              },
            ],
          },
        },
      ]);
    }),
  ));

test("in a Task chat, and for a start naming task, a missing project passes through with no fit and no refusal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const taskChat = guardrailFlock(asked, {
        scope: { installation: "inst-vm-mk", id: "t-existing", kind: "task" },
      });
      const fromTaskChat = yield* callFlockTool(taskChat, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "plan",
            workspace: "vm-mk:/src/api",
            inputs: {},
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(fromTaskChat).toBe("start: applied");
      const sentFromTaskChat = (yield* decodeActPayload(
        Arr.filter(asked, ({ op }) => op === "act")[0]!.payload,
      )).actions[0]!;
      expect(sentFromTaskChat).not.toHaveProperty("project");
      expect(sentFromTaskChat).not.toHaveProperty("fit");

      asked.length = 0;
      const flock = guardrailFlock(asked);
      const intoNamedTask = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "implement",
            task: "vm-mk:t-existing",
            inputs: {},
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(intoNamedTask).toBe("start: applied");
      const sentIntoNamedTask = (yield* decodeActPayload(
        Arr.filter(asked, ({ op }) => op === "act")[0]!.payload,
      )).actions[0]!;
      expect(sentIntoNamedTask).not.toHaveProperty("project");
      expect(sentIntoNamedTask).not.toHaveProperty("fit");
    }),
  ));

test("a guardrail refusal in a multi-action collie_do leaves later actions unsent", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<Asked> = [];
      const flock = guardrailFlock(asked);
      const said = yield* callFlockTool(flock, "collie_do", {
        actions: [
          {
            kind: "start",
            workflow: "plan",
            workspace: "vm-mk:/src/api",
            inputs: {},
          },
          {
            kind: "stop",
            run: "vm-mk:r-existing",
          },
        ],
      }).pipe(Effect.provide(platformLayer));
      expect(said).toContain("start: failed");
      expect(said).not.toContain("stop:");
      expect(Arr.filter(asked, ({ op }) => op === "act")).toEqual([]);
    }),
  ));
