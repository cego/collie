import { expect, test } from "bun:test";
import { Effect } from "effect";
import { countsIn } from "../src/costs";
import { connect } from "../src/host";
import { tellHost } from "../src/tell-host";
import { hosted } from "./support/hosted";

test("a host started with COLLIE_COSTS_FILE counts what it reads and spawns, a harness hook's notice as one moved fact, and any other notice as none", () =>
  hosted("collie-host-costs-", ({ world }) =>
    Effect.gen(function* () {
      const costs = `${world.state}/costs`;
      yield* connect(world.state, { hostEnv: { COLLIE_COSTS_FILE: costs } });
      const read = countsIn(`${costs}.counts`);
      const questions = `${world.state}/runs/run-1/questions.jsonl`;
      const started = read();
      expect(started.files_read).toBeGreaterThan(0);
      expect(started.commands_spawned).toBeGreaterThan(0);
      yield* tellHost(world.state, [questions], true);
      expect(read().moved_facts.notice - started.moved_facts.notice).toBe(1);
      yield* tellHost(world.state, [questions]);
      expect(read().moved_facts.notice - started.moved_facts.notice).toBe(1);
    }),
  ));
