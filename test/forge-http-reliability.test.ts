import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { FORGES } from "../src/forge/forge";
import { Asking, ForgeHttp, forgeHttpTest } from "../src/forge/http";
import type { Asked, ForgeLogin, Provider } from "../src/forge/http";
import { isString } from "../src/schema";
import { runEffect } from "./support/effect";
import { FORGE_HOST, PROJECT, fakeForge } from "./support/forge";
import type { ForgeModel } from "./support/forge";

const HEAD = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const MERGED = "9f8e7d6c5b4a9f8e7d6c5b4a9f8e7d6c5b4a9f8e";

const githubRef = () => ({ project: PROJECT.github, iid: "30" });

const queueing = () =>
  fakeForge("github", {
    installed: true,
    loggedIn: [FORGE_HOST.github],
    login: "me",
    mergeMethod: "SQUASH",
    mergeQueues: ["main"],
    mrs: [
      {
        project: PROJECT.github,
        iid: "30",
        title: "queued pr",
        state: "open",
        author: "me",
        sourceBranch: "feat/queue",
        targetBranch: "main",
        head: HEAD,
        mergedSha: MERGED,
        queued: HEAD,
      },
    ],
  } satisfies ForgeModel);

const dummyRun = () => Effect.succeed({ code: 0, stdout: "", stderr: "" });

