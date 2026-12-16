import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Schedule,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { BunServices } from "@effect/platform-bun";
import { signRelease } from "../src/signing";
import { applyAtLaunch, restartToUpdate, updatesOf } from "../desktop/src/bun/updates";
import type { Prepared, UpdaterPort } from "../desktop/src/bun/updates";
import type { UpdateNews } from "../desktop/src/shared/flock";
import { fastForward } from "./support/effect";
import { bundleUpdater } from "../desktop/src/bun/bundle-updater";
import type { BundleUpdaterApi } from "../desktop/src/bun/bundle-updater";

const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
};

const TAR = new TextEncoder().encode("the 0.33.0 bundle");

interface Feed {
  version: string;
  failing?: string;
  hangs?: boolean;
}

const fakeUpdater = (
  dir: string,
  options: {
    readonly channel?: string;
    readonly bytes?: Uint8Array;
    readonly signature: string | null;
    readonly preparedAtStart?: boolean;
    readonly applyRefused?: string;
    readonly available?: boolean;
    readonly failing?: string;
    readonly downloading?: Deferred.Deferred<void>;
    readonly artifact?: string;
    readonly feed?: Feed;
    readonly signatureFails?: string;
    readonly signatureHangs?: { hangs: boolean };
  },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const calls: Array<string> = [];
    const preparedOf = (version: string) => {
      const hash = version === "0.33.0" ? "abc" : `h${version}`;
      return {
        version,
        hash,
        tar: `${dir}/${hash}.tar`,
        artifact: options.artifact ?? "stable-linux-x64-collie-desktop.tar.zst",
      };
    };
    let prepared: Prepared | null = null;
    if (options.preparedAtStart === true) {
      prepared = preparedOf("0.33.0");
      yield* fs.writeFile(prepared.tar, options.bytes ?? TAR).pipe(Effect.orDie);
    }
    const feed = options.feed;
    const port: UpdaterPort = {
      channel: Effect.succeed(options.channel ?? "stable"),
      hash: Effect.succeed("old"),
      check: Effect.suspend(() => {
        calls.push("check");
        if (feed !== undefined) {
          if (feed.hangs === true) {
            return Effect.never;
          }
          return feed.failing === undefined
            ? Effect.succeed({ available: true, version: feed.version })
            : Effect.fail(feed.failing);
        }
        return options.failing === undefined
          ? Effect.succeed({ available: options.available ?? true, version: "0.33.0" })
          : Effect.fail(options.failing);
      }),
      download: Effect.gen(function* () {
        calls.push("download");
        if (options.downloading !== undefined) {
          yield* Deferred.await(options.downloading);
        }
        const next = preparedOf(feed?.version ?? "0.33.0");
        yield* fs.writeFile(next.tar, options.bytes ?? TAR).pipe(Effect.orDie);
        prepared = next;
      }),
      prepared: Effect.sync(() => prepared),
      discard: Effect.gen(function* () {
        calls.push("discard");
        const tar = prepared?.tar;
        prepared = null;
        if (tar !== undefined) {
          yield* fs.remove(tar, { force: true }).pipe(Effect.orDie);
        }
      }),
      signatureOf: (name, version) =>
        Effect.suspend(() => {
          calls.push(`signature ${name} from ${version}`);
          if (options.signatureHangs?.hangs === true) {
            return Effect.never;
          }
          return options.signatureFails === undefined
            ? Effect.succeed(options.signature)
            : Effect.fail(options.signatureFails);
        }),
      apply: Effect.sync(() => void calls.push("apply")).pipe(
        Effect.andThen(
          options.applyRefused === undefined ? Effect.void : Effect.fail(options.applyRefused),
        ),
      ),
    };
    return { port, calls };
  });

const suspendable = <A, E, R>(
  effect: (sleep: (duration: Duration.Input) => void) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const clock = yield* TestClock.make();
    yield* clock.setTime(yield* Clock.currentTimeMillis);
    let slept = 0;
    const wall = () => clock.currentTimeMillisUnsafe() + slept;
    const suspended: Clock.Clock = {
      currentTimeMillisUnsafe: wall,
      currentTimeMillis: Effect.sync(wall),
      currentTimeNanosUnsafe: () => BigInt(wall()) * 1_000_000n,
      currentTimeNanos: Effect.sync(() => BigInt(wall()) * 1_000_000n),
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      sleep: (duration) => clock.sleep(duration),
    };
    yield* Effect.forkScoped(
      Effect.forever(clock.adjust(10_000).pipe(Effect.andThen(Effect.sleep(1)))),
    );
    return yield* effect((duration) => {
      slept += Duration.toMillis(Duration.fromInputUnsafe(duration));
    }).pipe(Effect.provideService(Clock.Clock, suspended));
  }).pipe(Effect.scoped);

