import * as Arr from "effect/Array";
import { afterAll, expect, test } from "bun:test";
import { http } from "msw";
import { setupServer } from "msw/node";
import { Effect } from "effect";
import {
  backlogText,
  createLinearComment,
  createLinearIssue,
  linearBacklog,
  linearViewer,
  readBackComment,
  readBackIssue,
  resolveLinearIssue,
  resolveLinearProject,
  resolveLinearTeam,
} from "../src/linear";
import { answerLinear, standIn } from "./support/linear-standin";
import { runEffect } from "./support/effect";

const URL = "https://linear.standin/graphql";
let linear = standIn();
const network = setupServer(http.post(URL, ({ request }) => answerLinear(linear)(request)));
network.listen({ onUnhandledRequest: "error" });
afterAll(() => network.close());

const credsOf = (key: string) => ({ url: URL, key, file: "/home/mk/.config/linear/env" });
const PAYMENTS = "https://linear.app/cego/project/payments-v2-3f2a1b9c8d7e";

test("a backlog read pages by Linear's cursor, lists only open issues, and sends the key only as its Authorization header", () =>
  runEffect(
    Effect.gen(function* () {
      linear = standIn();
      const creds = credsOf(linear.key);
      const link = yield* resolveLinearProject(creds, PAYMENTS);
      expect(link).toEqual({
        workspace: "org-cego",
        workspace_key: "cego",
        workspace_name: "CEGO",
        id: linear.projects[0]!.id,
        name: "Payments v2",
        url: PAYMENTS,
      });
      const first = yield* linearBacklog(creds, link);
      expect(first.issues.length).toBe(50);
      const second = yield* linearBacklog(creds, link, first.next ?? "");
      expect(Arr.map(second.issues, (one) => one.identifier)).toEqual(["PAY-51"]);
      expect(second.next).toBeNull();
      const shown = Arr.map([...first.issues, ...second.issues], (one) => one.identifier);
      expect(shown).not.toContain("PAY-52");
      expect(shown).not.toContain("PAY-53");
      expect(shown).not.toContain("PAY-60");

      const text = backlogText("p-1", link, first);
      expect(text).toContain('Linear project "Payments v2" in CEGO');
      expect(text).toContain(
        "- PAY-2 Payments work 2 [Todo] · Ann · https://linear.app/cego/issue/PAY-2",
      );
      expect(text).toContain(`{"project":"p-1","after":"${first.next}"}`);
      expect(backlogText("p-1", link, second)).not.toContain('"after"');

      expect(Arr.map(linear.seen, (one) => one.authorization)).toEqual([
        linear.key,
        linear.key,
        linear.key,
      ]);
      expect(Arr.map(linear.seen, (one) => one.variables.first)).toEqual([undefined, 50, 50]);
      expect(text).not.toContain(linear.key);
    }),
  ));

test("a refused key, a forbidden read, a rate limit and a partial answer each fail with their own fix, and the key is never said", () =>
  runEffect(
    Effect.gen(function* () {
      linear = standIn();
      const creds = credsOf(linear.key);
      const link = yield* resolveLinearProject(creds, PAYMENTS);
      const wrong = credsOf("lin_api_wrong000000000000000000000000000000");
      const refused = yield* Effect.flip(linearViewer(wrong));
      expect(refused.message).toContain(
        "Linear did not accept the API key in /home/mk/.config/linear/env",
      );
      expect(refused.fix).toContain("LINEAR_API_KEY");

      linear.faults.push("forbidden");
      const forbidden = yield* Effect.flip(linearBacklog(creds, link));
      expect(forbidden.message).toContain("may not read");
      expect(forbidden.message).toContain("You do not have access to this project");

      linear.faults.push("rate");
      const limited = yield* Effect.flip(linearBacklog(creds, link));
      expect(limited.message).toContain("rate limit");
      expect(limited.fix).toBe("try again after 30 seconds");

      linear.faults.push("partial");
      const partial = yield* Effect.flip(linearBacklog(creds, link));
      expect(partial.message).toContain("only in part");
      expect(partial.message).toContain("Issue.state");

      for (const failure of [refused, forbidden, limited, partial]) {
        expect(`${failure.message} ${failure.fix}`).not.toContain(wrong.key);
        expect(`${failure.message} ${failure.fix}`).not.toContain(linear.key);
      }
    }),
  ));

