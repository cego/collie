import { expect, test } from "bun:test";
import { Effect, Fiber, FileSystem, Schema } from "effect";
import type { Scope } from "effect";
import type { PlatformServices } from "../src/platform";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { connect } from "../src/host";
import { profileHost } from "../src/lifecycle";
import { CpuProfile, HostProfile } from "../src/cpu-profile";
import * as Str from "effect/String";
import { until } from "./support/host";
import { MODULES, hosted } from "./support/hosted";

const busyHost = <A, E>(
  body: (
    herd: Parameters<Parameters<typeof hosted>[1]>[0],
  ) => Effect.Effect<A, E, PlatformServices | Scope.Scope>,
) =>
  hosted(
    "collie-host-profile-",
    (herd) =>
      Effect.gen(function* () {
        const client = yield* connect(herd.world.state);
        const started = yield* client.start({
          project: herd.world.project,
          id: "busy",
          request: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
          input: { note: "spin" },
        });
        yield* until(
          () => client.run({ runId: started.runId }),
          (view) => view?.status.status === "pending",
        );
        return yield* body(herd);
      }),
    [...MODULES, "busy.workflow.ts"],
  );

test("a second profile asked for while one runs is refused, as is one over 10 minutes, and neither stops the one running", () =>
  busyHost(({ env }) =>
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(profileHost(env, { forMs: 4000, top: 3 }));
      yield* Effect.sleep("1 second");
      const second = yield* profileHost(env, { forMs: 1000, top: 3 });
      const tooLong = yield* profileHost(env, { forMs: 600_001, top: 3 });
      expect(second.ok ? null : second.error.code).toBe("invalid_state");
      expect(tooLong.ok ? null : tooLong.error.code).toBe("invalid_input");
      const answered = yield* Fiber.join(first);
      if (!answered.ok) {
        throw new Error(answered.error.message);
      }
      expect(
        (yield* Schema.decodeUnknownEffect(HostProfile)(answered.data)).windowMs,
      ).toBeGreaterThanOrEqual(4000);
    }),
  ));

test("a profile of the host while it runs a busy function ranks that function first and keeps the profile", () =>
  busyHost(({ world, env }) =>
    Effect.gen(function* () {
      const answered = yield* profileHost(env, { forMs: 2000, top: 5 });
      if (!answered.ok) {
        throw new Error(answered.error.message);
      }
      const profile = yield* Schema.decodeUnknownEffect(HostProfile)(answered.data);
      expect(profile.functions[0]!.name).toBe("spinForTheProfile");
      expect(Str.startsWith(`${world.state}/`)(profile.path)).toBe(true);
      expect(Str.endsWith(".cpuprofile")(profile.path)).toBe(true);
      const kept = yield* Schema.decodeEffect(Schema.fromJsonString(CpuProfile))(
        yield* (yield* FileSystem.FileSystem).readFileString(profile.path),
      );
      expect(kept.nodes.length).toBeGreaterThan(0);
      expect(kept.samples.length).toBe(kept.timeDeltas.length);
      expect(profile.windowMs).toBeGreaterThanOrEqual(2000);
      expect(profile.cpu.mainThreadMs).toBeGreaterThan(100);
      expect(profile.cpu.mainThreadMs).toBeLessThanOrEqual(profile.windowMs);
      expect(profile.cpu.processMs).toBeGreaterThanOrEqual(profile.cpu.mainThreadMs);
    }),
  ));