describe("ForgeHttp concurrency and provider caching", () => {
  test("a concurrent 401 token refresh never blanks the auth header of an in-flight sibling request", () =>
    runEffect(
      Effect.gen(function* () {
        let tokenCalls = 0;
        let entered = 0;
        const bothEntered = yield* Deferred.make<void>();
        const refreshing = yield* Deferred.make<void>();
        const siblingSent = yield* Deferred.make<void>();

        const login: ForgeLogin = {
          forge: "github",
          host: "github.com",
          key: "github.com",
          display: "GitHub",
          cli: "gh",
          notReady: "not logged in",
          relogin: "gh auth login",
          expiry: () => Effect.succeed(null),
          token: () =>
            Effect.gen(function* () {
              tokenCalls += 1;
              if (tokenCalls === 1) {
                return "token-1";
              }
              yield* Deferred.succeed(refreshing, undefined);
              yield* Deferred.await(siblingSent);
              return "token-2";
            }),
          refresh: () => Effect.succeed(false),
        };

        const recorded: Array<{ readonly path: string; readonly auth: string | null }> = [];
        const layer = forgeHttpTest(dummyRun, (input, init) => {
          const path = new URL(input).pathname;
          const auth = new Headers(init?.headers).get("authorization");
          recorded.push({ path, auth });
          if (path === "/a") {
            if (auth === "Bearer token-1") {
              return Promise.resolve(
                new Response('{"message":"Bad credentials"}', {
                  status: 401,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            if (auth === "Bearer token-2") {
              return Promise.resolve(
                new Response('{"from":"a"}', {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
          }
          if (path === "/b") {
            Deferred.doneUnsafe(siblingSent, Exit.void);
            if (auth === "Bearer token-1") {
              return Promise.resolve(
                new Response('{"from":"b"}', {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
          }
          return Promise.resolve(
            new Response('{"message":"Unauthorized"}', {
              status: 401,
              headers: { "content-type": "application/json" },
            }),
          );
        });

        const { a, b } = yield* Effect.gen(function* () {
          const http = yield* ForgeHttp;
          const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
          const [a, b] = yield* Effect.all(
            [
              http.ask(login, "/w", (provider, signal) => {
                entered += 1;
                if (entered === 2) {
                  Deferred.doneUnsafe(bothEntered, Exit.void);
                }
                return runPromise(Deferred.await(bothEntered))
                  .then(() => provider.request<{ from: string }>("GET", "/a", { signal }))
                  .then((answer) => answer.data);
              }),
              http.ask(login, "/w", (provider, signal) => {
                entered += 1;
                if (entered === 2) {
                  Deferred.doneUnsafe(bothEntered, Exit.void);
                }
                return runPromise(Deferred.await(bothEntered))
                  .then(() => runPromise(Deferred.await(refreshing)))
                  .then(() => provider.request<{ from: string }>("GET", "/b", { signal }))
                  .then((answer) => answer.data);
              }),
            ],
            { concurrency: "unbounded" },
          );
          return { a, b };
        }).pipe(Effect.provide(layer));

        expect(a).toEqual({ ok: true, value: { from: "a" } });
        expect(b).toEqual({ ok: true, value: { from: "b" } });
        const bRequests = Arr.filter(recorded, (one) => one.path === "/b");
        expect(bRequests).toEqual([{ path: "/b", auth: "Bearer token-1" }]);
        expect(
          Arr.every(recorded, (one) => one.auth !== null && Str.trim(one.auth) !== "Bearer"),
        ).toBe(true);
      }),
    ));

  test("repeated requests with Asking in context reuse the underlying provider and isolate spend counts", () => {
    const login: ForgeLogin = {
      forge: "github",
      host: "github.com",
      key: "github.com",
      display: "GitHub",
      cli: "gh",
      notReady: "not logged in",
      relogin: "gh auth login",
      expiry: () => Effect.succeed(null),
      token: () => Effect.succeed("token-1"),
      refresh: () => Effect.succeed(false),
    };

    const layer = forgeHttpTest(dummyRun, (input) => {
      const path = new URL(input).pathname;
      if (path === "/limited") {
        return Promise.resolve(
          new Response('{"message":"API rate limit exceeded"}', {
            status: 403,
            headers: {
              "content-type": "application/json",
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "0",
            },
          }),
        );
      }
      return Promise.resolve(
        new Response('{"ok":true}', {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });

    return runEffect(
      Effect.gen(function* () {
        const http = yield* ForgeHttp;
        const providers: Array<Provider> = [];
        const first: Asked = { attempts: 0, limited: 0 };
        const second: Asked = { attempts: 0, limited: 0 };

        const [one, two, three] = yield* Effect.all(
          [
            http
              .ask(login, "/w", (provider, signal) => {
                providers.push(provider);
                return provider.request("GET", "/ok", { signal }).then((answer) => answer.data);
              })
              .pipe(Effect.provideService(Asking, first)),
            http
              .ask(login, "/w", (provider, signal) => {
                providers.push(provider);
                return provider
                  .request("GET", "/limited", { signal })
                  .then((answer) => answer.data);
              })
              .pipe(Effect.provideService(Asking, second)),
            http.ask(login, "/w", (provider, signal) => {
              providers.push(provider);
              return provider.request("GET", "/ok", { signal }).then((answer) => answer.data);
            }),
          ],
          { concurrency: "unbounded" },
        );

        expect(one.ok).toBe(true);
        expect(two.ok).toBe(false);
        expect(three.ok).toBe(true);
        expect(providers).toHaveLength(3);
        expect(providers[0]).toBe(providers[1]);
        expect(providers[1]).toBe(providers[2]);
        expect(first).toEqual({ attempts: 1, limited: 0 });
        expect(second).toEqual({ attempts: 1, limited: 1 });
      }).pipe(Effect.provide(layer)),
    );
  });
});

describe("GitHub mergeQueued bounded termination", () => {
  test("returns Transient with the preserved DEQUEUE error when dequeue fails persistently after the 2-hour deadline", () => {
    const fake = queueing();
    const http = forgeHttpTest(fake.run, (input, init) => {
      const body = isString(init?.body) ? init.body : "";
      if (pipe(body, Str.includes("dequeuePullRequest"))) {
        return Promise.resolve(
          new Response('{"message":"merge queue backend unavailable"}', {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return fake.fetch(input, init);
    });

    return runEffect(
      Effect.gen(function* () {
        const merging = yield* Effect.forkChild(
          FORGES.github.merge(githubRef(), HEAD, "/w", fake.run).pipe(Effect.provide(http)),
        );
        yield* TestClock.adjust("2 hours");
        yield* Effect.yieldNow;
        let polls = 0;
        while (merging.pollUnsafe() === undefined && polls < 30) {
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
          polls += 1;
        }
        expect(merging.pollUnsafe()).toBeDefined();
        const answer = yield* Fiber.join(merging);
        expect(answer._tag).toBe("Transient");
        if (answer._tag === "Transient") {
          expect(answer.reason).toContain("merge queue backend unavailable");
        }
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  test("returns Transient with the preserved read error when readMergedPull fails persistently", () => {
    const fake = queueing();
    let mergedPullReads = 0;
    const http = forgeHttpTest(fake.run, (input, init) => {
      const body = isString(init?.body) ? init.body : "";
      if (pipe(body, Str.includes("REMOVED_FROM_MERGE_QUEUE_EVENT"))) {
        mergedPullReads += 1;
        if (mergedPullReads > 1) {
          return Promise.resolve(
            new Response('{"message":"upstream gateway timeout"}', {
              status: 502,
              headers: { "content-type": "application/json" },
            }),
          );
        }
      }
      return fake.fetch(input, init);
    });

    return runEffect(
      Effect.gen(function* () {
        const merging = yield* Effect.forkChild(
          FORGES.github.merge(githubRef(), HEAD, "/w", fake.run).pipe(Effect.provide(http)),
        );
        let polls = 0;
        while (merging.pollUnsafe() === undefined && polls < 30) {
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
          polls += 1;
        }
        expect(merging.pollUnsafe()).toBeDefined();
        const answer = yield* Fiber.join(merging);
        expect(answer._tag).toBe("Transient");
        if (answer._tag === "Transient") {
          expect(answer.reason).toContain("upstream gateway timeout");
        }
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });
});
