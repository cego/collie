import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { describe, expect, test } from "bun:test";
import { Effect, Option, Schema } from "effect";
import { FORGES } from "../src/forge/forge";
import { forgeHttpTest } from "../src/forge/http";
import { isString } from "../src/schema";
import { runEffect } from "./support/effect";
import { PROJECT } from "./support/forge";

const TARGET_SHA = "1111111111111111111111111111111111111111";
const OTHER_SHA = "2222222222222222222222222222222222222222";
const UNDEPLOYED_SHA = "3333333333333333333333333333333333333333";

const githubRef = () => ({ project: PROJECT.github, iid: "42" });
const gitlabRef = () => ({ project: PROJECT.gitlab, iid: "42" });

const okRun = (stdout: string) => () => Effect.succeed({ code: 0, stdout, stderr: "" });

const decodeGraphqlBody = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      query: Schema.optionalKey(Schema.String),
      variables: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    }),
  ),
);

const jsonResponse = (body: Schema.Json, status = 200) =>
  Promise.resolve(Response.json(body, { status }));

function graphqlNodeCount(query: string) {
  const stack: Array<number> = [1];
  let total = 0;
  let pendingLimit: number | null = null;
  const token = /\b(?:first|last)\s*:\s*(\d+)|[{}]/g;
  let match: RegExpExecArray | null;
  while ((match = token.exec(query)) !== null) {
    if (match[1] !== undefined) {
      pendingLimit = Number(match[1]);
    } else if (match[0] === "{") {
      const parent = stack.at(-1) ?? 1;
      if (pendingLimit !== null) {
        const nodes = parent * pendingLimit;
        total += nodes;
        stack.push(nodes);
        pendingLimit = null;
      } else {
        stack.push(parent);
      }
    } else if (match[0] === "}") {
      if (stack.length > 1) {
        stack.pop();
      }
      pendingLimit = null;
    }
  }
  return total;
}

const samplePull = (
  rollupNodes: ReadonlyArray<Schema.Json>,
  hasNextPage = false,
  endCursor: string | null = null,
) => ({
  title: "Harden forge polling",
  state: "OPEN",
  isDraft: false,
  author: { login: "alice" },
  assignees: { nodes: [{ login: "bob" }] },
  headRefName: "feat/forge-hardening",
  isCrossRepository: false,
  baseRefName: "main",
  headRefOid: TARGET_SHA,
  mergeCommit: null,
  mergedAt: null,
  mergedBy: null,
  reviewDecision: "REVIEW_REQUIRED",
  comments: {
    totalCount: 1,
    nodes: [{ databaseId: 101, body: "General comment" }],
  },
  reviews: {
    totalCount: 1,
    nodes: [{ databaseId: 201, body: "Please check pagination" }],
  },
  reviewThreads: {
    nodes: [
      {
        isResolved: false,
        comments: {
          totalCount: 2,
          nodes: [
            { databaseId: 301, body: "Unresolved thread root" },
            { databaseId: 302, body: "Follow-up reply" },
          ],
        },
      },
      {
        isResolved: true,
        comments: {
          totalCount: 1,
          nodes: [{ databaseId: 303, body: "Resolved thread root" }],
        },
      },
    ],
  },
  updatedAt: "2026-12-18T08:00:00Z",
  url: `https://${PROJECT.github}/pull/42`,
  autoMergeRequest: null,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  commits: {
    nodes: [
      {
        commit: {
          statusCheckRollup: {
            contexts: {
              nodes: rollupNodes,
              pageInfo: { hasNextPage, endCursor },
            },
          },
        },
      },
    ],
  },
});

