import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Effect, Fiber, FileSystem, Schema } from "effect";
import { readAudit } from "../src/audit";
import { recordsAt, recordsReadLayer } from "../src/records";
import type { MrState } from "../src/board-model";
import { connect } from "../src/host";
import { factsOfView } from "../src/runs";
import { storedAnswers } from "./support/forge";
import { runEffect } from "./support/effect";
import type { HostReply } from "./support/host";
import { events, fixtures, openHost, runDirOf, stopHost, until, workspace } from "./support/host";
import { collie, proves, save } from "./support/world";

const suspended = (reply: typeof HostReply.Type) => reply.status === "suspended";
const complete = (reply: typeof HostReply.Type) => reply.status === "complete";
const asking = (name: string) => (reply: typeof HostReply.Type) =>
  (reply.diagnostics ?? []).includes(name);

test("one answer settles the question a run is asking, and the next one is refused", () =>
  runEffect(
    Effect.gen(function* () {
      const { wf, state } = yield* workspace("collie-control-answer-");
      const host = yield* openHost(state);
      yield* host.ask({ op: "load", entry: `${wf}/proof.workflow.ts` });
      yield* host.ask({ op: "start", id: "proof", runId: "r1", input: { note: "once" } });
      yield* host.until({ op: "waiting", runId: "r1" }, asking("decision"));

      const first = yield* host.ask({
        op: "answer",
        id: "proof",
        runId: "r1",
        decision: "decision",
        value: "go",
        request: "req-1",
      });
      expect(first.ok).toBe(true);

      // WARNING: A second answer is not a correction: the run already acts on the first, and changing it would change started work.
      const again = yield* host.ask({
        op: "answer",
        id: "proof",
        runId: "r1",
        decision: "decision",
        value: "stop instead",
        request: "req-2",
      });
      expect(again.ok).toBe(false);
      expect(again.detail).toContain("already answered");

      const retried = yield* host.ask({
        op: "answer",
        id: "proof",
        runId: "r1",
        decision: "decision",
        value: "go",
        request: "req-1",
      });
      expect(retried.ok).toBe(true);

      const done = yield* host.until({ op: "poll", id: "proof", runId: "r1" }, complete);
      expect(done.value).toBe("note:once=go");
      expect(
        Arr.filter(yield* events(state, "r1"), (line) => pipe_(line, Str.startsWith("launch"))),
      ).toHaveLength(1);
      yield* host.stop;
    }).pipe(Effect.scoped),
  ));

test("a workflow's own question named like an agent's is answered into the workflow", () =>
  runEffect(
    Effect.gen(function* () {
      const { wf, state } = yield* workspace("collie-control-agent-named-");
      const host = yield* openHost(state);
      yield* host.ask({ op: "load", entry: `${wf}/named-like-an-agent.workflow.ts` });
      yield* host.ask({
        op: "start",
        id: "named-like-an-agent",
        runId: "r1",
        input: { note: "x" },
      });
      yield* host.until({ op: "waiting", runId: "r1" }, asking("ask-approval-1"));
      const answered = yield* host.ask({
        op: "answer",
        id: "named-like-an-agent",
        runId: "r1",
        decision: "ask-approval-1",
        value: "approved",
        request: "req-1",
      });
      expect(answered.ok).toBe(true);
      const done = yield* host.until(
        { op: "poll", id: "named-like-an-agent", runId: "r1" },
        complete,
      );
      expect(done.value).toBe("approved");
      yield* host.stop;
    }).pipe(Effect.scoped),
  ));