test("a link resolves in the key's own workspace, and a key moved to another workspace cannot redirect a read", () =>
  runEffect(
    Effect.gen(function* () {
      linear = standIn();
      const creds = credsOf(linear.key);
      const elsewhere = yield* Effect.flip(
        resolveLinearProject(
          creds,
          "https://linear.app/elsewhere/project/payments-v2-3f2a1b9c8d7e",
        ),
      );
      expect(elsewhere.message).toContain('Linear workspace "elsewhere"');
      expect(elsewhere.message).toContain('"cego"');
      expect(yield* resolveLinearProject(creds, "9a8b7c6d5e4f")).toMatchObject({
        name: "Payments ops",
      });
      expect(yield* resolveLinearProject(creds, linear.projects[1]!.id)).toMatchObject({
        name: "Payments ops",
      });
      const none = yield* Effect.flip(resolveLinearProject(creds, "nothing-here"));
      expect(none.message).toContain('no Linear project "nothing-here" in CEGO');

      const link = yield* resolveLinearProject(creds, PAYMENTS);
      linear.organization = { id: "org-other", name: "Other", urlKey: "other" };
      const moved = yield* Effect.flip(linearBacklog(creds, link));
      expect(moved.message).toContain('"Other"');
      expect(moved.message).toContain('"CEGO"');
    }),
  ));

test("an issue resolves by identifier, URL or id in the key's own workspace, and a URL from another workspace is refused", () =>
  runEffect(
    Effect.gen(function* () {
      linear = standIn();
      const creds = credsOf(linear.key);
      const seven = {
        workspace: "org-cego",
        workspace_name: "CEGO",
        id: "issue-3f2a1b9c8d7e-7",
        identifier: "PAY-7",
        title: "Payments work 7",
        url: "https://linear.app/cego/issue/PAY-7",
        project: {
          id: "7d1c0e52-0000-4000-8000-000000000001",
          name: "Payments v2",
          url: "https://linear.app/cego/project/payments-v2-3f2a1b9c8d7e",
        },
      };
      expect(yield* resolveLinearIssue(creds, "pay-7")).toEqual(seven);
      expect(
        yield* resolveLinearIssue(creds, "https://linear.app/cego/issue/PAY-7/payments-work-7"),
      ).toEqual(seven);
      expect(yield* resolveLinearIssue(creds, "issue-3f2a1b9c8d7e-7")).toEqual(seven);
      const elsewhere = yield* Effect.flip(
        resolveLinearIssue(creds, "https://linear.app/elsewhere/issue/PAY-7"),
      );
      expect(elsewhere.message).toContain('is in Linear workspace "elsewhere"');
      const missing = yield* Effect.flip(resolveLinearIssue(creds, "PAY-999"));
      expect(missing.message).toContain('no Linear issue "PAY-999" in CEGO');
    }),
  ));

