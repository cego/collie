import { beforeAll, describe, expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, Exit, Schema } from "effect";
import * as Rpc from "effect/rpc/Rpc";
import { ActionFailed, DesktopRpcs, FlockItem, KeptRecord } from "../desktop/src/shared/flock";
import { runEffect } from "./support/effect";
import { AguiEvent } from "../desktop/src/shared/agui";
import { FLOCK, SAID, REPORTS } from "./support/rune.fixture";
import { runDetail } from "./support/run-detail";
import { exec, toolchainEnv } from "./support/command";
import { stringifyJson } from "../src/json";

const WORKSPACE = new URL("../desktop/", import.meta.url).pathname;
const cargo = Bun.which("cargo");

const flock = DesktopRpcs.requests.get("flock")!;
const syncNow = DesktopRpcs.requests.get("syncNow")!;
const say = DesktopRpcs.requests.get("say")!;
const detail = DesktopRpcs.requests.get("runDetail")!;
type DesktopRpc = typeof flock;

// WARNING: the schemas of the RPCs the spike speaks need no services to encode or decode.
const codec = (schema: Schema.Top) => Schema.toCodecJson(schema as Schema.Codec<unknown, unknown>);
const encoder = (schema: Schema.Top) => Schema.encodeEffect(codec(schema));
const decoder = (schema: Schema.Top) => Schema.decodeUnknownEffect(codec(schema));

const Frame = Schema.Union([
  Schema.TaggedStruct("Hello", {}),
  Schema.TaggedStruct("Request", {
    id: Schema.Finite,
    tag: Schema.String,
    payload: Schema.Unknown,
    headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  }),
  Schema.TaggedStruct("Chunk", { requestId: Schema.Finite, values: Schema.Array(Schema.Unknown) }),
  Schema.TaggedStruct("Exit", { requestId: Schema.Finite, exit: Schema.Unknown }),
]);
type Frame = typeof Frame.Type;
const fromLine = Schema.decodeUnknownEffect(Schema.fromJsonString(Frame));

const PAYLOAD = { profile: "build" };
const SYNCED = { said: "Synced Build box", failed: false };
const REFUSED = new ActionFailed({ reason: "no Machine is called gone", request: "q-7" });

const frames = Effect.gen(function* () {
  const syncNowPayload = encoder(syncNow.payloadSchema);
  const flockExit = encoder(Rpc.exitSchema(flock));
  const syncNowExit = encoder(Rpc.exitSchema(syncNow));
  const sayExit = encoder(Rpc.exitSchema(say));
  const sent: ReadonlyArray<Frame> = [
    { _tag: "Hello" },
    {
      _tag: "Request",
      id: 0,
      tag: "flock",
      payload: yield* encoder(flock.payloadSchema)(undefined),
      headers: [],
    },
    {
      _tag: "Request",
      id: 1,
      tag: "syncNow",
      payload: yield* syncNowPayload(PAYLOAD),
      headers: [],
    },
    {
      _tag: "Request",
      id: 2,
      tag: "syncNow",
      payload: yield* syncNowPayload({ profile: "gone" }),
      headers: [],
    },
    {
      _tag: "Request",
      id: 3,
      tag: "say",
      payload: yield* encoder(say.payloadSchema)({
        text: "What is blocked?",
        about: { machine: "Local", task: "t2", run: "r2", name: "Fix the login redirect" },
        now: true,
        attachments: ["a1"],
      }),
      headers: [],
    },
    {
      _tag: "Chunk",
      requestId: 0,
      values: yield* Effect.forEach(FLOCK, (item) => encoder(FlockItem)(item)),
    },
    {
      _tag: "Request",
      id: 4,
      tag: "runDetail",
      payload: yield* encoder(detail.payloadSchema)({
        installation: "inst-build",
        runId: "helper-old",
      }),
      headers: [],
    },
    {
      _tag: "Chunk",
      requestId: 4,
      values: [
        yield* encoder(KeptRecord)({
          detail: runDetail({ narratives: REPORTS }),
          asOf: null,
          bytes: 4096,
        }),
      ],
    },
    { _tag: "Exit", requestId: 4, exit: yield* encoder(Rpc.exitSchema(detail))(Exit.void) },
    {
      _tag: "Chunk",
      requestId: 3,
      values: yield* Effect.forEach(SAID, (event) => encoder(AguiEvent)(event)),
    },
    { _tag: "Exit", requestId: 3, exit: yield* sayExit(Exit.void) },
    { _tag: "Exit", requestId: 1, exit: yield* syncNowExit(Exit.succeed(SYNCED)) },
    { _tag: "Exit", requestId: 2, exit: yield* syncNowExit(Exit.fail(REFUSED)) },
    { _tag: "Exit", requestId: 0, exit: yield* flockExit(Exit.void) },
  ];
  return sent;
});