test("a question a run has not asked, and an answer it does not take, are both refused", () =>
  runEffect(
    Effect.gen(function* () {
      const { wf, state } = yield* workspace("collie-control-refuse-");
      const host = yield* openHost(state);
      yield* host.ask({ op: "load", entry: `${wf}/echo.workflow.ts` });
      yield* host.ask({
        op: "start",
        id: "echo",
        runId: "e1",
        input: { text: "hi", times: 1 },
      });
      yield* host.until({ op: "waiting", runId: "e1" }, asking("keep"));

      const hidden = yield* host.ask({
        op: "answer",
        id: "echo",
        runId: "e1",
        decision: "discard",
        value: "yes",
      });
      expect(hidden.ok).toBe(false);
      expect(hidden.detail).toContain(`not waiting on a decision called "discard"`);

      const invalid = yield* host.ask({
        op: "answer",
        id: "echo",
        runId: "e1",
        decision: "keep",
        value: "maybe",
      });
      expect(invalid.ok).toBe(false);
      expect(invalid.detail).toContain("yes, no");

      expect((yield* host.ask({ op: "poll", id: "echo", runId: "e1" })).status).toBe("suspended");

      yield* host.ask({ op: "answer", id: "echo", runId: "e1", decision: "keep", value: "yes" });
      const done = yield* host.until({ op: "poll", id: "echo", runId: "e1" }, complete);
      expect(done.value).toBe("<hi>#1|yes");
      yield* host.stop;
    }).pipe(Effect.scoped),
  ));

test("an answer is taken in whatever case it was typed, as the option it names", () =>
  runEffect(
    Effect.gen(function* () {
      const { wf, state } = yield* workspace("collie-control-case-");
      const host = yield* openHost(state);
      yield* host.ask({ op: "load", entry: `${wf}/echo.workflow.ts` });
      yield* host.ask({ op: "start", id: "echo", runId: "e1", input: { text: "hi", times: 1 } });
      yield* host.until({ op: "waiting", runId: "e1" }, asking("keep"));

      const shouted = yield* host.ask({
        op: "answer",
        id: "echo",
        runId: "e1",
        decision: "keep",
        value: "YES",
        request: "req-1",
      });
      expect(shouted).toMatchObject({ ok: true, value: "yes" });
      const again = yield* host.ask({
        op: "answer",
        id: "echo",
        runId: "e1",
        decision: "keep",
        value: "Yes",
        request: "req-1",
      });
      expect(again).toMatchObject({ ok: true, value: "yes" });

      const done = yield* host.until({ op: "poll", id: "echo", runId: "e1" }, complete);
      expect(done.value).toBe("<hi>#1|yes");
      yield* host.stop;
    }).pipe(Effect.scoped),
  ));

test("a caller that names no question is answered only where there is exactly one open", () =>
  runEffect(
    Effect.gen(function* () {
      const { wf, state } = yield* workspace("collie-control-sole-");
      const host = yield* openHost(state);
      yield* host.ask({ op: "load", entry: `${wf}/proof.workflow.ts` });
      const nothing = yield* host.ask({
        op: "start",
        id: "proof",
        runId: "r1",
        input: { note: "sole" },
      });
      expect(nothing.ok).toBe(true);
      yield* host.until({ op: "waiting", runId: "r1" }, asking("decision"));
      const answered = yield* host.ask({
        op: "answer",
        id: "proof",
        runId: "r1",
        decision: null,
        value: "go",
      });
      expect(answered.ok).toBe(true);
      expect((yield* host.until({ op: "poll", id: "proof", runId: "r1" }, complete)).value).toBe(
        "note:sole=go",
      );
      const after = yield* host.ask({
        op: "answer",
        id: "proof",
        runId: "r1",
        decision: null,
        value: "stop",
      });
      expect(after.ok).toBe(false);
      expect(after.detail).toContain("is not waiting on a decision");
      yield* host.stop;
    }).pipe(Effect.scoped),
  ));

