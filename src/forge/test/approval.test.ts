import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { http, passthrough } from "msw";
import { setupServer } from "msw/node";
import type { FetchLike } from "forges";
import { Effect } from "effect";
import type { ApprovalRule, MrForge } from "../../board-model";
import { FORGES } from "../forge";
import { forgeHttpTest } from "../http";
import type { ReviewRead } from "../review";
import { runEffect } from "../../../test/support/effect";
import { FORGE_HOST, PROJECT, fakeForge } from "../../../test/support/forge";
import type { FakeMr, ForgeModel } from "../../../test/support/forge";

const unserved: FetchLike = () => Promise.reject(new Error("no forge is serving"));
let servedForge = unserved;
const answered = ({ request }: { readonly request: Request }) =>
  request.text().then((body) =>
    servedForge(request.url, {
      method: request.method,
      headers: request.headers,
      ...(body !== "" && { body }),
    }),
  );
const network = setupServer(
  http.all("https://api.github.com/*", answered),
  http.all(`https://${FORGE_HOST.gitlab}/*`, answered),
  http.all(/^http:\/\/(127\.0\.0\.1|localhost)[:/]/, () => passthrough()),
);

const approvalOn = (name: MrForge, over: Partial<FakeMr>, rest: Partial<ForgeModel> = {}) => {
  const fake = fakeForge(name, {
    installed: true,
    loggedIn: [FORGE_HOST[name]],
    login: "me",
    mrs: [
      {
        project: PROJECT[name],
        iid: "30",
        state: "open",
        head: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
        targetBranch: "main",
        ...over,
      },
    ],
    ...rest,
  });
  servedForge = fake.fetch;
  return FORGES[name]
    .readReview({ project: PROJECT[name], iid: "30" }, "/w", fake.run)
    .pipe(Effect.provide(forgeHttpTest(fake.run)));
};

const waitOf = (review: ReviewRead) => {
  if (!review.ok) {
    throw new Error(review.reason);
  }
  return review.approval;
};