describe("GitHub PANEL GraphQL quota and rollup pagination", () => {
  test("PANEL poll avoids the 10,000-node nested reviewThreads/comments multiplier while preserving PR details and threads", () => {
    const queries: Array<string> = [];
    const http = forgeHttpTest(okRun("gh-token\n"), (_input, init) => {
      const parsed = Option.getOrUndefined(
        decodeGraphqlBody(isString(init?.body) ? init.body : "{}"),
      );
      queries.push(parsed?.query ?? "");
      return jsonResponse({
        data: {
          repository: {
            pullRequest: samplePull([
              {
                __typename: "CheckRun",
                name: "test",
                detailsUrl: "https://github.com/owner/repo/actions/runs/1",
                status: "COMPLETED",
                conclusion: "SUCCESS",
              },
            ]),
          },
        },
      });
    });

    return runEffect(
      Effect.gen(function* () {
        const panel = yield* FORGES.github.details(githubRef(), "/w", okRun("gh-token\n"));
        expect(panel._tag).toBe("Details");
        if (panel._tag === "Details") {
          expect(panel.title).toBe("Harden forge polling");
          expect(panel.author).toBe("alice");
          expect(panel.assignees).toEqual(["bob"]);
          expect(panel.unresolved).toBe(true);
          expect(panel.notes).toBe(5);
          expect(panel.checks).toEqual({
            state: "passed",
            url: "https://github.com/owner/repo/actions/runs/1",
          });
          expect(panel.comments).toEqual([
            { id: "101", body: "General comment" },
            { id: "301", body: "Unresolved thread root" },
            { id: "302", body: "Follow-up reply" },
            { id: "303", body: "Resolved thread root" },
            { id: "201", body: "Please check pagination" },
          ]);
        }

        expect(queries).toHaveLength(1);
        const query = queries[0] ?? "";
        expect(graphqlNodeCount(query)).toBeLessThan(1000);
        expect(query).toMatch(/assignees\s*\(\s*first\s*:\s*100\s*\)/);
        expect(query).toMatch(/comments\s*\(\s*last\s*:\s*100\s*\)/);
        expect(query).toMatch(/reviews\s*\(\s*last\s*:\s*100\s*\)/);
        expect(query).toMatch(/reviewThreads\s*\(\s*last\s*:\s*100\s*\)/);
      }).pipe(Effect.provide(http)),
    );
  });

  test("statusCheckRollup pagination fetches page 2+ with a lightweight rollup-only query", () => {
    const calls: Array<{
      readonly query: string;
      readonly variables: Record<string, Schema.Json>;
    }> = [];
    const http = forgeHttpTest(okRun("gh-token\n"), (_input, init) => {
      const parsed = Option.getOrUndefined(
        decodeGraphqlBody(isString(init?.body) ? init.body : "{}"),
      );
      const query = parsed?.query ?? "";
      const variables = parsed?.variables ?? {};
      calls.push({ query, variables });

      const after = variables.after ?? null;
      if (after === null) {
        return jsonResponse({
          data: {
            repository: {
              pullRequest: samplePull(
                [
                  {
                    __typename: "CheckRun",
                    name: "build",
                    detailsUrl: "https://github.com/owner/repo/actions/runs/1",
                    status: "COMPLETED",
                    conclusion: "SUCCESS",
                  },
                ],
                true,
                "cursor-1",
              ),
            },
          },
        });
      }
      if (after === "cursor-1") {
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          contexts: {
                            nodes: [
                              {
                                __typename: "CheckRun",
                                name: "lint",
                                detailsUrl: "https://github.com/owner/repo/actions/runs/2",
                                status: "COMPLETED",
                                conclusion: "SUCCESS",
                              },
                            ],
                            pageInfo: { hasNextPage: true, endCursor: "cursor-2" },
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        });
      }
      return jsonResponse({
        data: {
          repository: {
            pullRequest: {
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          nodes: [
                            {
                              __typename: "CheckRun",
                              name: "unit-tests",
                              detailsUrl: "https://github.com/owner/repo/actions/runs/3",
                              status: "COMPLETED",
                              conclusion: "FAILURE",
                            },
                          ],
                          pageInfo: { hasNextPage: false, endCursor: null },
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      });
    });

    return runEffect(
      Effect.gen(function* () {
        const panel = yield* FORGES.github.details(githubRef(), "/w", okRun("gh-token\n"));
        expect(panel._tag).toBe("Details");
        if (panel._tag === "Details") {
          expect(panel.title).toBe("Harden forge polling");
          expect(panel.checks).toEqual({
            state: "failed",
            name: "unit-tests",
            url: "https://github.com/owner/repo/actions/runs/3",
          });
        }

        expect(calls).toHaveLength(3);
        expect(calls[1]?.variables.after).toBe("cursor-1");
        expect(calls[2]?.variables.after).toBe("cursor-2");
        for (const followUp of [calls[1], calls[2]]) {
          const q = followUp?.query ?? "";
          expect(q).toContain("statusCheckRollup");
          expect(q).toContain("contexts");
          expect(q).not.toContain("reviewThreads");
          expect(q).not.toContain("reviews(");
          expect(q).not.toContain("comments(");
          expect(q).not.toContain("assignees");
          expect(q).not.toContain("title");
          expect(graphqlNodeCount(q)).toBeLessThanOrEqual(110);
        }
      }).pipe(Effect.provide(http)),
    );
  });
});

describe("GitHub bounded newest-first deployment pagination", () => {
  test("stagingEnvironments stops fetching pages as soon as all required environments match", () => {
    const pagesFetched = new Map<string, Array<number>>();
    const totalPages = 15;
    const perPage = 100;

    const http = forgeHttpTest(okRun("gh-token\n"), (input) => {
      const url = new URL(input);
      if (pipe(url.pathname, Str.endsWith("/environments"))) {
        return jsonResponse({
          environments: [{ name: "staging-a" }, { name: "staging-b" }],
        });
      }
      if (pipe(url.pathname, Str.endsWith("/deployments"))) {
        const env = url.searchParams.get("environment") ?? "";
        const page = Number(url.searchParams.get("page") ?? "1");
        const seen = pagesFetched.get(env) ?? [];
        seen.push(page);
        pagesFetched.set(env, seen);
        if (page > totalPages) {
          return jsonResponse([]);
        }
        return jsonResponse(
          Array.from({ length: perPage }, (_, idx) => ({
            id: (page - 1) * perPage + idx + 1,
            sha: page === 1 && idx === 0 ? TARGET_SHA : OTHER_SHA,
            environment: env,
            production_environment: false,
          })),
        );
      }
      if (pipe(url.pathname, Str.endsWith("/statuses"))) {
        return jsonResponse([
          {
            state: "success",
            environment_url: "https://staging.example.com",
            log_url: "",
          },
        ]);
      }
      return jsonResponse({}, 404);
    });

    return runEffect(
      Effect.gen(function* () {
        const read = yield* FORGES.github.stagingEnvironments(
          githubRef(),
          TARGET_SHA,
          "/w",
          okRun("gh-token\n"),
        );
        expect(read).toEqual({
          ok: true,
          environments: [
            {
              name: "staging-a",
              live: TARGET_SHA,
              hasCommit: true,
              url: "https://staging.example.com",
            },
            {
              name: "staging-b",
              live: TARGET_SHA,
              hasCommit: true,
              url: "https://staging.example.com",
            },
          ],
        });
        expect(pagesFetched.get("staging-a")).toEqual([1]);
        expect(pagesFetched.get("staging-b")).toEqual([1]);
      }).pipe(Effect.provide(http)),
    );
  });

  test("stagingEnvironments halts at the 10-page cap when an environment has no matching deployment across >10 pages", () => {
    const pagesFetched: Array<number> = [];
    const totalPages = 15;
    const perPage = 100;

    const http = forgeHttpTest(okRun("gh-token\n"), (input) => {
      const url = new URL(input);
      if (pipe(url.pathname, Str.endsWith("/environments"))) {
        return jsonResponse({
          environments: [{ name: "staging-a" }],
        });
      }
      if (pipe(url.pathname, Str.endsWith("/deployments"))) {
        const page = Number(url.searchParams.get("page") ?? "1");
        pagesFetched.push(page);
        if (page > totalPages) {
          return jsonResponse([]);
        }
        return jsonResponse(
          Array.from({ length: perPage }, (_, idx) => ({
            id: (page - 1) * perPage + idx + 1,
            sha: OTHER_SHA,
            environment: "staging-a",
            production_environment: false,
          })),
        );
      }
      if (pipe(url.pathname, Str.endsWith("/statuses"))) {
        return jsonResponse([
          {
            state: "success",
            environment_url: "https://staging.example.com",
            log_url: "",
          },
        ]);
      }
      return jsonResponse({}, 404);
    });

    return runEffect(
      Effect.gen(function* () {
        const read = yield* FORGES.github.stagingEnvironments(
          githubRef(),
          UNDEPLOYED_SHA,
          "/w",
          okRun("gh-token\n"),
        );
        expect(read).toEqual({
          ok: true,
          environments: [
            {
              name: "staging-a",
              live: OTHER_SHA,
              hasCommit: false,
              url: "https://staging.example.com",
            },
          ],
        });
        expect(pagesFetched).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      }).pipe(Effect.provide(http)),
    );
  });

  test("deployed stops on page 1 when a matching successful deployment is found and caps at 10 pages when none match", () => {
    const pagesWhenFound: Array<number> = [];
    const foundHttp = forgeHttpTest(okRun("gh-token\n"), (input) => {
      const url = new URL(input);
      if (pipe(url.pathname, Str.endsWith("/deployments"))) {
        const page = Number(url.searchParams.get("page") ?? "1");
        pagesWhenFound.push(page);
        if (page > 15) {
          return jsonResponse([]);
        }
        return jsonResponse(
          Array.from({ length: 100 }, (_, idx) => ({
            id: (page - 1) * 100 + idx + 1,
            sha: page === 1 && idx === 0 ? TARGET_SHA : OTHER_SHA,
            environment: "production",
            production_environment: true,
          })),
        );
      }
      if (pipe(url.pathname, Str.endsWith("/statuses"))) {
        return jsonResponse([{ state: "success" }]);
      }
      return jsonResponse({}, 404);
    });

    const pagesWhenMissing: Array<number> = [];
    const missingHttp = forgeHttpTest(okRun("gh-token\n"), (input) => {
      const url = new URL(input);
      if (pipe(url.pathname, Str.endsWith("/deployments"))) {
        const page = Number(url.searchParams.get("page") ?? "1");
        pagesWhenMissing.push(page);
        if (page > 15) {
          return jsonResponse([]);
        }
        return jsonResponse(
          Array.from({ length: 100 }, (_, idx) => ({
            id: (page - 1) * 100 + idx + 1,
            sha: OTHER_SHA,
            environment: "preview",
            production_environment: false,
          })),
        );
      }
      return jsonResponse({}, 404);
    });

    return runEffect(
      Effect.gen(function* () {
        const found = yield* FORGES.github
          .deployed(githubRef(), "production", "/w", okRun("gh-token\n"))
          .pipe(Effect.provide(foundHttp));
        expect(found).toEqual({ ok: true, sha: TARGET_SHA });
        expect(pagesWhenFound).toEqual([1]);

        const missing = yield* FORGES.github
          .deployed(githubRef(), "production", "/w", okRun("gh-token\n"))
          .pipe(Effect.provide(missingHttp));
        expect(missing).toEqual({ ok: true, sha: null });
        expect(pagesWhenMissing).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      }),
    );
  });

  test("liveTier, deployed, and productionWait find production per environment even behind >1,000 newer preview deployments", () => {
    const prodId = 999_999;
    const http = forgeHttpTest(okRun("gh-token\n"), (input) => {
      const url = new URL(input);
      if (pipe(url.pathname, Str.endsWith("/environments"))) {
        return jsonResponse({
          environments: [{ name: "preview" }, { name: "production" }],
        });
      }
      if (pipe(url.pathname, Str.endsWith("/deployments"))) {
        const env = url.searchParams.get("environment");
        const page = Number(url.searchParams.get("page") ?? "1");
        if (env === "production") {
          return jsonResponse(
            page === 1
              ? [
                  {
                    id: prodId,
                    sha: TARGET_SHA,
                    environment: "production",
                    production_environment: true,
                  },
                ]
              : [],
          );
        }
        if (page <= 12) {
          return jsonResponse(
            Array.from({ length: 100 }, (_, idx) => ({
              id: (page - 1) * 100 + idx + 1,
              sha: OTHER_SHA,
              environment: "preview",
              production_environment: false,
            })),
          );
        }
        if (page === 13 && env === null) {
          return jsonResponse([
            {
              id: prodId,
              sha: TARGET_SHA,
              environment: "production",
              production_environment: true,
            },
          ]);
        }
        return jsonResponse([]);
      }
      if (pipe(url.pathname, Str.endsWith("/statuses"))) {
        return jsonResponse([{ state: "success" }]);
      }
      return jsonResponse({}, 404);
    });

    return runEffect(
      Effect.gen(function* () {
        expect(
          yield* FORGES.github.liveTier(githubRef(), TARGET_SHA, "/w", okRun("gh-token\n")),
        ).toBe("production");
        expect(
          yield* FORGES.github.deployed(githubRef(), "production", "/w", okRun("gh-token\n")),
        ).toEqual({ ok: true, sha: TARGET_SHA });
        expect(
          yield* FORGES.github.productionWait(githubRef(), TARGET_SHA, "/w", okRun("gh-token\n")),
        ).toBe("carries");
      }).pipe(Effect.provide(http)),
    );
  });

  test("deployed and liveTier still see newer custom-named production_environment:true and unlisted deployments when a tier-named environment exists", () => {
    const http = forgeHttpTest(okRun("gh-token\n"), (input) => {
      const url = new URL(input);
      if (pipe(url.pathname, Str.endsWith("/environments"))) {
        return jsonResponse({
          environments: [{ name: "production" }],
        });
      }
      if (pipe(url.pathname, Str.endsWith("/deployments"))) {
        const env = url.searchParams.get("environment");
        const page = Number(url.searchParams.get("page") ?? "1");
        if (page > 1) {
          return jsonResponse([]);
        }
        if (env === "production") {
          return jsonResponse([
            {
              id: 10,
              sha: OTHER_SHA,
              environment: "production",
              production_environment: true,
            },
          ]);
        }
        return jsonResponse([
          {
            id: 20,
            sha: TARGET_SHA,
            environment: "customer-live",
            production_environment: true,
          },
          {
            id: 10,
            sha: OTHER_SHA,
            environment: "production",
            production_environment: true,
          },
        ]);
      }
      if (pipe(url.pathname, Str.endsWith("/statuses"))) {
        return jsonResponse([{ state: "success" }]);
      }
      if (pipe(url.pathname, Str.includes("/compare/"))) {
        return jsonResponse({ status: "behind" });
      }
      return jsonResponse({}, 404);
    });

    return runEffect(
      Effect.gen(function* () {
        expect(
          yield* FORGES.github.deployed(githubRef(), "production", "/w", okRun("gh-token\n")),
        ).toEqual({ ok: true, sha: TARGET_SHA });
        expect(
          yield* FORGES.github.liveTier(githubRef(), TARGET_SHA, "/w", okRun("gh-token\n")),
        ).toBe("production");
      }).pipe(Effect.provide(http)),
    );
  });

  test("productionWait and liveTier stop early when a preview environment is listed and every production environment matches on page 1", () => {
    const runScenario = (failPerEnv: boolean) => {
      const envPages = new Map<string, Array<number>>();
      const globalPages: Array<number> = [];
      const http = forgeHttpTest(okRun("gh-token\n"), (input) => {
        const url = new URL(input);
        if (pipe(url.pathname, Str.endsWith("/environments"))) {
          return jsonResponse({
            environments: [{ name: "preview" }, { name: "production" }],
          });
        }
        if (pipe(url.pathname, Str.endsWith("/deployments"))) {
          const env = url.searchParams.get("environment");
          const page = Number(url.searchParams.get("page") ?? "1");
          if (env !== null) {
            const seen = envPages.get(env) ?? [];
            seen.push(page);
            envPages.set(env, seen);
            if (failPerEnv) {
              return jsonResponse({ message: "server error" }, 500);
            }
            return jsonResponse(
              page <= 15
                ? Array.from({ length: 100 }, (_, idx) => ({
                    id: (page - 1) * 100 + idx + 1,
                    sha: OTHER_SHA,
                    environment: env,
                    production_environment: env === "production",
                  }))
                : [],
            );
          }
          globalPages.push(page);
          if (page > 15) {
            return jsonResponse([]);
          }
          return jsonResponse(
            Array.from({ length: 100 }, (_, idx) => ({
              id: 10_000 + (page - 1) * 100 + idx + 1,
              sha: OTHER_SHA,
              environment: page === 1 && idx === 0 ? "production" : "preview",
              production_environment: page === 1 && idx === 0,
            })),
          );
        }
        if (pipe(url.pathname, Str.endsWith("/statuses"))) {
          return jsonResponse([{ state: "success" }]);
        }
        if (pipe(url.pathname, Str.includes("/compare/"))) {
          return jsonResponse({ status: "behind" });
        }
        return jsonResponse({}, 404);
      });
      return { http, envPages, globalPages };
    };

    return runEffect(
      Effect.gen(function* () {
        const direct = runScenario(false);
        expect(
          yield* FORGES.github
            .productionWait(githubRef(), UNDEPLOYED_SHA, "/w", okRun("gh-token\n"))
            .pipe(Effect.provide(direct.http)),
        ).toBe("listed");
        expect(direct.envPages.get("production")).toEqual([1]);
        expect(direct.globalPages).toEqual([1]);

        const fallback = runScenario(true);
        expect(
          yield* FORGES.github
            .productionWait(githubRef(), UNDEPLOYED_SHA, "/w", okRun("gh-token\n"))
            .pipe(Effect.provide(fallback.http)),
        ).toBe("listed");
        expect(fallback.envPages.get("production")).toEqual([1]);
        expect(fallback.globalPages).toEqual([1]);

        const live = runScenario(false);
        expect(
          yield* FORGES.github
            .liveTier(githubRef(), UNDEPLOYED_SHA, "/w", okRun("gh-token\n"))
            .pipe(Effect.provide(live.http)),
        ).toBe(null);
        expect(live.envPages.get("production")).toEqual([1]);
        expect(live.globalPages).toEqual([1]);
      }),
    );
  });

  test("productionWait and liveTier still find listed custom-named production_environment:true environments alongside tier-named and preview environments", () => {
    const customDeployment = {
      id: 900,
      sha: TARGET_SHA,
      environment: "customer-live",
      production_environment: true,
    };
    const previewPage = (page: number) =>
      Array.from({ length: 100 }, (_, idx) => ({
        id: 10_000 - page * 100 - idx,
        sha: OTHER_SHA,
        environment: "preview",
        production_environment: false,
      }));
    const makeHttp = (globalPage: (page: number) => ReadonlyArray<Schema.Json>) =>
      forgeHttpTest(okRun("gh-token\n"), (input) => {
        const url = new URL(input);
        if (pipe(url.pathname, Str.endsWith("/environments"))) {
          return jsonResponse({
            environments: [{ name: "production" }, { name: "customer-live" }, { name: "preview" }],
          });
        }
        if (pipe(url.pathname, Str.endsWith("/deployments"))) {
          const env = url.searchParams.get("environment");
          const page = Number(url.searchParams.get("page") ?? "1");
          if (env === "production") {
            return jsonResponse(
              page === 1
                ? [
                    {
                      id: 5,
                      sha: OTHER_SHA,
                      environment: "production",
                      production_environment: true,
                    },
                  ]
                : [],
            );
          }
          if (env === "customer-live") {
            return jsonResponse(page === 1 ? [customDeployment] : []);
          }
          if (env !== null) {
            return jsonResponse([]);
          }
          return jsonResponse([...globalPage(page)]);
        }
        if (pipe(url.pathname, Str.endsWith("/statuses"))) {
          return jsonResponse([{ state: "success" }]);
        }
        if (pipe(url.pathname, Str.includes("/compare/"))) {
          return jsonResponse({ status: "behind" });
        }
        return jsonResponse({}, 404);
      });

    return runEffect(
      Effect.gen(function* () {
        expect(
          yield* FORGES.github
            .productionWait(githubRef(), TARGET_SHA, "/w", okRun("gh-token\n"))
            .pipe(Effect.provide(makeHttp((page) => (page === 1 ? [customDeployment] : [])))),
        ).toBe("carries");

        expect(
          yield* FORGES.github
            .liveTier(githubRef(), TARGET_SHA, "/w", okRun("gh-token\n"))
            .pipe(
              Effect.provide(
                makeHttp((page) =>
                  page === 1 ? previewPage(1) : page === 2 ? [customDeployment] : [],
                ),
              ),
            ),
        ).toBe("production");
      }),
    );
  });

  test("productionWait and liveTier stop early when idle or stale non-production environments are listed alongside production", () => {
    const runScenario = () => {
      const envPages = new Map<string, Array<number>>();
      const globalPages: Array<number> = [];
      const http = forgeHttpTest(okRun("gh-token\n"), (input) => {
        const url = new URL(input);
        if (pipe(url.pathname, Str.endsWith("/environments"))) {
          return jsonResponse({
            environments: [
              { name: "production" },
              { name: "preview" },
              { name: "github-pages" },
              { name: "docs" },
            ],
          });
        }
        if (pipe(url.pathname, Str.endsWith("/deployments"))) {
          const env = url.searchParams.get("environment");
          const page = Number(url.searchParams.get("page") ?? "1");
          if (env !== null) {
            const seen = envPages.get(env) ?? [];
            seen.push(page);
            envPages.set(env, seen);
            if (env === "production") {
              return jsonResponse(
                page === 1
                  ? [
                      {
                        id: 5,
                        sha: OTHER_SHA,
                        environment: "production",
                        production_environment: true,
                      },
                    ]
                  : [],
              );
            }
            if (env === "docs") {
              return jsonResponse(
                page === 1
                  ? [
                      {
                        id: 3,
                        sha: OTHER_SHA,
                        environment: "docs",
                        production_environment: false,
                      },
                    ]
                  : [],
              );
            }
            return jsonResponse([]);
          }
          globalPages.push(page);
          if (page > 15) {
            return jsonResponse([]);
          }
          return jsonResponse(
            Array.from({ length: 100 }, (_, idx) => ({
              id: 10_000 + (page - 1) * 100 + idx + 1,
              sha: OTHER_SHA,
              environment: page === 1 && idx === 0 ? "production" : "preview",
              production_environment: page === 1 && idx === 0,
            })),
          );
        }
        if (pipe(url.pathname, Str.endsWith("/statuses"))) {
          return jsonResponse([{ state: "success" }]);
        }
        if (pipe(url.pathname, Str.includes("/compare/"))) {
          return jsonResponse({ status: "behind" });
        }
        return jsonResponse({}, 404);
      });
      return { http, envPages, globalPages };
    };

    return runEffect(
      Effect.gen(function* () {
        const wait = runScenario();
        expect(
          yield* FORGES.github
            .productionWait(githubRef(), UNDEPLOYED_SHA, "/w", okRun("gh-token\n"))
            .pipe(Effect.provide(wait.http)),
        ).toBe("listed");
        expect(wait.globalPages).toEqual([1]);
        expect(wait.envPages.get("github-pages")).toEqual([1]);
        expect(wait.envPages.get("docs")).toEqual([1]);
        expect(wait.envPages.get("preview")).toBeUndefined();

        const live = runScenario();
        expect(
          yield* FORGES.github
            .liveTier(githubRef(), UNDEPLOYED_SHA, "/w", okRun("gh-token\n"))
            .pipe(Effect.provide(live.http)),
        ).toBe(null);
        expect(live.globalPages).toEqual([1]);
        expect(live.envPages.get("github-pages")).toEqual([1]);
        expect(live.envPages.get("docs")).toEqual([1]);
        expect(live.envPages.get("preview")).toBeUndefined();
      }),
    );
  });

  test("productionWait does not mark an environment as production from an older deployment behind a newer non-production deployment", () => {
    const newestCustom = {
      id: 900,
      sha: OTHER_SHA,
      environment: "customer-live",
      production_environment: false,
    };
    const olderCustom = {
      id: 50,
      sha: OTHER_SHA,
      environment: "customer-live",
      production_environment: true,
    };
    const docsPage = Array.from({ length: 100 }, (_, idx) => ({
      id: 5000 - idx,
      sha: OTHER_SHA,
      environment: "docs",
      production_environment: false,
    }));
    const makeHttp = (customOnPage: number) =>
      forgeHttpTest(okRun("gh-token\n"), (input) => {
        const url = new URL(input);
        if (pipe(url.pathname, Str.endsWith("/environments"))) {
          return jsonResponse({
            environments: [{ name: "customer-live" }, { name: "docs" }],
          });
        }
        if (pipe(url.pathname, Str.endsWith("/deployments"))) {
          const env = url.searchParams.get("environment");
          const page = Number(url.searchParams.get("page") ?? "1");
          if (env === "customer-live") {
            return jsonResponse(page === 1 ? [newestCustom, olderCustom] : []);
          }
          if (env === "docs") {
            return jsonResponse(page === 1 ? docsPage : []);
          }
          if (customOnPage === 1) {
            return jsonResponse(
              page === 1
                ? [newestCustom, ...docsPage.slice(0, 99)]
                : page === 2
                  ? [olderCustom]
                  : [],
            );
          }
          return jsonResponse(
            page === 1 ? docsPage : page === 2 ? [newestCustom, olderCustom] : [],
          );
        }
        if (pipe(url.pathname, Str.endsWith("/statuses"))) {
          return jsonResponse([{ state: "success" }]);
        }
        if (pipe(url.pathname, Str.includes("/compare/"))) {
          return jsonResponse({ status: "behind" });
        }
        return jsonResponse({}, 404);
      });

    return runEffect(
      Effect.gen(function* () {
        const onPage1 = yield* FORGES.github
          .productionWait(githubRef(), UNDEPLOYED_SHA, "/w", okRun("gh-token\n"))
          .pipe(Effect.provide(makeHttp(1)));
        const onPage2 = yield* FORGES.github
          .productionWait(githubRef(), UNDEPLOYED_SHA, "/w", okRun("gh-token\n"))
          .pipe(Effect.provide(makeHttp(2)));
        expect(onPage1).toBe("none");
        expect(onPage2).toBe("none");
      }),
    );
  });
});

describe("GitLab bounded newest-first deployment pagination", () => {
  const glabRun = okRun("glab-token\n");

  test("stagingEnvironments stops early once required environments match", () => {
    const pagesFetched = new Map<string, Array<number>>();
    const totalPages = 15;
    const perPage = 100;

    const http = forgeHttpTest(glabRun, (input) => {
      const url = new URL(input);
      if (pipe(url.pathname, Str.endsWith("/environments"))) {
        return jsonResponse([
          { name: "staging-a", tier: "staging", external_url: "https://a.example.com" },
          { name: "staging-b", tier: "staging", external_url: "https://b.example.com" },
        ]);
      }
      if (pipe(url.pathname, Str.endsWith("/deployments"))) {
        const env = url.searchParams.get("environment") ?? "";
        const page = Number(url.searchParams.get("page") ?? "1");
        const seen = pagesFetched.get(env) ?? [];
        seen.push(page);
        pagesFetched.set(env, seen);
        if (page > totalPages) {
          return jsonResponse([]);
        }
        return jsonResponse(
          Array.from({ length: perPage }, (_, idx) => ({
            sha: page === 1 && idx === 0 ? TARGET_SHA : OTHER_SHA,
            status: "success",
          })),
        );
      }
      return jsonResponse({}, 404);
    });

    return runEffect(
      Effect.gen(function* () {
        const read = yield* FORGES.gitlab.stagingEnvironments(
          gitlabRef(),
          TARGET_SHA,
          "/w",
          glabRun,
        );
        expect(read).toEqual({
          ok: true,
          environments: [
            {
              name: "staging-a",
              live: TARGET_SHA,
              hasCommit: true,
              url: "https://a.example.com",
            },
            {
              name: "staging-b",
              live: TARGET_SHA,
              hasCommit: true,
              url: "https://b.example.com",
            },
          ],
        });
        expect(pagesFetched.get("staging-a")).toEqual([1]);
        expect(pagesFetched.get("staging-b")).toEqual([1]);
      }).pipe(Effect.provide(http)),
    );
  });

  test("stagingEnvironments halts at the 10-page cap when an undeployed commit faces >10 pages of historical deployments", () => {
    const pagesFetched: Array<number> = [];
    const totalPages = 15;
    const perPage = 100;

    const http = forgeHttpTest(glabRun, (input) => {
      const url = new URL(input);
      if (pipe(url.pathname, Str.endsWith("/environments"))) {
        return jsonResponse([
          { name: "staging-a", tier: "staging", external_url: "https://a.example.com" },
        ]);
      }
      if (pipe(url.pathname, Str.endsWith("/deployments"))) {
        const page = Number(url.searchParams.get("page") ?? "1");
        pagesFetched.push(page);
        if (page > totalPages) {
          return jsonResponse([]);
        }
        return jsonResponse(
          Array.from({ length: perPage }, () => ({
            sha: OTHER_SHA,
            status: "success",
          })),
        );
      }
      return jsonResponse({}, 404);
    });

    return runEffect(
      Effect.gen(function* () {
        const read = yield* FORGES.gitlab.stagingEnvironments(
          gitlabRef(),
          UNDEPLOYED_SHA,
          "/w",
          glabRun,
        );
        expect(read).toEqual({
          ok: true,
          environments: [
            {
              name: "staging-a",
              live: OTHER_SHA,
              hasCommit: false,
              url: "https://a.example.com",
            },
          ],
        });
        expect(pagesFetched).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      }).pipe(Effect.provide(http)),
    );
  });

  test("deployed finds production per environment even behind >1,000 newer preview deployments", () => {
    const http = forgeHttpTest(glabRun, (input) => {
      const url = new URL(input);
      if (pipe(url.pathname, Str.endsWith("/environments"))) {
        return jsonResponse([
          { name: "preview", tier: "development", external_url: null },
          { name: "production", tier: "production", external_url: null },
        ]);
      }
      if (pipe(url.pathname, Str.endsWith("/deployments"))) {
        const env = url.searchParams.get("environment");
        const page = Number(url.searchParams.get("page") ?? "1");
        if (env === "production") {
          return jsonResponse(
            page === 1
              ? [{ sha: TARGET_SHA, status: "success", environment: { name: "production" } }]
              : [],
          );
        }
        if (page <= 12) {
          return jsonResponse(
            Array.from({ length: 100 }, () => ({
              sha: OTHER_SHA,
              status: "success",
              environment: { name: "preview" },
            })),
          );
        }
        if (page === 13 && env === null) {
          return jsonResponse([
            { sha: TARGET_SHA, status: "success", environment: { name: "production" } },
          ]);
        }
        return jsonResponse([]);
      }
      return jsonResponse({}, 404);
    });

    return runEffect(
      Effect.gen(function* () {
        expect(yield* FORGES.gitlab.deployed(gitlabRef(), "production", "/w", glabRun)).toEqual({
          ok: true,
          sha: TARGET_SHA,
        });
      }).pipe(Effect.provide(http)),
    );
  });

  test("deployed picks the newest successful deployment across multiple tier environments both directly and behind >1,000 previews", () => {
    const directHttp = forgeHttpTest(glabRun, (input) => {
      const url = new URL(input);
      if (pipe(url.pathname, Str.endsWith("/environments"))) {
        return jsonResponse([
          { name: "prod-a", tier: "production", external_url: null },
          { name: "prod-b", tier: "production", external_url: null },
        ]);
      }
      if (pipe(url.pathname, Str.endsWith("/deployments"))) {
        const env = url.searchParams.get("environment");
        const page = Number(url.searchParams.get("page") ?? "1");
        if (page > 1) {
          return jsonResponse([]);
        }
        if (env === "prod-a") {
          return jsonResponse([
            {
              id: 10,
              created_at: "2026-12-18T08:00:00Z",
              sha: OTHER_SHA,
              status: "success",
              environment: { name: "prod-a" },
            },
          ]);
        }
        if (env === "prod-b") {
          return jsonResponse([
            {
              id: 20,
              created_at: "2026-12-18T09:00:00Z",
              sha: TARGET_SHA,
              status: "success",
              environment: { name: "prod-b" },
            },
          ]);
        }
        return jsonResponse([
          {
            id: 20,
            created_at: "2026-12-18T09:00:00Z",
            sha: TARGET_SHA,
            status: "success",
            environment: { name: "prod-b" },
          },
          {
            id: 10,
            created_at: "2026-12-18T08:00:00Z",
            sha: OTHER_SHA,
            status: "success",
            environment: { name: "prod-a" },
          },
        ]);
      }
      return jsonResponse({}, 404);
    });

    const behindPreviewsHttp = forgeHttpTest(glabRun, (input) => {
      const url = new URL(input);
      if (pipe(url.pathname, Str.endsWith("/environments"))) {
        return jsonResponse([
          { name: "preview", tier: "development", external_url: null },
          { name: "prod-a", tier: "production", external_url: null },
          { name: "prod-b", tier: "production", external_url: null },
        ]);
      }
      if (pipe(url.pathname, Str.endsWith("/deployments"))) {
        const env = url.searchParams.get("environment");
        const page = Number(url.searchParams.get("page") ?? "1");
        if (env === "prod-a") {
          return jsonResponse(
            page === 1
              ? [
                  {
                    id: 10,
                    created_at: "2026-12-18T08:00:00Z",
                    sha: OTHER_SHA,
                    status: "success",
                    environment: { name: "prod-a" },
                  },
                ]
              : [],
          );
        }
        if (env === "prod-b") {
          return jsonResponse(
            page === 1
              ? [
                  {
                    id: 20,
                    created_at: "2026-12-18T09:00:00Z",
                    sha: TARGET_SHA,
                    status: "success",
                    environment: { name: "prod-b" },
                  },
                ]
              : [],
          );
        }
        if (page <= 12) {
          return jsonResponse(
            Array.from({ length: 100 }, (_, idx) => ({
              id: 1000 + (page - 1) * 100 + idx,
              created_at: "2026-12-18T10:00:00Z",
              sha: UNDEPLOYED_SHA,
              status: "success",
              environment: { name: "preview" },
            })),
          );
        }
        return jsonResponse([]);
      }
      return jsonResponse({}, 404);
    });

    return runEffect(
      Effect.gen(function* () {
        expect(
          yield* FORGES.gitlab
            .deployed(gitlabRef(), "production", "/w", glabRun)
            .pipe(Effect.provide(directHttp)),
        ).toEqual({ ok: true, sha: TARGET_SHA });
        expect(
          yield* FORGES.gitlab
            .deployed(gitlabRef(), "production", "/w", glabRun)
            .pipe(Effect.provide(behindPreviewsHttp)),
        ).toEqual({ ok: true, sha: TARGET_SHA });
      }),
    );
  });
});