test("a pending question survives a restart, and the answer it gets there is still the only one", () =>
  runEffect(
    Effect.gen(function* () {
      const { wf, state } = yield* workspace("collie-control-restart-");
      const first = yield* openHost(state);
      yield* first.ask({ op: "load", entry: `${wf}/proof.workflow.ts` });
      yield* first.ask({ op: "start", id: "proof", runId: "r1", input: { note: "across" } });
      yield* first.until({ op: "waiting", runId: "r1" }, asking("decision"));
      yield* first.stop;

      const second = yield* openHost(state);
      const open = yield* second.ask({ op: "waiting", runId: "r1" });
      expect(open.diagnostics).toEqual(["decision"]);

      yield* second.ask({
        op: "answer",
        id: "proof",
        runId: "r1",
        decision: "decision",
        value: "after",
        request: "req-after",
      });
      const done = yield* second.until({ op: "poll", id: "proof", runId: "r1" }, complete);
      expect(done.value).toBe("note:across=after");

      const late = yield* second.ask({
        op: "answer",
        id: "proof",
        runId: "r1",
        decision: "decision",
        value: "again",
        request: "req-late",
      });
      expect(late.ok).toBe(false);
      expect(late.detail).toContain("already answered");
      yield* second.stop;
    }).pipe(Effect.scoped),
  ));

test("a hold holds the run it names and nothing beside it, and survives the host that set it", () =>
  runEffect(
    Effect.gen(function* () {
      const { wf, state } = yield* workspace("collie-control-sibling-");
      const first = yield* openHost(state);
      yield* first.ask({ op: "load", entry: `${wf}/proof.workflow.ts` });
      yield* first.ask({ op: "load", entry: `${wf}/plain.workflow.ts` });
      yield* first.ask({ op: "start", id: "proof", runId: "r1", input: { note: "held" } });
      yield* first.until({ op: "waiting", runId: "r1" }, asking("decision"));
      yield* first.ask({ op: "hold", runId: "r1" });
      yield* first.ask({
        op: "answer",
        id: "proof",
        runId: "r1",
        decision: "decision",
        value: "on",
      });
      yield* until(
        () => events(state, "r1"),
        (log) => log.includes("held"),
      );
      yield* first.until({ op: "poll", id: "proof", runId: "r1" }, suspended);

      yield* first.ask({ op: "start", id: "plain", runId: "r2", input: { note: "free" } });
      expect((yield* first.until({ op: "poll", id: "plain", runId: "r2" }, complete)).value).toBe(
        "plain:free",
      );
      yield* first.stop;

      // WARNING: A control is durable state about the run, not something the process that took it remembers.
      const second = yield* openHost(state);
      yield* second.ask({ op: "start", id: "proof", runId: "r1", input: { note: "held" } });
      expect((yield* second.ask({ op: "poll", id: "proof", runId: "r1" })).status).toBe(
        "suspended",
      );
      const log = yield* events(state, "r1");
      expect(log[0]).toMatch(/^launch note:held /);
      expect(log.at(-1)).toBe("held");

      yield* second.ask({ op: "release", id: "proof", runId: "r1" });
      expect((yield* second.until({ op: "poll", id: "proof", runId: "r1" }, complete)).value).toBe(
        "note:held=on",
      );
      yield* second.stop;
    }).pipe(Effect.scoped),
  ));

test("a control over work no host is running is recorded and says so rather than confirming it", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { wf, state } = yield* workspace("collie-control-missing-");
      const first = yield* openHost(state);
      yield* first.ask({ op: "load", entry: `${wf}/proof.workflow.ts` });
      yield* first.ask({ op: "start", id: "proof", runId: "r1", input: { note: "orphan" } });
      yield* first.until({ op: "waiting", runId: "r1" }, asking("decision"));
      yield* first.stop;

      yield* fs.remove(`${wf}/proof.workflow.ts`);
      const second = yield* openHost(state);
      const stopped = yield* second.ask({ op: "stop", id: "proof", runId: "r1" });
      expect(stopped.ok).toBe(true);
      expect(stopped.detail).toContain("proof.workflow.ts");
      yield* second.stop;

      yield* fs.copyFile(`${fixtures}/proof.workflow.ts`, `${wf}/proof.workflow.ts`);
      const third = yield* openHost(state);
      const reached = yield* third.ask({ op: "stop", id: "proof", runId: "r1" });
      expect(reached).toMatchObject({ ok: true, detail: "" });
      yield* until(
        () => events(state, "r1"),
        (log) => log.includes("stopped"),
      );
      yield* third.ask({ op: "resume", id: "proof", runId: "r1" });
      yield* third.until({ op: "waiting", runId: "r1" }, asking("decision"));
      yield* third.ask({
        op: "answer",
        id: "proof",
        runId: "r1",
        decision: "decision",
        value: "back",
      });
      expect((yield* third.until({ op: "poll", id: "proof", runId: "r1" }, complete)).value).toBe(
        "note:orphan=back",
      );
      yield* third.stop;
    }).pipe(Effect.scoped),
  ));

