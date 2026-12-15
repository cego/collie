import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, Fiber, Layer } from "effect";
import * as Migrator from "effect/sql/Migrator";
import { TestClock } from "effect/testing";
import { fakeForge } from "./support/forge";
import { runEffect } from "./support/effect";
import { FORGES } from "../src/forge/forge";
import { migrations } from "../src/store";

const host = migrations({
  ledgers: Effect.void,
  tasks: Effect.void,
  registers: Effect.void,
  proposals: Effect.void,
  launches: Effect.void,
  reports: Effect.void,
  runRecords: Effect.void,
  mrStates: Effect.void,
});

const problem = (record: Parameters<typeof Migrator.fromRecord>[0]) =>
  Effect.map(Migrator.fromRecord(record), (loaded) => {
    let next = 1;
    for (const [id] of loaded) {
      while (id > next && [5, 25, 52, 57].includes(next)) {
        next++;
      }
      if (id < next) {
        return `duplicate migration ${id}`;
      }
      if (id > next) {
        return `missing migration ${next}`;
      }
      next++;
    }
    return null;
  });

test("an upgrade cannot skip a missing migration or choose between two with the same id", () =>
  runEffect(
    Effect.gen(function* () {
      expect(yield* problem(host)).toBeNull();
      expect(yield* problem({ ...host, "60_competing": Effect.void })).toBe(
        "duplicate migration 60",
      );
      const { "59_archive_merged_into": _, ...missing } = host;
      expect(yield* problem(missing)).toBe("missing migration 59");
    }),
  ));

test("Collie's queue tests competing migrations together and cannot fall back to a green feature head", () =>
  runEffect(
    Effect.gen(function* () {
      const project = "github.com/cego/collie";
      const fake = fakeForge("github", {
        installed: true,
        loggedIn: ["github.com"],
        login: "mk",
        mrs: [],
      });
      const next = Math.max(...Arr.map(yield* Migrator.fromRecord(host), ([id]) => id)) + 1;
      const first = { [`${next}_first`]: Effect.void };
      const second = { [`${next}_second`]: Effect.void };
      const candidate = (iid: string, head: string, additions: typeof first, queue = true) =>
        Effect.gen(function* () {
          const pull = {
            project,
            iid,
            state: "open",
            targetBranch: "master",
            head,
            checks: [{ name: "test", state: "passed" }],
          } as const;
          fake.set({ ...fake.model(), mrs: [pull], mergeQueues: queue ? ["master"] : [] });
          const merging = yield* Effect.forkChild(
            FORGES.github.merge({ project, iid }, head, "/w", fake.run),
          );
          yield* Effect.yieldNow.pipe(
            Effect.repeat({
              until: () =>
                fake.model().mrs[0]?.queued === head || merging.pollUnsafe() !== undefined,
            }),
          );
          if (fake.model().mrs[0]?.queued === head) {
            const failed = yield* problem({ ...host, ...additions });
            fake.set({
              ...fake.model(),
              mrs: [
                failed
                  ? { ...pull, dequeuedFor: failed }
                  : { ...pull, state: "merged", mergedBy: "github-merge-queue", mergedSha: head },
              ],
            });
            while (merging.pollUnsafe() === undefined) {
              yield* TestClock.adjust("30 seconds");
              yield* Effect.yieldNow;
            }
          }
          return yield* Fiber.join(merging);
        }).pipe(Effect.provide(Layer.merge(fake.layer, TestClock.layer())));
      expect(yield* problem({ ...host, ...second })).toBeNull();
      expect((yield* candidate("1", Str.repeat("a", 40), first))._tag).toBe("Merged");
      expect(yield* candidate("2", Str.repeat("b", 40), { ...first, ...second })).toMatchObject({
        _tag: "Refused",
        reason: expect.stringContaining(`duplicate migration ${next}`),
      });
      expect((yield* candidate("2", Str.repeat("b", 40), second, false))._tag).toBe("Refused");
      expect(
        (yield* candidate("2", Str.repeat("c", 40), {
          ...first,
          [`${next + 1}_second`]: Effect.void,
        }))._tag,
      ).toBe("Merged");
    }),
  ));
