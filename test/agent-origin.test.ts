import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema, flow, Result } from "effect";
import { machineName } from "../src/peers";
import { connect } from "../src/host";
import { readAudit } from "../src/audit";
import { runDir } from "../src/engine";
import { appendLine } from "../src/steering";
import { readVerifications } from "../src/verify";
import { deliveredTo, hostRecords, recordsAt, registeredAt } from "./support/records";
import { runEffect } from "./support/effect";
import { stopHost, until } from "./support/host";
import { twoMachines } from "./support/peers";
import type { Side } from "./support/peers";

const encodeValue = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);

const trailOf = (state: string, runId: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    hostRecords(
      state,
      readAudit(runDir(state, runId)).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
    ),
  );

const attendedAgent = Effect.fn("attendedAgent")(function* (side: Side) {
  const fs = yield* FileSystem.FileSystem;
  const outputs = `${side.world.home}/outputs.json`;
  yield* fs.writeFileString(outputs, encodeValue([{ verdict: "done" }]));
  const start = yield* side.cli(["run", "start", "attended", "--input", "work=identity"]);
  const { runId } = yield* Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String }))(
    start.envelope.data,
  ).pipe(Effect.orDie);
  const host = yield* connect(side.world.state);
  yield* until(
    () => host.run({ runId }),
    (view) => Arr.some(view?.waiting ?? [], (one) => one.answer === null),
  );
  const agent = Option.getOrUndefined(
    Arr.findFirst(yield* registeredAt(side.world.state), (entry) => entry.runId === runId),
  )!;
  return { runId, agent };
});

test("collie verify in a Run's agent pane records against that Run, and needs --run anywhere else", () =>
  runEffect(
    twoMachines(
      "collie-verify-pane-",
      (first) =>
        Effect.gen(function* () {
          const { runId, agent } = yield* attendedAgent(first);
          const fromPane = yield* first.cli(["verify", "--name", "from-pane", "--", "true"], {
            COLLIE_AGENT: agent.agent,
          });
          expect(fromPane.envelope.ok).toBe(true);
          expect(
            Arr.map(
              yield* hostRecords(
                first.world.state,
                readVerifications(`${first.world.state}/evidence/${runId}`),
              ),
              (one) => one.name,
            ),
          ).toContain("from-pane");

          const plain = yield* first.cli(["verify", "--", "true"], {
            COLLIE_AGENT: "not-an-agent",
          });
          expect(plain.envelope.error).toMatchObject({
            code: "invalid_input",
            message: "verify needs --run outside a Run's agent pane.",
          });

          const named = yield* first.cli(["verify", "--run", "run-nobody", "--", "true"], {
            COLLIE_AGENT: agent.agent,
          });
          expect(named.envelope.error?.code).toBe("run_not_found");
        }),
      ["attended.workflow.ts"],
    ),
  ));

test("a piped CLI command in an agent's pane records its Run and agent, and a plain pane remains CLI", () =>
  runEffect(
    twoMachines(
      "collie-agent-origin-",
      (first) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { runId, agent } = yield* attendedAgent(first);
          const prompt = yield* fs.readFileString(
            `${first.world.state}/agents/${runId}/build.prompt.md`,
          );
          expect(prompt).toContain(`You are ${agent.agent} of ${runId} on ${machineName()}.`);
          expect(
            (yield* first.cli(["run", "steer", runId, "my words", "--request-id", "agent-steer"], {
              COLLIE_AGENT: agent.agent,
            })).envelope.error?.message,
          ).toContain('collie_ask {"to":"run:<run>"');
          expect(
            (yield* first.cli(["run", "hold", runId, "--request-id", "from-agent"], {
              COLLIE_AGENT: agent.agent,
            })).envelope,
          ).toMatchObject({ ok: true });
          expect(
            (yield* first.cli(["run", "release", runId, "--request-id", "from-cli"], {
              COLLIE_AGENT: "not-an-agent",
            })).envelope.ok,
          ).toBe(true);
          const trail = yield* trailOf(first.world.state, runId);
          expect(
            Option.getOrUndefined(Arr.findFirst(trail, (line) => line.request === "from-agent"))
              ?.actor,
          ).toMatchObject({
            origin: "agent",
            from: {
              run: runId,
              agent: agent.agent,
              machine: { installation: expect.any(String) },
            },
          });
          expect(
            Option.getOrUndefined(Arr.findFirst(trail, (line) => line.request === "from-cli"))
              ?.actor.origin,
          ).toBe("cli");
          const humanAtCap = Str.repeat(8 * 1024)("y");
          expect(
            (yield* first.cli(
              [
                "run",
                "steer",
                runId,
                humanAtCap,
                "--operation",
                "build",
                "--request-id",
                "human-at-cap",
              ],
              { COLLIE_AGENT: "not-an-agent" },
            )).envelope.ok,
          ).toBe(true);
          const humanMessage = `${runDir(first.world.state, runId)}/attachments/message-${pipe(new Bun.CryptoHasher("sha256").update(humanAtCap).digest("hex"), Str.slice(0, 8))}.md`;
          expect(yield* fs.readFileString(humanMessage)).toBe(humanAtCap);
          expect(yield* fs.readFileString(first.coreLog)).toContain(
            `Their message is in ${humanMessage}. Read it whole and act on it as theirs.`,
          );
        }),
      ["attended.workflow.ts"],
    ),
  ));