test("a publication creates the issue with the id Collie chose and reads it back by that id, and Linear refuses a second create with it", () =>
  runEffect(
    Effect.gen(function* () {
      linear = standIn();
      const creds = credsOf(linear.key);
      const team = yield* resolveLinearTeam(creds, "pay");
      expect(team).toEqual({
        workspace: "org-cego",
        workspace_name: "CEGO",
        viewer: "user-mk",
        id: "team-pay",
        key: "PAY",
        name: "Payments",
      });
      const unknown = yield* Effect.flip(resolveLinearTeam(creds, "NOPE"));
      expect(unknown.message).toContain('no Linear team "NOPE" in CEGO');
      const id = "0b9e8c55-0000-4000-8000-0000000000aa";
      expect(yield* readBackIssue(creds, id)).toEqual({ workspace: "org-cego", issue: null });
      const asked = {
        id,
        team: "team-pay",
        title: "Refund by bank transfer",
        description: "Say when a duplicate arrives",
        project: linear.projects[0]!.id,
      };
      const made = yield* createLinearIssue(creds, asked);
      expect(made).toEqual({
        id,
        identifier: "PAY-61",
        url: "https://linear.app/cego/issue/PAY-61",
        team: "team-pay",
      });
      expect(yield* readBackIssue(creds, id)).toEqual({ workspace: "org-cego", issue: made });
      expect(yield* Effect.flip(createLinearIssue(creds, asked))).toMatchObject({
        message: expect.stringContaining("already exists"),
      });
      expect(Arr.filter(linear.issues, (one) => one.id === id).length).toBe(1);
      expect(Arr.findFirst(linear.issues, (one) => one.id === id)).toMatchObject({
        value: { project: linear.projects[0]!.id, description: "Say when a duplicate arrives" },
      });

      linear.faults.push("lost");
      const lost = yield* Effect.flip(createLinearIssue(creds, { ...asked, id: `${id}b` }));
      expect(lost.message).toContain("500");
      expect((yield* readBackIssue(creds, `${id}b`)).issue?.identifier).toBe("PAY-62");
    }),
  ));

test("a progress comment is created with the id Collie chose and read back by that id with the key's workspace and user, and Linear refuses it twice", () =>
  runEffect(
    Effect.gen(function* () {
      linear = standIn();
      const creds = credsOf(linear.key);
      const id = "5c1d2e3f-0000-4000-8000-0000000000cc";
      const issue = "issue-3f2a1b9c8d7e-1";
      expect(yield* readBackComment(creds, id)).toEqual({
        workspace: "org-cego",
        workspace_name: "CEGO",
        viewer: "user-mk",
        comment: null,
      });
      const asked = { id, issue, body: "Refunds keep their receipts for 90 days." };
      const made = yield* createLinearComment(creds, asked);
      expect(made).toEqual({ id, url: `https://linear.app/cego/issue/PAY-1#comment-${id}`, issue });
      expect((yield* readBackComment(creds, id)).comment).toEqual(made);
      expect(yield* Effect.flip(createLinearComment(creds, asked))).toMatchObject({
        message: expect.stringContaining("already exists"),
      });
      expect(Arr.filter(linear.comments, (one) => one.id === id).length).toBe(1);

      linear.faults.push("lost");
      const lost = yield* Effect.flip(createLinearComment(creds, { ...asked, id: `${id}b` }));
      expect(lost.message).toContain("500");
      expect(lost.refused).toBe(false);
      expect((yield* readBackComment(creds, `${id}b`)).comment?.issue).toBe(issue);

      linear.faults.push("rate");
      const limited = yield* Effect.flip(createLinearComment(creds, { ...asked, id: `${id}c` }));
      expect(limited.refused).toBe(true);
      expect((yield* readBackComment(creds, `${id}c`)).comment).toBeNull();
    }),
  ));

test("createLinearIssue and createLinearComment report write-scope refusal when Linear rejects with FORBIDDEN", () =>
  runEffect(
    Effect.gen(function* () {
      linear = standIn();
      const creds = credsOf(linear.key);

      linear.faults.push("scope");
      const issueErr = yield* Effect.flip(
        createLinearIssue(creds, {
          id: "4b0c1d2e-0000-4000-8000-0000000000ff",
          team: "team-pay",
          title: "Scope check",
          description: "Needs write access",
          project: linear.projects[0]!.id,
        }),
      );
      expect(issueErr.message).toContain("Linear refused PublishIssue");
      expect(issueErr.fix).toContain("write access");

      linear.faults.push("scope");
      const commentErr = yield* Effect.flip(
        createLinearComment(creds, {
          id: "5c1d2e3f-0000-4000-8000-0000000000ff",
          issue: "issue-3f2a1b9c8d7e-1",
          body: "Needs write access",
        }),
      );
      expect(commentErr.message).toContain("Linear refused ProgressCreate");
      expect(commentErr.fix).toContain("write access");
    }),
  ));