const MR = "https://gitlab.example.com/group/project/-/merge_requests/7";
const CLAIM = `[{"slug":"project","claim":"mine"}]`;

const stoppedOn = Effect.fn("test.stoppedOn")(function* (prefix: string, mr: MrState) {
  const fs = yield* FileSystem.FileSystem;
  const { state } = yield* workspace(prefix);
  const host = yield* openHost(state);
  yield* host.ask({ op: "start", id: "stops-on-mr", runId: "r1", input: { mr: MR } });
  yield* host.until({ op: "waiting", runId: "r1" }, asking("decision"));
  yield* host.ask({ op: "stop", id: "stops-on-mr", runId: "r1" });
  yield* until(
    () => events(state, "r1"),
    (log) => log.includes("stopped"),
  );
  const claim = `${yield* runDirOf(state, "r1")}/helle.json`;
  yield* fs.writeFileString(claim, CLAIM);
  // WARNING: into the database the host reads, not the records this test holds.
  yield* storedAnswers(state, new Map([["gitlab.example.com/group/project!7", mr]])).pipe(
    Effect.provide(recordsAt(state)),
  );
  return { host, state, claim };
});

test("a stopped Run whose merge request merged refuses a resume and is left as it was stopped", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { host, state, claim } = yield* stoppedOn("collie-control-landed-", "merged");
      const before = yield* host.ask({ op: "waiting", runId: "r1" });
      const resumed = yield* host.ask({ op: "resume", id: "stops-on-mr", runId: "r1" });
      expect(resumed.ok).toBe(false);
      expect(resumed.detail).toContain("was stopped after its merge request merged");
      expect(yield* host.ask({ op: "waiting", runId: "r1" })).toEqual(before);
      expect(Arr.filter(yield* events(state, "r1"), (line) => line === "wait")).toHaveLength(2);
      expect(yield* fs.readFileString(claim)).toBe(CLAIM);
      yield* host.stop;
    }).pipe(Effect.scoped),
  ));

test("a stopped Run whose merge request is still open is resumed and takes up its work", () =>
  runEffect(
    Effect.gen(function* () {
      const { host } = yield* stoppedOn("collie-control-open-", "open");
      const resumed = yield* host.ask({ op: "resume", id: "stops-on-mr", runId: "r1" });
      expect(resumed).toMatchObject({ ok: true, detail: "" });
      yield* host.until({ op: "waiting", runId: "r1" }, asking("decision"));
      yield* host.ask({
        op: "answer",
        id: "stops-on-mr",
        runId: "r1",
        decision: "decision",
        value: "release",
      });
      expect(
        (yield* host.until({ op: "poll", id: "stops-on-mr", runId: "r1" }, complete)).value,
      ).toBe("release");
      yield* host.stop;
    }).pipe(Effect.scoped),
  ));

test("a stop that lands after a Run asks and before it sleeps still reaches it", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, wf, state } = yield* workspace("collie-control-late-sleep-");
      yield* fs.copyFile(`${fixtures}/asks-late.workflow.ts`, `${wf}/asks-late.workflow.ts`);
      const gate = `${dir}/gate`;
      yield* fs.writeFileString(gate, "");
      const host = yield* openHost(state);
      yield* host.ask({ op: "start", id: "asks-late", runId: "r1", input: { gate } });
      yield* host.until({ op: "waiting", runId: "r1" }, asking("decision"));
      expect(yield* host.ask({ op: "stop", id: "asks-late", runId: "r1" })).toMatchObject({
        ok: true,
      });
      yield* fs.remove(gate);
      yield* until(
        () => events(state, "r1"),
        (log) => log.includes("stopped"),
      );
      expect(yield* events(state, "r1")).toEqual(["wait", "wait", "stopped"]);
      yield* host.stop;
    }).pipe(Effect.scoped),
  ));