const pairedRuns = Effect.fn("pairedRuns")(function* (first: Side, second: Side) {
  const fs = yield* FileSystem.FileSystem;
  const startOn = (side: Side) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(
        `${Str.split(side.env.PATH!, ":")[0]}/claude`,
        "#!/bin/sh\necho 2.1.300\n",
        { mode: 0o755 },
      );
      const outputs = `${side.world.home}/outputs.json`;
      yield* fs.writeFileString(outputs, encodeValue([{ verdict: "done" }]));
      const start = yield* side.cli(["run", "start", "attended", "--input", "work=conversation"]);
      const { runId } = yield* Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String }))(
        start.envelope.data,
      ).pipe(Effect.orDie);
      const host = yield* connect(side.world.state);
      yield* until(
        () => host.run({ runId }),
        (view) => Arr.some(view?.waiting ?? [], (one) => one.answer === null),
      );
      const entry = Option.getOrUndefined(
        Arr.findFirst(yield* registeredAt(side.world.state), (one) => one.runId === runId),
      )!;
      return { runId, agent: entry.agent, pane: entry.paneId };
    });
  const [here, there] = yield* Effect.all([startOn(first), startOn(second)], {
    concurrency: 2,
  });
  yield* first.lists([second]);
  expect((yield* first.cli(["--machine", "second", "board"])).envelope).toMatchObject({
    ok: true,
  });
  return { here, there };
});

test("two paired hosts carry an agent conversation and resolve Native chat reads by Run", () =>
  runEffect(
    twoMachines(
      "collie-talk-",
      (first, second) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { here, there } = yield* pairedRuns(first, second);
          const words = "Can you explain this?\n  Keep these words.";
          const deliverWords = (env: Record<string, string>) =>
            Effect.flatMap(
              first.cli(
                [
                  "tools",
                  "call",
                  "collie_do",
                  "--input",
                  encodeValue({
                    actions: [
                      { kind: "deliver", run: there.runId, agent: there.agent, text: words },
                    ],
                  }),
                ],
                env,
              ),
              (told) =>
                Effect.map(
                  Schema.decodeUnknownEffect(Schema.Struct({ text: Schema.String }))(
                    told.envelope.data,
                  ).pipe(Effect.orDie),
                  (one) => one.text,
                ),
            );
          expect(
            yield* deliverWords({ COLLIE_RUN: here.runId, COLLIE_AGENT: here.agent }),
          ).toContain('collie_ask {"to":"run:<run>"');
          expect(yield* deliverWords({ COLLIE_AGENT: "not-an-agent" })).toContain(
            "deliver: applied",
          );
          expect(
            Arr.map(
              Arr.filter(
                yield* trailOf(second.world.state, there.runId),
                (one) => one.operation === "deliver",
              ),
              (one) => one.actor.origin,
            ),
          ).toEqual(["chat"]);
          const replied = yield* second.cli(
            ["run", "steer", here.runId, "Here is the answer.", "--operation", here.agent],
            { COLLIE_AGENT: "not-an-agent" },
          );
          expect(replied.envelope).toMatchObject({ ok: true });
          expect(yield* fs.readFileString(first.coreLog)).toContain("Here is the answer.");
          for (const tool of ["collie_run", "collie_receipts"]) {
            const read = yield* first.cli([
              "tools",
              "call",
              tool,
              "--input",
              encodeValue({ run: there.runId }),
            ]);
            expect(
              (yield* Schema.decodeUnknownEffect(Schema.Struct({ text: Schema.String }))(
                read.envelope.data,
              ).pipe(Effect.orDie)).text,
            ).toContain(there.runId);
          }
          const delivered = Schema.Struct({
            deliveries: Schema.Array(
              Schema.Struct({ id: Schema.String, note: Schema.optionalKey(Schema.String) }),
            ),
          });
          for (const prefix of [[], ["--machine", "second"]]) {
            const listedReceipts = yield* first.cli([...prefix, "run", "deliveries", there.runId]);
            expect(listedReceipts.envelope.ok).toBe(true);
            const rows = (yield* Schema.decodeUnknownEffect(delivered)(
              listedReceipts.envelope.data,
            ).pipe(Effect.orDie)).deliveries;
            expect(Arr.map(rows, (one) => one.id)).toEqual(
              Arr.map(yield* deliveredTo(second.world.state, there.runId), (one) => one.id),
            );
            const source = (yield* deliveredTo(second.world.state, there.runId)).at(-1)!;
            const id = `unknown-${prefix.length}`;
            yield* appendLine({ ...source, id, state: "unknown" }).pipe(
              Effect.provide(recordsAt(second.world.state)),
            );
            const settled = yield* first.cli([
              ...prefix,
              "run",
              "deliveries",
              there.runId,
              "--reconcile",
              id,
              "--as",
              "sent",
            ]);
            expect(settled.envelope.ok).toBe(true);
            expect(
              Option.getOrUndefined(
                Arr.findFirst(
                  yield* deliveredTo(second.world.state, there.runId),
                  (one) => one.id === id,
                ),
              )?.note,
            ).toContain("reconciled as sent");
          }
        }),
      ["attended.workflow.ts"],
    ),
  ));