const checks = (calls: ReadonlyArray<string>) => Arr.filter(calls, (call) => call === "check");

const run = <A, E>(effect: (dir: string) => Effect.Effect<A, E, FileSystem.FileSystem>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* effect(yield* fs.makeTempDirectoryScoped());
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

const told = <A, E, R>(
  updates: { readonly news: Stream.Stream<UpdateNews> },
  during: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const said: Array<UpdateNews> = [];
    yield* updates.news.pipe(
      Stream.runForEach((news) => Effect.sync(() => said.push(news))),
      Effect.forkScoped,
    );
    yield* during;
    return said;
  });

const toldUntil = <A, E, R>(
  updates: { readonly news: Stream.Stream<UpdateNews> },
  during: (
    waitFor: (predicate: (news: UpdateNews) => boolean) => Effect.Effect<void>,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const said: Array<UpdateNews> = [];
    const waiters: Array<{
      readonly predicate: (news: UpdateNews) => boolean;
      readonly done: Deferred.Deferred<void>;
    }> = [];
    yield* updates.news.pipe(
      Stream.runForEach((news) =>
        Effect.gen(function* () {
          said.push(news);
          for (const waiter of waiters) {
            if (waiter.predicate(news)) {
              yield* Deferred.succeed(waiter.done, undefined);
            }
          }
        }),
      ),
      Effect.forkScoped,
    );
    const waitFor = (predicate: (news: UpdateNews) => boolean) =>
      Effect.gen(function* () {
        if (Arr.some(said, predicate)) {
          return;
        }
        const done = yield* Deferred.make<void>();
        waiters.push({ predicate, done });
        yield* Deferred.await(done);
      });
    yield* during(waitFor);
    return said;
  });

const upstreamUpdater = (dir: string) => {
  const calls: Array<string> = [];
  const checked = { error: "", updateAvailable: true, version: "0.33.0" };
  const downloaded = { error: "" };
  const history: Array<{ message: string }> = [];
  const api: BundleUpdaterApi = {
    getLocalInfo: () =>
      Promise.resolve({ channel: "stable", hash: "old", baseUrl: "https://updates.example.com" }),
    appDataFolder: () => Promise.resolve(dir),
    checkForUpdate: () => {
      calls.push("check");
      return Promise.resolve(checked);
    },
    downloadUpdate: () => {
      calls.push("download");
      return Promise.resolve();
    },
    updateInfo: () => {
      calls.push("download status");
      return downloaded;
    },
    applyUpdate: () => {
      calls.push("apply");
      return Promise.resolve();
    },
    getStatusHistory: () => {
      calls.push("apply status");
      return history;
    },
  };
  return { api, calls, checked, downloaded, history };
};

test("the bundle updater adapter keeps SDK refusals and the latest apply message as string failures", () =>
  run((dir) =>
    Effect.gen(function* () {
      const sdk = upstreamUpdater(dir);
      const port = yield* bundleUpdater(sdk.api);
      expect(yield* port.channel).toBe("stable");
      expect(yield* port.hash).toBe("old");
      expect(yield* port.check).toEqual({ available: true, version: "0.33.0" });
      sdk.checked.error = "HTTP 503";
      expect(yield* port.check.pipe(Effect.flip)).toBe("HTTP 503");
      sdk.downloaded.error = "download refused";
      expect(yield* port.download.pipe(Effect.flip)).toBe("download refused");
      sdk.downloaded.error = "";
      yield* port.download;
      sdk.history.push({ message: "earlier" }, { message: "restart cancelled" });
      expect(yield* port.apply.pipe(Effect.flip)).toBe("restart cancelled");
      sdk.history.length = 0;
      expect(yield* port.apply.pipe(Effect.flip)).toBe("the updater did not install it");
      expect(sdk.calls).toEqual([
        "check",
        "check",
        "download",
        "download status",
        "download",
        "download status",
        "apply",
        "apply status",
        "apply",
        "apply status",
      ]);
    }),
  ));