const idOf = (trail: string) =>
  pipe_(trail, Str.slice(Option.getOrElse(pipe_(trail, Str.lastIndexOf("/")), () => -1) + 1));

const heldAtNextEntry = Effect.fn("test.heldAtNextEntry")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const { dir, wf, state } = yield* workspace(prefix);
  yield* fs.copyFile(`${fixtures}/held-wake.workflow.ts`, `${wf}/held-wake.workflow.ts`);
  const gate = `${dir}/gate`;
  const host = yield* openHost(state);
  yield* host.ask({
    op: "start",
    id: "held-wake",
    runId: "r1",
    input: { gate },
  });
  yield* host.until({ op: "waiting", runId: "r1" }, asking("decision"));
  const trail = yield* runDirOf(state, "r1");
  const runId = idOf(trail);
  const shut = fs.writeFileString(gate, "");
  const open = fs.remove(gate);
  const held = until(
    () => events(state, "r1"),
    (log) => log.at(-1) === "held",
  );
  return { host, dir, state, trail, runId, shut, open, held };
});

const recorded = (state: string, trail: string, request: string) =>
  until(
    () => readAudit(trail).pipe(Effect.provide(recordsReadLayer(state))),
    (lines) => Arr.some(lines, (line) => line.request === request),
  ).pipe(Effect.map((lines) => Arr.filter(lines, (line) => line.request === request)));

test("a resume whose caller hangs up before the host answers still takes the Run up and is recorded", () =>
  runEffect(
    Effect.gen(function* () {
      const { host, state, trail, runId, shut, open, held } = yield* heldAtNextEntry(
        "collie-control-cut-resume-",
      );
      yield* host.ask({ op: "stop", id: "held-wake", runId: "r1" });
      yield* until(
        () => events(state, "r1"),
        (log) => log.at(-1) === "stopped",
      );
      yield* shut;
      const cut = yield* Effect.forkChild(
        Effect.scoped(
          Effect.flatMap(connect(state), (client) => client.resume({ runId, request: "cut" })),
        ),
      );
      yield* held;
      yield* Fiber.interrupt(cut);
      yield* open;
      const [line] = yield* recorded(state, trail, "cut");
      expect(line).toMatchObject({
        operation: "resume",
        result: { applied: true },
      });
      yield* host.until({ op: "waiting", runId: "r1" }, asking("decision"));
      expect((yield* events(state, "r1")).slice(-3)).toEqual(["stopped", "held", "wait"]);
      yield* host.stop;
    }).pipe(Effect.scoped),
  ));

test("a stop whose caller hangs up before the host answers still stops the Run and is recorded", () =>
  runEffect(
    Effect.gen(function* () {
      const { host, state, trail, runId, shut, open, held } = yield* heldAtNextEntry(
        "collie-control-cut-stop-",
      );
      yield* shut;
      const cut = yield* Effect.forkChild(
        Effect.scoped(
          Effect.flatMap(connect(state), (client) =>
            client.control({
              runId,
              control: "stop",
              set: true,
              request: "cut",
            }),
          ),
        ),
      );
      yield* held;
      yield* Fiber.interrupt(cut);
      yield* open;
      const [line] = yield* recorded(state, trail, "cut");
      expect(line).toMatchObject({
        operation: "stop",
        result: { applied: true },
      });
      yield* until(
        () => events(state, "r1"),
        (log) => log.at(-1) === "stopped",
      );
      yield* host.stop;
    }).pipe(Effect.scoped),
  ));