test("a paired host lists another Machine's Run, refuses a forged sender, stops and disposes the Run, and marks the Machine away", () =>
  runEffect(
    twoMachines(
      "collie-away-",
      (first, second) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { here, there } = yield* pairedRuns(first, second);
          const listed = yield* first.cli(["run", "list"]);
          expect(listed.envelope.data).toMatchObject({
            runs: expect.arrayContaining([
              expect.objectContaining({ runId: here.runId, machine: machineName() }),
              expect.objectContaining({ runId: there.runId, machine: "second" }),
            ]),
            machines: expect.any(Array),
          });
          const forged = yield* first.cli([
            "tools",
            "call",
            "collie_do",
            "--input",
            encodeValue({ sender: "somebody", actions: [{ kind: "stop", run: there.runId }] }),
          ]);
          expect(
            (yield* Schema.decodeUnknownEffect(Schema.Struct({ text: Schema.String }))(
              forged.envelope.data,
            ).pipe(Effect.orDie)).text,
          ).toContain("refus");
          const stopped = yield* first.cli([
            "tools",
            "call",
            "collie_do",
            "--input",
            encodeValue({ actions: [{ kind: "stop", run: there.runId }] }),
          ]);
          expect(
            (yield* Schema.decodeUnknownEffect(Schema.Struct({ text: Schema.String }))(
              stopped.envelope.data,
            ).pipe(Effect.orDie)).text,
          ).toContain("stop: applied");
          const disposed = yield* first.cli([
            "tools",
            "call",
            "collie_do",
            "--input",
            encodeValue({
              actions: [{ kind: "disposition", run: there.runId, became: "abandoned" }],
            }),
          ]);
          expect(
            (yield* Schema.decodeUnknownEffect(Schema.Struct({ text: Schema.String }))(
              disposed.envelope.data,
            ).pipe(Effect.orDie)).text,
          ).toContain("disposition: applied");
          const beforeSsh = yield* fs.readFileString(first.sshLog);
          yield* stopHost(second.world.state);
          const away = yield* first.cli(["run", "list"]);
          expect(away.envelope.data).toMatchObject({
            machines: [expect.objectContaining({ machine: "second", state: "away" })],
          });
          expect(
            Arr.filter(
              Str.split(
                pipe(yield* fs.readFileString(first.sshLog), Str.slice(beforeSsh.length)),
                "\n",
              ),
              (line) => pipe(line, Str.startsWith("login")) || pipe(line, Str.startsWith("master")),
            ),
          ).toEqual([]);
        }),
      ["attended.workflow.ts"],
    ),
  ));