test("the bundle updater adapter keeps rejected SDK operations in the port's string error channel", () =>
  run((dir) =>
    Effect.gen(function* () {
      const sdk = upstreamUpdater(dir);
      const port = yield* bundleUpdater({
        ...sdk.api,
        checkForUpdate: () => Promise.reject(new Error("check offline")),
        downloadUpdate: () => Promise.reject(new Error("download offline")),
        applyUpdate: () => Promise.reject(new Error("apply offline")),
      });
      expect(yield* port.check.pipe(Effect.flip)).toBe("Error: check offline");
      expect(yield* port.download.pipe(Effect.flip)).toBe("Error: download offline");
      expect(yield* port.apply.pipe(Effect.flip)).toBe("Error: apply offline");
      expect(sdk.calls).toEqual([]);
    }),
  ));

test("the bundle updater adapter validates JavaScript SDK fields before failing with them", () =>
  run((dir) =>
    Effect.gen(function* () {
      const sdk = upstreamUpdater(dir);
      const port = yield* bundleUpdater(sdk.api);
      Object.defineProperty(sdk.checked, "error", { value: 42 });
      expect(yield* port.check.pipe(Effect.flip)).toContain("string");
      Object.defineProperty(sdk.downloaded, "error", { value: false });
      expect(yield* port.download.pipe(Effect.flip)).toContain("string");
      const status = { message: "ready" };
      Object.defineProperty(status, "message", { value: 42 });
      sdk.history.push(status);
      expect(yield* port.apply.pipe(Effect.flip)).toContain("string");
    }),
  ));

test("a signed update is checked for at launch, said to be downloading, then to be ready, without being applied", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const { port, calls } = yield* fakeUpdater(dir, {
        signature: signRelease(TAR, key.privateKey),
      });
      const updates = yield* updatesOf(port, "0.32.0", key.publicKey);
      const said = yield* told(updates, updates.check);
      expect(said.at(-1)).toEqual({ _tag: "Ready", version: "0.33.0" });
      expect(said).toContainEqual({ _tag: "Downloading", version: "0.33.0" });
      expect(calls).toEqual([
        "check",
        "download",
        "signature stable-linux-x64-collie-desktop.tar.sig from 0.33.0",
      ]);
    }).pipe(Effect.scoped),
  );
});

test("on macOS the app's update archive is checked against its own applied tar's signature", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const { port, calls } = yield* fakeUpdater(dir, {
        signature: signRelease(TAR, key.privateKey),
        artifact: "stable-macos-arm64-collie-desktop.app.tar.zst",
      });
      const updates = yield* updatesOf(port, "0.32.0", key.publicKey);
      const said = yield* told(updates, updates.check);
      expect(said.at(-1)).toEqual({ _tag: "Ready", version: "0.33.0" });
      expect(calls).toContain(
        "signature stable-macos-arm64-collie-desktop.app.tar.sig from 0.33.0",
      );
    }).pipe(Effect.scoped),
  );
});

test("a check with nothing newer says this Desktop is up to date, and one that could not look says why", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const current = yield* fakeUpdater(dir, { signature: null, available: false });
      const latest = yield* updatesOf(current.port, "0.32.0", key.publicKey);
      expect(yield* latest.check).toEqual({ _tag: "UpToDate", version: "0.32.0" });
      expect(current.calls).not.toContain("download");

      const offline = yield* fakeUpdater(dir, { signature: null, failing: "HTTP 503" });
      const failed = yield* updatesOf(offline.port, "0.32.0", key.publicKey);
      expect(yield* failed.check).toEqual({ _tag: "Failed", reason: "HTTP 503" });
    }).pipe(Effect.scoped),
  );
});