describe("a merge request's approval wait, read over HTTP", () => {
  beforeAll(() => network.listen({ onUnhandledRequest: "error" }));
  beforeEach(() => {
    servedForge = unserved;
  });
  afterAll(() => network.close());

  test("GitLab says a missing approval is the logged-in user's only where it says they may approve", () =>
    runEffect(
      Effect.gen(function* () {
        const mineOf = (over: Partial<FakeMr>) =>
          Effect.map(approvalOn("gitlab", { required: 1, approvers: [], ...over }), waitOf);
        expect((yield* mineOf({ canApprove: true }))?.mine).toBe(true);
        expect((yield* mineOf({ canApprove: false }))?.mine).toBe(false);
        expect((yield* mineOf({}))?.mine).toBeNull();
        expect(yield* mineOf({ canApprove: true, approvers: ["alice"] })).toBeUndefined();
      }),
    ));

  test("GitLab's approval wait names each rule still wanting approvals, its kind, counts and eligible approvers", () =>
    runEffect(
      Effect.gen(function* () {
        const review = yield* approvalOn("gitlab", {
          canApprove: false,
          rules: [
            {
              name: "/apps/checkout/",
              codeOwner: true,
              required: 1,
              approvers: [],
              eligible: ["carol", "dan"],
              groups: ["shop/checkout"],
            },
            { name: "Security", required: 2, approvers: ["sam", "me"], eligible: ["sam", "sue"] },
            { name: "Docs", required: 1, approvers: ["dora"], eligible: ["dora"] },
          ],
        });
        expect(waitOf(review)).toEqual({
          branch: "main",
          mine: false,
          rules: [
            {
              name: "the code owners of apps/checkout",
              kind: "code_owner",
              required: 1,
              given: 0,
              who: [
                { kind: "user", name: "carol" },
                { kind: "user", name: "dan" },
                { kind: "group", name: "shop/checkout" },
              ],
            },
            {
              name: "Security",
              kind: "rule",
              required: 2,
              given: 1,
              who: [
                { kind: "user", name: "sam" },
                { kind: "user", name: "sue" },
              ],
            },
          ],
        });
      }),
    ));

  test("GitLab without approval rules waits on the merge request's own count and does not say who may approve", () =>
    runEffect(
      Effect.gen(function* () {
        const review = yield* approvalOn(
          "gitlab",
          { required: 2, approvers: ["alice", "me"], canApprove: true },
          { free: true },
        );
        expect(waitOf(review)).toEqual({
          branch: "main",
          mine: true,
          rules: [{ name: "the merge request", kind: "rule", required: 2, given: 1, who: null }],
        });
      }),
    ));

  const OWNERS = { reviewsRequired: { classic: 1, codeOwners: true } };

  test("GitHub reads a branch requiring code owners' review by its review decision, not refusing it", () =>
    runEffect(
      Effect.gen(function* () {
        const approvedBy = yield* approvalOn(
          "github",
          {
            reviews: [
              { id: 1, author: "carol", state: "APPROVED", at: "2026-10-20T10:01:00Z" },
              { id: 2, author: "me", state: "APPROVED", at: "2026-10-20T10:02:00Z" },
            ],
          },
          OWNERS,
        );
        expect(approvedBy).toMatchObject({ ok: true, approved: true, unapproved: "" });
        const required = yield* approvalOn("github", { author: "alice" }, OWNERS);
        expect(required).toMatchObject({ ok: true, approved: false });
      }),
    ));

  test("GitHub's code-owner wait names the users and teams requested as code owners, and no one else", () =>
    runEffect(
      Effect.gen(function* () {
        const review = yield* approvalOn(
          "github",
          {
            author: "alice",
            requested: [
              { login: "carol", codeOwner: true },
              { team: "owner/checkout", codeOwner: true },
              { login: "bob" },
            ],
          },
          OWNERS,
        );
        expect(waitOf(review)).toEqual({
          branch: "main",
          mine: null,
          rules: [
            {
              name: "the code owners",
              kind: "code_owner",
              required: 1,
              given: 0,
              who: [
                { kind: "user", name: "carol" },
                { kind: "team", name: "owner/checkout" },
              ],
            },
          ],
        });
      }),
    ));

  test("GitHub says a missing approval is the logged-in user's as a requested code owner, never as its author, and unknown behind a team", () =>
    runEffect(
      Effect.gen(function* () {
        const mineOf = (over: Partial<FakeMr>, rest: Partial<ForgeModel> = OWNERS) =>
          Effect.map(approvalOn("github", over, rest), (read) => waitOf(read)?.mine);
        const asOwner = [{ login: "me", codeOwner: true }];
        expect(yield* mineOf({ author: "me", requested: asOwner })).toBe(false);
        expect(yield* mineOf({ author: "alice", requested: asOwner })).toBe(true);
        expect(
          yield* mineOf({
            author: "alice",
            requested: [{ team: "owner/checkout", codeOwner: true }],
          }),
        ).toBeNull();
        expect(
          yield* mineOf({ author: "alice", requested: [{ login: "carol", codeOwner: true }] }),
        ).toBe(false);
        const counted = { reviewsRequired: { classic: 1 } };
        expect(yield* mineOf({ author: "alice" }, counted)).toBe(true);
        expect(yield* mineOf({ author: "alice" }, { ...counted, permission: "READ" })).toBe(false);
        expect(yield* mineOf({ author: "me" }, counted)).toBe(false);
      }),
    ));

  test("GitHub never asks for an approval from a login whose approval already stands and cannot count", () =>
    runEffect(
      Effect.gen(function* () {
        const review = yield* approvalOn(
          "github",
          {
            author: "alice",
            reviews: [{ id: 1, author: "me", state: "APPROVED", at: "2026-10-20T10:01:00Z" }],
          },
          { reviewsRequired: { classic: 1 } },
        );
        expect(waitOf(review)).toEqual({
          branch: "main",
          mine: false,
          rules: [
            { name: "main's branch protection", kind: "branch", required: 1, given: 0, who: null },
          ],
        });
      }),
    ));

  test("GitHub tells a branch's remaining count apart from code owners it still waits on", () =>
    runEffect(
      Effect.gen(function* () {
        const twoAndOwners = { reviewsRequired: { classic: 2, codeOwners: true } };
        const ownerApproved = yield* approvalOn(
          "github",
          {
            author: "alice",
            reviews: [{ id: 1, author: "carol", state: "APPROVED", at: "2026-10-20T10:01:00Z" }],
          },
          twoAndOwners,
        );
        expect(waitOf(ownerApproved)).toEqual({
          branch: "main",
          mine: true,
          rules: [
            { name: "main's branch protection", kind: "branch", required: 2, given: 1, who: null },
          ],
        });
        const ownerAsked = yield* approvalOn(
          "github",
          { author: "alice", requested: [{ login: "carol", codeOwner: true }] },
          twoAndOwners,
        );
        expect(waitOf(ownerAsked)?.rules).toEqual([
          {
            name: "the code owners",
            kind: "code_owner",
            required: 1,
            given: 0,
            who: [{ kind: "user", name: "carol" }],
          },
          { name: "main's branch protection", kind: "branch", required: 2, given: 0, who: null },
        ]);
      }),
    ));

  test("GitHub keeps a review it knows is required when the branch's protection cannot be read, saying nothing it cannot", () =>
    runEffect(
      Effect.gen(function* () {
        const review = yield* approvalOn(
          "github",
          { author: "alice" },
          { reviewsRequired: { classic: 1 }, protectionDown: true },
        );
        expect(review).toMatchObject({ ok: true, approved: false });
        expect(waitOf(review)).toEqual({ branch: "main", mine: null, rules: [] });
      }),
    ));

  test("GitHub cannot say whose approval an unreadable code-owner request waits on, unless a request it can read names the login", () =>
    runEffect(
      Effect.gen(function* () {
        const ownerRule: ApprovalRule = {
          name: "the code owners",
          kind: "code_owner",
          required: 1,
          given: 0,
          who: null,
        };
        const hidden = yield* approvalOn(
          "github",
          { author: "alice", requested: [{ hidden: true, codeOwner: true }] },
          OWNERS,
        );
        expect(waitOf(hidden)).toEqual({ branch: "main", mine: null, rules: [ownerRule] });
        const partly = yield* approvalOn(
          "github",
          {
            author: "alice",
            requested: [
              { login: "carol", codeOwner: true },
              { hidden: true, codeOwner: true },
            ],
          },
          OWNERS,
        );
        expect(waitOf(partly)).toEqual({ branch: "main", mine: null, rules: [ownerRule] });
        const named = yield* approvalOn(
          "github",
          {
            author: "alice",
            requested: [
              { login: "me", codeOwner: true },
              { hidden: true, codeOwner: true },
            ],
          },
          OWNERS,
        );
        expect(waitOf(named)?.mine).toBe(true);
      }),
    ));

  test("GitHub keeps the branch's known count, and leaves the approval's being the login's unknown, where it cannot read the review requests", () =>
    runEffect(
      Effect.gen(function* () {
        const unread = { reviewsRequired: { classic: 2, codeOwners: true }, requestsHidden: true };
        const ownerApproved = yield* approvalOn(
          "github",
          {
            author: "alice",
            reviews: [{ id: 1, author: "carol", state: "APPROVED", at: "2026-10-20T10:01:00Z" }],
          },
          unread,
        );
        expect(waitOf(ownerApproved)).toEqual({
          branch: "main",
          mine: null,
          rules: [
            { name: "main's branch protection", kind: "branch", required: 2, given: 1, who: null },
          ],
        });
        const countOnly = yield* approvalOn(
          "github",
          { author: "alice" },
          { reviewsRequired: { classic: 1 }, requestsHidden: true },
        );
        expect(waitOf(countOnly)?.mine).toBe(true);
        const none = yield* approvalOn(
          "github",
          { author: "alice" },
          { ...OWNERS, requestsHidden: true },
        );
        expect(waitOf(none)).toEqual({
          branch: "main",
          mine: null,
          rules: [
            { name: "main's branch protection", kind: "branch", required: 1, given: 0, who: null },
          ],
        });
      }),
    ));

  test("GitHub not saying the logged-in user's permission leaves the approval's being theirs unknown, not refused", () =>
    runEffect(
      Effect.gen(function* () {
        const review = yield* approvalOn(
          "github",
          { author: "alice" },
          { reviewsRequired: { classic: 1 }, permission: null },
        );
        expect(waitOf(review)?.mine).toBeNull();
      }),
    ));
});