test("one resume asked twice at once is taken once, and both callers get its result", () =>
  runEffect(
    Effect.gen(function* () {
      const { host, state, trail, runId, shut, open, held } =
        yield* heldAtNextEntry("collie-control-twice-");
      yield* host.ask({ op: "stop", id: "held-wake", runId: "r1" });
      yield* until(
        () => events(state, "r1"),
        (log) => log.at(-1) === "stopped",
      );
      yield* shut;
      const client = yield* connect(state);
      const both = yield* Effect.forkChild(
        Effect.all(
          [client.resume({ runId, request: "twice" }), client.resume({ runId, request: "twice" })],
          { concurrency: "unbounded" },
        ),
      );
      yield* held;
      yield* open;
      const [first, second] = yield* Fiber.join(both);
      expect(first.applied).toBe(true);
      expect(second).toEqual(first);
      expect(yield* recorded(state, trail, "twice")).toHaveLength(1);
      yield* host.stop;
    }).pipe(Effect.scoped),
  ));

test("a release whose Run cannot wake at once answers at once, and a hold on another Run is not held behind it", () =>
  runEffect(
    Effect.gen(function* () {
      const { host, dir, state, runId, shut, open, held } =
        yield* heldAtNextEntry("collie-control-release-");
      yield* host.ask({
        op: "start",
        id: "held-wake",
        runId: "r2",
        input: { gate: `${dir}/other-gate` },
      });
      yield* host.until({ op: "waiting", runId: "r2" }, asking("decision"));
      const otherId = idOf(yield* runDirOf(state, "r2"));
      yield* shut;
      const client = yield* connect(state);
      // WARNING: a wake that waits for its Run to settle takes 8 × 250 ms on the base.
      const [released, holding] = yield* Effect.all(
        [
          client.control({ runId, control: "hold", set: false, request: "release" }),
          client.control({ runId: otherId, control: "hold", set: true, request: "hold" }),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.timeout("1 second"));
      expect(released).toMatchObject({ applied: true });
      expect(holding).toMatchObject({ applied: true });
      yield* held;
      yield* open;
      yield* until(
        () => events(state, "r1"),
        (log) => log.at(-1) === "wait",
      );
      expect((yield* events(state, "r1")).slice(-2)).toEqual(["held", "wait"]);
      yield* host.stop;
    }).pipe(Effect.scoped),
  ));

test("a resume answers once its Run has taken up its work, not once the Run sleeps again", () =>
  runEffect(
    Effect.gen(function* () {
      const { host, state, runId, shut, open, held } = yield* heldAtNextEntry(
        "collie-control-resume-entered-",
      );
      yield* host.ask({ op: "stop", id: "held-wake", runId: "r1" });
      yield* until(
        () => events(state, "r1"),
        (log) => log.at(-1) === "stopped",
      );
      yield* shut;
      const client = yield* connect(state);
      // WARNING: a wake that waits for its Run to settle takes 8 × 250 ms on the base.
      const resumed = yield* client
        .resume({ runId, request: "resume" })
        .pipe(Effect.timeout("1 second"));
      expect(resumed).toMatchObject({ applied: true });
      yield* held;
      yield* open;
      yield* until(
        () => events(state, "r1"),
        (log) => log.at(-1) === "wait",
      );
      expect((yield* events(state, "r1")).slice(-3)).toEqual(["stopped", "held", "wait"]);
      yield* host.stop;
    }).pipe(Effect.scoped),
  ));

test("a Run stopped twice at its question is stopped each time and asks nobody", () =>
  runEffect(
    Effect.gen(function* () {
      const { host, state, runId } = yield* heldAtNextEntry("collie-control-stop-twice-");
      const facts = Effect.scoped(
        Effect.flatMap(connect(state), (client) => client.run({ runId })),
      ).pipe(Effect.map((view) => (view === null ? null : factsOfView(state, view))));
      for (const request of ["stop-1", "stop-2"]) {
        const stopped = yield* Effect.scoped(
          Effect.flatMap(connect(state), (client) =>
            client.control({ runId, control: "stop", set: true, request }),
          ),
        );
        expect(stopped).toMatchObject({ applied: true, left: [] });
        const after = yield* facts;
        expect(after?.state).toBe("stopped");
        expect(after?.asking).toEqual([]);
      }
      expect((yield* facts)?.engine?.questions).toMatchObject([{ name: "decision", open: false }]);
      yield* host.stop;
    }).pipe(Effect.scoped),
  ));

test("resuming a child whose root was stopped takes up the root and descendants once and names the root", () =>
  proves(
    "collie-control-resume-child-root-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const project = `${world.project}/one-project`;
        const saved = `${project}/.collie/workflows`;
        yield* save(saved, [
          "reviewed.workflow.ts",
          "graded.workflow.ts",
          "capability.ts",
          "house.ts",
        ]);
        yield* fs
          .writeFileString(`${saved}/house.ts`, 'export const HOUSE = "strict";\n')
          .pipe(Effect.orDie);
        const client = yield* connect(world.state).pipe(Effect.orDie);
        const started = yield* client
          .start({
            project,
            id: "reviewed",
            request: "req-1",
            input: { notes: "one", grade: "pass", wait: true },
          })
          .pipe(Effect.orDie);
        const childId = `${started.runId}.grade-one`;
        yield* until(
          () => client.run({ runId: childId }).pipe(Effect.orDie),
          (view) =>
            view?.status.status === "suspended" &&
            Arr.some(view.waiting, (one) => one.name === "ready"),
        );

        yield* client
          .control({ runId: started.runId, control: "stop", set: true, request: "stop-1" })
          .pipe(Effect.orDie);
        expect(
          (yield* client.run({ runId: started.runId }).pipe(Effect.orDie))?.controls,
        ).toContain("stop");
        expect((yield* client.run({ runId: childId }).pipe(Effect.orDie))?.controls).toContain(
          "stop",
        );

        const resumed = yield* client
          .resume({ runId: childId, request: "resume-child-1" })
          .pipe(Effect.orDie);
        expect(resumed).toMatchObject({ applied: true, runId: started.runId });
        expect((yield* client.run({ runId: started.runId }).pipe(Effect.orDie))?.controls).toEqual(
          [],
        );
        expect((yield* client.run({ runId: childId }).pipe(Effect.orDie))?.controls).toEqual([]);

        yield* client
          .control({ runId: started.runId, control: "stop", set: true, request: "stop-2" })
          .pipe(Effect.orDie);
        const cli = yield* collie(world, ["run", "resume", childId, "--request-id", "resume-cli"]);
        expect(cli.envelope.ok).toBe(true);
        const cliData = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ run: Schema.Struct({ runId: Schema.String }) }),
        )(cli.envelope.data).pipe(Effect.orDie);
        expect(cliData.run.runId).toBe(started.runId);
        expect((yield* client.run({ runId: started.runId }).pipe(Effect.orDie))?.controls).toEqual(
          [],
        );
        expect((yield* client.run({ runId: childId }).pipe(Effect.orDie))?.controls).toEqual([]);

        yield* client
          .answer({ runId: childId, decision: "ready", value: "yes", request: "ready-1" })
          .pipe(Effect.orDie);
        yield* until(
          () => client.run({ runId: started.runId }).pipe(Effect.orDie),
          (view) =>
            view?.status.status === "suspended" &&
            Arr.some(view.waiting, (one) => one.name === "sign-off"),
        );
        yield* client
          .answer({ runId: started.runId, decision: "sign-off", value: "ok", request: "sign-1" })
          .pipe(Effect.orDie);
        const done = yield* until(
          () => client.run({ runId: started.runId }).pipe(Effect.orDie),
          (view) => view?.status.status === "complete",
        );
        expect(done?.status).toEqual({
          status: "complete",
          value: "strict:one+strict:one/pass+ok",
        });
        expect(
          Arr.filter(yield* events(world.state, childId), (line) =>
            pipe_(line, Str.startsWith("graded ")),
          ),
        ).toEqual(["graded strict:one/pass"]);
        yield* stopHost(world.state);
      }),
    [],
  ));