test("a check asked for while one runs joins it rather than downloading twice", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const downloading = yield* Deferred.make<void>();
      const { port, calls } = yield* fakeUpdater(dir, {
        signature: signRelease(TAR, key.privateKey),
        downloading,
      });
      const updates = yield* updatesOf(port, "0.32.0", key.publicKey);
      const asked = yield* Effect.all([updates.check, updates.check], {
        concurrency: "unbounded",
      }).pipe(Effect.forkScoped);
      yield* Effect.suspend(() =>
        calls.includes("download") ? Effect.void : Effect.fail("not yet"),
      ).pipe(Effect.retry(Schedule.spaced("5 millis")));
      yield* Deferred.succeed(downloading, undefined);
      const [first, second] = yield* Fiber.join(asked);
      expect(first).toEqual({ _tag: "Ready", version: "0.33.0" });
      expect(second).toEqual(first);
      expect(Arr.filter(calls, (call) => call === "download")).toHaveLength(1);
      expect(Arr.filter(calls, (call) => call === "check")).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});

test("an update collie upgrade staged is said to be ready within a minute, without waiting for the next check", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const { port } = yield* fakeUpdater(dir, {
        signature: signRelease(TAR, key.privateKey),
        available: false,
        preparedAtStart: true,
      });
      const updates = yield* updatesOf(port, "0.32.0", key.publicKey);
      const started = yield* Clock.currentTimeMillis;
      const said = yield* toldUntil(updates, (waitFor) => waitFor((news) => news._tag === "Ready"));
      expect((yield* Clock.currentTimeMillis) - started).toBeLessThanOrEqual(2 * 60_000);
      expect(said.at(-1)).toEqual({ _tag: "Ready", version: "0.33.0" });
    }).pipe(Effect.scoped, (effect) => fastForward(effect, 10_000)),
  );
});

test("a ready update stays ready through a later check, even one that could not look", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const { port } = yield* fakeUpdater(dir, {
        signature: signRelease(TAR, key.privateKey),
        preparedAtStart: true,
        failing: "HTTP 503",
      });
      const updates = yield* updatesOf(port, "0.32.0", key.publicKey);
      expect(yield* updates.check).toEqual({ _tag: "Ready", version: "0.33.0" });
      const said = yield* told(updates, updates.check);
      expect(said).not.toContainEqual({ _tag: "Checking" });
      expect(said.at(-1)).toEqual({ _tag: "Ready", version: "0.33.0" });
    }).pipe(Effect.scoped),
  );
});

test("Desktop checks again every hour", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const { port, calls } = yield* fakeUpdater(dir, { signature: null, available: false });
      yield* updatesOf(port, "0.32.0", key.publicKey);
      yield* Effect.sleep("50 minutes");
      expect(Arr.filter(calls, (call) => call === "check")).toHaveLength(1);
      yield* Effect.sleep("20 minutes");
      expect(Arr.filter(calls, (call) => call === "check")).toHaveLength(2);
    }).pipe(Effect.scoped, (effect) => fastForward(effect, 60_000)),
  );
});

test("a tampered or unsigned update is refused, said so, and thrown away", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const tampered = yield* fakeUpdater(dir, {
        bytes: new TextEncoder().encode("something else"),
        signature: signRelease(TAR, key.privateKey),
      });
      const refused = yield* (yield* updatesOf(tampered.port, "0.32.0", key.publicKey)).check;
      expect(refused).toMatchObject({ _tag: "Refused", version: "0.33.0" });
      expect(refused?._tag === "Refused" && refused.reason).toContain("does not match");
      expect(tampered.calls).toContain("discard");

      const unsigned = yield* fakeUpdater(dir, { signature: null });
      const said = yield* (yield* updatesOf(unsigned.port, "0.32.0", key.publicKey)).check;
      expect(said?._tag === "Refused" && said.reason).toContain("unsigned");
      expect(unsigned.calls).not.toContain("apply");
    }).pipe(Effect.scoped),
  );
});

test("a Desktop run from a checkout never checks for an update, says so, and never applies one", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const { port, calls } = yield* fakeUpdater(dir, {
        channel: "dev",
        signature: signRelease(TAR, key.privateKey),
        preparedAtStart: true,
      });
      const updates = yield* updatesOf(port, "0.32.0", key.publicKey);
      const checked = yield* updates.check;
      expect(checked._tag).toBe("Never");
      expect(checked._tag === "Never" && checked.reason).toContain("checkout");
      yield* applyAtLaunch(port, key.publicKey);
      expect(yield* restartToUpdate(port, key.publicKey).pipe(Effect.flip)).toContain("checkout");
      expect(calls).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

test("Restart Desktop applies the update once its tar verifies again, and says why when the updater would not", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const good = yield* fakeUpdater(dir, {
        signature: signRelease(TAR, key.privateKey),
        preparedAtStart: true,
      });
      yield* restartToUpdate(good.port, key.publicKey);
      expect(good.calls.at(-1)).toBe("apply");

      const vetoed = yield* fakeUpdater(dir, {
        signature: signRelease(TAR, key.privateKey),
        preparedAtStart: true,
        applyRefused: "Update restart was cancelled by a before-quit handler",
      });
      expect(yield* restartToUpdate(vetoed.port, key.publicKey).pipe(Effect.flip)).toBe(
        "Update restart was cancelled by a before-quit handler",
      );
    }),
  );
});