const typed = (frame: Frame, tags: ReadonlyMap<number, DesktopRpc>) =>
  Effect.gen(function* () {
    switch (frame._tag) {
      case "Hello":
        return frame;
      case "Request":
        return {
          ...frame,
          payload: yield* decoder(tags.get(frame.id)!.payloadSchema)(frame.payload),
        };
      case "Chunk":
        return {
          ...frame,
          values: yield* Effect.forEach(frame.values, (value) =>
            decoder(
              frame.requestId === 3 ? AguiEvent : frame.requestId === 4 ? KeptRecord : FlockItem,
            )(value),
          ),
        };
      case "Exit":
        return {
          ...frame,
          exit: yield* decoder(Rpc.exitSchema(tags.get(frame.requestId)!))(frame.exit),
        };
    }
  });

describe.skipIf(cargo === null)("DesktopRpcs between the main process and the Rune shell", () => {
  let roundtrip = "";
  beforeAll(
    () =>
      runEffect(
        Effect.gen(function* () {
          // WARNING: the Cargo cache wrapper's automatic GC detaches from the build's process group.
          const built = yield* exec(
            [cargo!, "build", "--quiet", "-p", "collie-desktop-protocol", "--bin", "roundtrip"],
            { cwd: WORKSPACE, env: { ...toolchainEnv(), MBX_GC_AUTO: "0" } },
          );
          if (built.exitCode !== 0) {
            throw new Error(`cargo could not build the roundtrip binary: ${built.stderr}`);
          }
          roundtrip = `${WORKSPACE}target/debug/roundtrip`;
        }),
      ),
    600_000,
  );

  test("the chat's turn carries an event of every AG-UI kind", () => {
    expect(new Set(Arr.map(SAID, (event) => event.type)).size).toBe(AguiEvent.members.length);
  });

  test("artefact and taskRuns RPC parts retain revisions, nullable dates, extension metadata, Dispositions and errors", () =>
    runEffect(
      Effect.gen(function* () {
        const item = {
          id: "a1",
          run: "r1",
          kind: "other/widget",
          role: "handoff",
          title: "Notes",
          ref: "handoff:notes.txt",
          source: "/runs/r1/handoffs/notes.txt",
          mediaType: "text/plain",
          size: 7,
          revision: 2,
          digest: "abc",
          created: null,
          registeredAt: "2026-10-01T00:00:00Z",
          observedAt: "2026-11-01T00:00:00Z",
          detectedAt: "2026-11-01T00:00:00Z",
          seen: { revision: 1, at: "2026-10-02T00:00:00Z" },
          sourceAvailability: "missing",
          retainedAvailability: "available",
          reason: "source removed",
          metadata: { custom: [false, null, { nested: 2 }] },
          installation: "inst-1",
          tracking: "snapshot" as const,
          registeredBy: { origin: "desktop", requestId: "q-register" },
          pending: true,
          stale: true,
        };
        const link = {
          ...item,
          id: "l1",
          kind: "acme.dev/diagram",
          ref: "provider:claude:org-1:0b8c",
          source: "https://claude.ai/code/artifact/0b8c",
          url: "https://claude.ai/code/artifact/0b8c",
          description: "<b>not markup</b>",
          provider: {
            name: "claude",
            namespace: null,
            resource: "0b8c",
            version: null,
            provenance: "caller-reported",
            observedAt: "2026-11-01T00:00:00Z",
          },
          export: { source: "/srv/export.md", availability: "missing" },
          sourceAvailability: "auth-expired",
        };
        const parts = [
          [
            "artefactRegister",
            {
              installation: "inst-1",
              runId: "r1",
              url: "https://claude.ai/code/artifact/0b8c",
              kind: "acme.dev/diagram",
              provider: { name: "claude", resource: "0b8c" },
              metadata: { layers: [{ name: "<script>x</script>" }], zoom: 2.5 },
              created: "2026-11-01T00:00:00Z",
              request: "q-link",
            },
            {
              address: { installation: "inst-1", run: "r1", id: "l1" },
              item: link,
              retained: { revision: 2, digest: "", size: 0 },
            },
          ],
          [
            "artefactRegister",
            {
              installation: "inst-1",
              runId: "r1",
              path: "/source/note.txt",
              title: "A note",
              kind: "asset",
              snapshot: true,
              request: "q-register",
            },
            {
              address: { installation: "inst-1", run: "r1", id: "a1" },
              item,
              retained: { revision: 2, digest: "abc", size: 7 },
            },
          ],
          [
            "artefactImport",
            { installation: "inst-1", runId: "r1", path: "/local/note.txt", request: "q-import" },
            {
              address: { installation: "inst-1", run: "r1", id: "a1" },
              item,
              retained: { revision: 2, digest: "abc", size: 7 },
            },
          ],
          [
            "artefacts",
            { installation: "inst-1", runId: "r1", refresh: true },
            {
              items: [
                item,
                link,
                {
                  ...item,
                  id: "a2",
                  created: { at: "2025-01-01", provenance: "caller" },
                  updated: null,
                },
              ],
            },
          ],
          [
            "artefactSearch",
            {
              query: "notes",
              run: "inst-1:r1",
              kind: "other/widget",
              role: "handoff",
              unseen: true,
              cursor: "eyJpbnN0LTEiOiJkb25lIn0",
              limit: 20,
            },
            {
              items: [
                { installation: "inst-1", machine: "vm-mk", item },
                { installation: "inst-1", machine: "vm-mk", item: link },
              ],
              next: "eyJpbnN0LTEiOnsiZGV0ZWN0ZWRBdCI6IngiLCJydW4iOiJyMSIsImlkIjoibDEifX0",
              machines: [
                {
                  installation: "inst-1",
                  machine: "vm-mk",
                  state: "searched",
                  reason: null,
                  runs: 3,
                  indexed: 2,
                },
                {
                  installation: null,
                  machine: "laptop",
                  state: "unreachable",
                  reason: "Desktop is not connected to it",
                  runs: 0,
                  indexed: 0,
                },
              ],
              complete: false,
            },
          ],
          [
            "artefactSearch",
            {},
            {
              items: [],
              next: null,
              complete: false,
              machines: [
                {
                  installation: null,
                  machine: "old-build",
                  state: "unsupported",
                  reason: "Upgrade Collie",
                  runs: 0,
                  indexed: 0,
                },
              ],
            },
          ],
          [
            "artefactRead",
            { installation: "inst-1", runId: "r1", id: "a1", revision: 1, offset: 0 },
            { ref: "artefact:a1:1", encoding: "base64", size: 7, content: "b2xkIG9uZQ==" },
          ],
          [
            "artefactSeen",
            { installation: "inst-1", runId: "r1", id: "a1", revision: null, request: "q1" },
            item,
          ],
          [
            "taskRuns",
            { installation: "inst-1", task: "task-1", before: "r3" },
            {
              task: "task-1",
              runs: [
                {
                  installation: "inst-1",
                  run: "r2",
                  workflow: "implement",
                  state: "running",
                  created: "2026-11-01T00:00:00Z",
                  finished: null,
                  evidence: [item],
                  unavailable: null,
                  takesOverFrom: ["r1"],
                },
                {
                  installation: "inst-1",
                  run: "r1",
                  workflow: "implement",
                  state: "stopped",
                  created: "2026-10-01T00:00:00Z",
                  finished: "2026-10-02T00:00:00Z",
                  evidence: [],
                  unavailable: "the run directory is gone",
                  checkout: "/srv/checkout",
                  disposition: {
                    kind: "superseded",
                    ref: "run-gone handed it to r2",
                    at: "2026-10-03T00:00:00Z",
                    by: "mk",
                    note: null,
                    successor: { run: "r2" },
                  },
                },
                {
                  installation: "inst-1",
                  run: "r0",
                  workflow: "implement",
                  state: "succeeded",
                  created: "2026-09-01T00:00:00Z",
                  finished: "2026-09-02T00:00:00Z",
                  evidence: [],
                  unavailable: null,
                  disposition: {
                    kind: "superseded",
                    ref: "laptop:r9",
                    at: "2026-09-03T00:00:00Z",
                    by: "agent:planner",
                    note: "carried on the laptop",
                    successor: { run: "r9", machine: "laptop" },
                  },
                },
              ],
              older: 2,
              unreadable: null,
            },
          ],
          ["taskRuns", { installation: "inst-1", task: "gone" }, null],
        ] as const;
        const sent: Array<Frame> = [];
        const tags = new Map<number, DesktopRpc>();
        for (const [index, [tag, payload, success]] of parts.entries()) {
          const rpc = DesktopRpcs.requests.get(tag)!;
          tags.set(index, rpc);
          sent.push(
            {
              _tag: "Request",
              id: index,
              tag,
              payload: yield* encoder(rpc.payloadSchema)(payload),
              headers: [],
            },
            {
              _tag: "Exit",
              requestId: index,
              exit: yield* encoder(Rpc.exitSchema(rpc))(Exit.succeed(success)),
            },
            {
              _tag: "Request",
              id: index + 10,
              tag,
              payload: yield* encoder(rpc.payloadSchema)(payload),
              headers: [],
            },
          );
          tags.set(index + 10, rpc);
          sent.push({
            _tag: "Exit",
            requestId: index + 10,
            exit: yield* encoder(Rpc.exitSchema(rpc))(Exit.fail(REFUSED)),
          });
        }
        const ran = yield* exec([roundtrip], {
          stdin: Buffer.from(
            Arr.join(
              Arr.map(sent, (frame) => stringifyJson(frame)),
              "\n",
            ) + "\n",
          ),
        });
        expect(ran.exitCode).toBe(0);
        if (ran.exitCode !== 0) {
          throw new Error(ran.stderr);
        }
        const back: ReadonlyArray<Frame> = yield* Effect.forEach(
          Str.split(Str.trim(ran.stdout), "\n"),
          (line) => fromLine(line),
        );
        const got = yield* Effect.forEach(back, (frame) => typed(frame, tags));
        const want = yield* Effect.forEach(sent, (frame) => typed(frame, tags));
        expect(got).toEqual(want);
      }),
    ));

  test("Hello, a flock chunk, an answer and a failure come back from Rust as they went", () =>
    runEffect(
      Effect.gen(function* () {
        const sent = yield* frames;
        const ran = yield* exec([roundtrip], {
          stdin: Buffer.from(
            Arr.join(
              Arr.map(sent, (frame) => `${stringifyJson(frame)}\n`),
              "",
            ),
          ),
        });
        expect(ran.exitCode).toBe(0);
        expect(ran.stderr).toBe("");
        const back: ReadonlyArray<Frame> = yield* Effect.forEach(
          Str.split(Str.trimEnd(ran.stdout), "\n"),
          (line) => fromLine(line, { onExcessProperty: "error" }),
        );
        const tags = new Map<number, DesktopRpc>([
          [0, flock],
          [1, syncNow],
          [2, syncNow],
          [3, say],
          [4, detail],
        ]);
        const want = yield* Effect.forEach(sent, (frame) => typed(frame, tags));
        const got = yield* Effect.forEach(back, (frame) => typed(frame, tags));
        expect(got).toEqual(want);
      }),
    ));

  test("enriched and legacy FlowLink and TaskRunView payloads roundtrip cleanly through Rust", () =>
    runEffect(
      Effect.gen(function* () {
        const taskRunsRpc = DesktopRpcs.requests.get("taskRuns")!;
        const detailFlow = {
          lanes: [
            {
              run: "r-parent",
              workflow: "implement",
              title: "Implement",
              machine: "vm-mk",
              requestedBy: null,
              execution: "running" as const,
              declared: true,
              nodes: [
                {
                  id: "repo-runs",
                  title: "Change runs",
                  kind: "workflow" as const,
                  description: "",
                  role: null,
                  declared: true,
                  state: "running" as const,
                  said: null,
                  wait: null,
                  produces: null,
                  offPath: false,
                  place: null,
                  started: "2026-10-23T09:00:00.000Z",
                  ended: null,
                  attempts: [],
                  ranOn: null,
                  questions: [],
                  runs: [
                    {
                      id: "r-enriched",
                      title: "security",
                      kind: "link" as const,
                      description: "",
                      role: null,
                      declared: false,
                      state: "waiting" as const,
                      said: "Asked 2 min ago",
                      wait: null,
                      produces: null,
                      offPath: false,
                      place: null,
                      started: "2026-10-23T09:01:00.000Z",
                      ended: null,
                      attempts: [],
                      ranOn: null,
                      questions: [],
                      wave: 1,
                      link: {
                        run: "r-enriched",
                        machine: "vm-mk",
                        state: "waiting" as const,
                        said: "Asked 2 min ago",
                        name: "security",
                        branch: "feat/flow--security",
                        title: "Implement",
                        model: "claude/claude-opus-4",
                        agent: "reviewer-sec",
                        heartbeat: "Review · Asked 2 min ago",
                        heartbeatAt: 1_792_746_360_000,
                        attentionAt: 1_792_746_420_000,
                        started: 1_792_746_060_000,
                        ended: 1_792_746_660_000,
                        wait: "decision" as const,
                        attention: "Confirm token rotation policy?",
                        mr: {
                          id: "!412",
                          url: "https://gitlab.example.com/team/api/-/merge_requests/412",
                          state: "open" as const,
                          at: 1_792_746_480_000,
                        },
                        checks: [
                          {
                            id: "check-1",
                            name: "cargo test",
                            state: "done" as const,
                            at: 1_792_746_120_000,
                          },
                        ],
                        steps: [
                          {
                            id: "build",
                            label: "Build",
                            state: "done" as const,
                            started: 1_792_746_060_000,
                            ended: 1_792_746_300_000,
                          },
                          {
                            id: "review",
                            label: "Review",
                            state: "needs-you" as const,
                            started: 1_792_746_300_000,
                            wait: "decision" as const,
                          },
                        ],
                      },
                    },
                    {
                      id: "r-legacy",
                      title: "legacy",
                      kind: "link" as const,
                      description: "",
                      role: null,
                      declared: false,
                      state: "running" as const,
                      said: null,
                      wait: null,
                      produces: null,
                      offPath: false,
                      place: null,
                      started: "2026-10-23T09:02:00.000Z",
                      ended: null,
                      attempts: [],
                      ranOn: null,
                      questions: [],
                      wave: 1,
                      link: {
                        run: "r-legacy",
                        machine: "vm-mk",
                        state: "running" as const,
                        said: null,
                      },
                    },
                  ],
                },
              ],
            },
          ],
          current: { run: "r-parent", node: "repo-runs" },
          release: null,
        };
        const taskRunsSuccess = {
          task: "task-waves",
          runs: [
            {
              installation: "inst-1",
              run: "r-parent",
              workflow: "implement",
              state: "running",
              created: "2026-10-23T09:00:00.000Z",
              finished: null,
              evidence: [],
              unavailable: null,
            },
            {
              installation: "inst-1",
              run: "r-enriched",
              workflow: "implement",
              state: "waiting",
              created: "2026-10-23T09:01:00.000Z",
              finished: null,
              evidence: [],
              unavailable: null,
              parent: "r-parent",
              wave: 1,
              change: "security",
            },
          ],
          older: 0,
          unreadable: null,
        };
        const sent: ReadonlyArray<Frame> = [
          {
            _tag: "Request",
            id: 4,
            tag: "runDetail",
            payload: yield* encoder(detail.payloadSchema)({
              installation: "inst-1",
              runId: "r-parent",
            }),
            headers: [],
          },
          {
            _tag: "Chunk",
            requestId: 4,
            values: [
              yield* encoder(KeptRecord)({
                detail: runDetail({ id: "r-parent", flow: detailFlow }),
                asOf: null,
                bytes: 2048,
              }),
            ],
          },
          { _tag: "Exit", requestId: 4, exit: yield* encoder(Rpc.exitSchema(detail))(Exit.void) },
          {
            _tag: "Request",
            id: 5,
            tag: "taskRuns",
            payload: yield* encoder(taskRunsRpc.payloadSchema)({
              installation: "inst-1",
              task: "task-waves",
            }),
            headers: [],
          },
          {
            _tag: "Exit",
            requestId: 5,
            exit: yield* encoder(Rpc.exitSchema(taskRunsRpc))(Exit.succeed(taskRunsSuccess)),
          },
        ];
        const ran = yield* exec([roundtrip], {
          stdin: Buffer.from(
            Arr.join(
              Arr.map(sent, (frame) => `${stringifyJson(frame)}\n`),
              "",
            ),
          ),
        });
        expect(ran.exitCode).toBe(0);
        expect(ran.stderr).toBe("");
        for (const field of ["heartbeatAt", "attentionAt", "checks", "check-1"]) {
          expect(ran.stdout).toContain(`"${field}"`);
        }
        const back: ReadonlyArray<Frame> = yield* Effect.forEach(
          Str.split(Str.trimEnd(ran.stdout), "\n"),
          (line) => fromLine(line, { onExcessProperty: "error" }),
        );
        const tags = new Map<number, DesktopRpc>([
          [4, detail],
          [5, taskRunsRpc],
        ]);
        const want = yield* Effect.forEach(sent, (frame) => typed(frame, tags));
        const got = yield* Effect.forEach(back, (frame) => typed(frame, tags));
        expect(got).toEqual(want);
      }),
    ));
});