test("an update readied before Desktop quit is applied as it launches, and only if it verifies", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const ready = yield* fakeUpdater(dir, {
        signature: signRelease(TAR, key.privateKey),
        preparedAtStart: true,
      });
      yield* applyAtLaunch(ready.port, key.publicKey);
      expect(ready.calls.at(-1)).toBe("apply");

      const tampered = yield* fakeUpdater(dir, {
        bytes: new TextEncoder().encode("something else"),
        signature: signRelease(TAR, key.privateKey),
        preparedAtStart: true,
      });
      yield* applyAtLaunch(tampered.port, key.publicKey);
      expect(tampered.calls).toContain("discard");
      expect(tampered.calls).not.toContain("apply");
    }),
  );
});

test("a checkout's update news is told once and stays open, as a released Desktop's does", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const { port } = yield* fakeUpdater(dir, {
        channel: "dev",
        signature: signRelease(TAR, key.privateKey),
        preparedAtStart: true,
      });
      const updates = yield* updatesOf(port, "0.32.0", key.publicKey);
      const told = yield* updates.news.pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.timeoutOption("200 millis"),
      );
      expect(told._tag).toBe("None");
      const first = yield* Stream.runHead(updates.news);
      expect(Option.map(first, ({ _tag }) => _tag)).toEqual(Option.some("Never"));
    }).pipe(Effect.scoped),
  );
});

test("a check missed while the computer slept runs within a minute of waking", () => {
  const key = pair();
  return run((dir) =>
    suspendable((sleep) =>
      Effect.gen(function* () {
        const { port, calls } = yield* fakeUpdater(dir, { signature: null, available: false });
        yield* updatesOf(port, "0.32.0", key.publicKey);
        yield* Effect.sleep("10 minutes");
        expect(checks(calls)).toHaveLength(1);
        sleep("8 hours");
        yield* Effect.sleep("2 minutes");
        expect(checks(calls)).toHaveLength(2);
        yield* Effect.sleep("30 minutes");
        expect(checks(calls)).toHaveLength(2);
      }).pipe(Effect.scoped),
    ),
  );
});

test("a release missed while offline is found within five minutes of the network coming back", () => {
  const key = pair();
  const feed: Feed = { version: "0.33.0", failing: "getaddrinfo ENOTFOUND github.com" };
  return run((dir) =>
    Effect.gen(function* () {
      const { port } = yield* fakeUpdater(dir, {
        signature: signRelease(TAR, key.privateKey),
        feed,
      });
      const updates = yield* updatesOf(port, "0.32.0", key.publicKey);
      const said = yield* toldUntil(updates, (waitFor) =>
        Effect.gen(function* () {
          yield* waitFor((news) => news._tag === "Failed");
          feed.failing = undefined;
          yield* waitFor((news) => news._tag === "Ready");
        }),
      );
      expect(said).toContainEqual({ _tag: "Failed", reason: "getaddrinfo ENOTFOUND github.com" });
      expect(said.at(-1)).toEqual({ _tag: "Ready", version: "0.33.0" });
    }).pipe(Effect.scoped, (effect) => fastForward(effect, 10_000)),
  );
});

test("a check that never answers is given up after two minutes and the next one still runs", () => {
  const key = pair();
  const feed: Feed = { version: "0.33.0", hangs: true };
  return run((dir) =>
    Effect.gen(function* () {
      const { port, calls } = yield* fakeUpdater(dir, {
        signature: signRelease(TAR, key.privateKey),
        feed,
      });
      const updates = yield* updatesOf(port, "0.32.0", key.publicKey);
      const said = yield* toldUntil(updates, (waitFor) =>
        Effect.gen(function* () {
          yield* waitFor((news) => news._tag === "Failed");
          feed.hangs = false;
          yield* waitFor((news) => news._tag === "Ready");
        }),
      );
      expect(
        Arr.some(said, (news) => news._tag === "Failed" && Str.includes("2 minutes")(news.reason)),
      ).toBe(true);
      expect(said.at(-1)).toEqual({ _tag: "Ready", version: "0.33.0" });
      expect(checks(calls).length).toBeGreaterThanOrEqual(2);
    }).pipe(Effect.scoped, (effect) => fastForward(effect, 10_000)),
  );
});

test("a download that never finishes is given up after thirty minutes", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const { port } = yield* fakeUpdater(dir, {
        signature: signRelease(TAR, key.privateKey),
        downloading: yield* Deferred.make<void>(),
      });
      const updates = yield* updatesOf(port, "0.32.0", key.publicKey);
      const news = yield* updates.check;
      expect(news._tag === "Failed" && news.reason).toContain("30 minutes");
    }).pipe(Effect.scoped, (effect) => fastForward(effect, 60_000)),
  );
});

test("a version refused for its signature is not downloaded again", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const { port, calls } = yield* fakeUpdater(dir, {
        bytes: new TextEncoder().encode("something else"),
        signature: signRelease(TAR, key.privateKey),
      });
      const updates = yield* updatesOf(port, "0.32.0", key.publicKey);
      const first = yield* updates.check;
      const again = yield* updates.check;
      expect(first).toMatchObject({ _tag: "Refused", version: "0.33.0" });
      expect(again).toEqual(first);
      expect(Arr.filter(calls, (call) => call === "download")).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});

test("a signature that cannot be fetched fails the check and keeps the download for the next", () => {
  const key = pair();
  return run((dir) =>
    Effect.gen(function* () {
      const offline = yield* fakeUpdater(dir, {
        signature: signRelease(TAR, key.privateKey),
        signatureFails: "the update download answered 503",
      });
      const updates = yield* updatesOf(offline.port, "0.32.0", key.publicKey);
      expect(yield* updates.check).toEqual({
        _tag: "Failed",
        reason: "the update download answered 503",
      });
      expect(offline.calls).not.toContain("discard");
      expect(yield* offline.port.prepared).not.toBeNull();
    }).pipe(Effect.scoped),
  );
});

test("a signature request that never answers fails the check and Restart, and the hourly check still runs", () => {
  const key = pair();
  const signature = { hangs: true };
  return run((dir) =>
    Effect.gen(function* () {
      const { port } = yield* fakeUpdater(dir, {
        signature: signRelease(TAR, key.privateKey),
        signatureHangs: signature,
      });
      const updates = yield* updatesOf(port, "0.32.0", key.publicKey);
      const first = yield* updates.check;
      expect(first._tag === "Failed" && first.reason).toContain("1 minute");
      expect(yield* restartToUpdate(port, key.publicKey).pipe(Effect.flip)).toContain("1 minute");
      expect(yield* port.prepared).not.toBeNull();
      signature.hangs = false;
      const said = yield* toldUntil(updates, (waitFor) => waitFor((news) => news._tag === "Ready"));
      expect(said.at(-1)).toEqual({ _tag: "Ready", version: "0.33.0" });
    }).pipe(Effect.scoped, (effect) => fastForward(effect, 10_000)),
  );
});

test("a ready update stays ready while a newer one downloads, then the newer one is ready", () => {
  const key = pair();
  const feed: Feed = { version: "0.33.0" };
  return run((dir) =>
    Effect.gen(function* () {
      const downloading = yield* Deferred.make<void>();
      yield* Deferred.succeed(downloading, undefined);
      const { port } = yield* fakeUpdater(dir, {
        signature: signRelease(TAR, key.privateKey),
        feed,
      });
      const updates = yield* updatesOf(port, "0.32.0", key.publicKey);
      expect(yield* updates.check).toEqual({ _tag: "Ready", version: "0.33.0" });
      feed.version = "0.34.0";
      const said = yield* told(updates, updates.check);
      expect(Arr.filter(said, (news) => news._tag !== "Ready")).toEqual([]);
      expect(said.at(-1)).toEqual({ _tag: "Ready", version: "0.34.0" });
    }).pipe(Effect.scoped),
  );
});
