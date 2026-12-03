import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import type { FetchLike } from "forges";
import { runEffect } from "./support/effect";
import { FORGES } from "../src/forge/forge";
import { forgeHttpTest } from "../src/forge/http";
import { fakeForge, FORGE_HOST, PROJECT } from "./support/forge";
import type { ChangeThreadsRead, MrForge, ThreadWrite } from "../src/board-model";
import { parseJson, stringifyJson } from "../src/json";

const HEAD = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";
const BASE = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c";
const START = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a291807";
const PUSHED = "77aa77aa77aa77aa77aa77aa77aa77aa77aa77aa";

const ref = (forge: MrForge) => ({ project: PROJECT[forge], iid: "30" });

const deletion = (key: string) => {
  const write: ThreadWrite = {
    _tag: "StartThread",
    key,
    base: BASE,
    start: START,
    head: HEAD,
    path: "src/a.ts",
    oldPath: "src/a.ts",
    from: { old: 4, new: 3, side: "old" },
    to: { old: 6, new: 3, side: "old" },
    body: "Why do these lines go?",
  };
  return write;
};

const Sent = Schema.Struct({
  body: Schema.optionalKey(Schema.String),
  position: Schema.optionalKey(Schema.Json),
  resolved: Schema.optionalKey(Schema.Boolean),
  query: Schema.optionalKey(Schema.String),
  variables: Schema.optionalKey(
    Schema.Struct({
      thread: Schema.optionalKey(Schema.String),
      body: Schema.optionalKey(Schema.String),
      after: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
  commit_id: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  side: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Finite),
  start_line: Schema.optionalKey(Schema.Finite),
  start_side: Schema.optionalKey(Schema.String),
});
const sentOf = (init: RequestInit | undefined) =>
  new Response(init?.body ?? "{}").text().then((text) => parseJson(Sent, text));

const lineCode = (path: string, old: number, now: number) =>
  `${new Bun.CryptoHasher("sha1").update(path).digest("hex")}_${old}_${now}`;

interface Served {
  readonly fetch: FetchLike;
  readonly writes: Array<string>;
  loseAck: number;
  readsFail: boolean;
  writer: boolean;
  afterWrite: () => void;
  pad: (replies: number) => void;
  posted: typeof Sent.Type | null;
}

const answer = <A>(body: A, status = 200) =>
  Promise.resolve(
    new Response(stringifyJson(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );

const landed = <A>(served: Served, body: A) => {
  served.afterWrite();
  if (served.loseAck > 0) {
    served.loseAck -= 1;
    return Promise.reject(new TypeError("the connection closed before the answer"));
  }
  return answer(body);
};

interface GitlabNote {
  id: number;
  body: string;
  author: { username: string };
  created_at: string;
  system: boolean;
  resolvable: boolean;
  resolved: boolean;
  position: Schema.Json | null;
}

const gitlabServer = () => {
  const discussions: Array<{
    id: string;
    individual_note: boolean;
    notes: Array<GitlabNote>;
  }> = [];
  let notes = 0;
  const note = (body: string, position: Schema.Json | null) => ({
    id: (notes += 1),
    body,
    author: { username: "me" },
    created_at: `2026-12-03T10:0${notes}:00Z`,
    system: false,
    resolvable: true,
    resolved: false,
    position,
  });
  const served: Served = {
    writes: [],
    loseAck: 0,
    readsFail: false,
    writer: true,
    afterWrite: () => undefined,
    pad: () => undefined,
    posted: null,
    fetch: (url, init) =>
      sentOf(init).then((sent) => {
        const path = decodeURIComponent(new URL(String(url)).pathname);
        const method = init?.method ?? "GET";
        const level = served.writer ? 30 : 10;
        const mr = "/projects/group/app/merge_requests/30";
        if (method === "GET" && Str.endsWith("/projects/group/app")(path)) {
          return answer({
            id: 1,
            visibility: "private",
            permissions: {
              project_access: { access_level: level },
              group_access: null,
            },
          });
        }
        if (method === "GET" && Str.endsWith(`${mr}/discussions`)(path)) {
          if (served.readsFail) {
            return answer({ message: "502 Bad Gateway" }, 502);
          }
          return answer(new URL(String(url)).searchParams.get("page") === "1" ? discussions : []);
        }
        if (method === "POST" && Str.endsWith(`${mr}/discussions`)(path)) {
          served.writes.push("start");
          served.posted = sent;
          const made = {
            id: `d${discussions.length + 1}`,
            individual_note: false,
            notes: [note(sent.body ?? "", sent.position ?? null)],
          };
          discussions.push(made);
          return landed(served, made);
        }
        const replied = /\/discussions\/([^/]+)\/notes$/.exec(path);
        const thread = Arr.findFirst(discussions, (one) =>
          Str.includes(`/discussions/${one.id}`)(path),
        );
        if (method === "POST" && replied !== null && thread._tag === "Some") {
          served.writes.push("reply");
          const made = note(sent.body ?? "", null);
          thread.value.notes.push(made);
          return landed(served, made);
        }
        if (method === "PUT" && thread._tag === "Some") {
          served.writes.push(sent.resolved === true ? "resolve" : "reopen");
          for (const one of thread.value.notes) {
            one.resolved = sent.resolved === true;
          }
          return landed(served, thread.value);
        }
        return answer({ message: `404 ${method} ${path}` }, 404);
      }),
  };
  return served;
};

interface GithubThread {
  id: string;
  isResolved: boolean;
  path: string;
  diffSide: string;
  originalLine: number;
  originalStartLine: number | null;
  comments: Array<{
    databaseId: number;
    body: string;
    createdAt: string;
    author: { login: string };
    originalCommit: { oid: string };
  }>;
}

const githubServer = () => {
  const threads: Array<GithubThread> = [];
  let comments = 0;
  const comment = (body: string, commit: string) => ({
    databaseId: (comments += 1) + 900,
    body,
    createdAt: `2026-12-03T10:0${comments}:00Z`,
    author: { login: "me" },
    originalCommit: { oid: commit },
  });
  const pageOf = (one: GithubThread, after: string | null | undefined) => {
    const from = Number(after ?? "0");
    return {
      pageInfo: { hasNextPage: from + 100 < one.comments.length, endCursor: String(from + 100) },
      nodes: one.comments.slice(from, from + 100),
    };
  };
  const served: Served = {
    writes: [],
    loseAck: 0,
    readsFail: false,
    writer: true,
    afterWrite: () => undefined,
    pad: (replies) => {
      for (let at = 0; at < replies; at++) {
        threads[0]?.comments.push({
          ...comment(`reply ${at}`, PUSHED),
          author: { login: "someone" },
        });
      }
    },
    posted: null,
    fetch: (url, init) =>
      sentOf(init).then((sent) => {
        const writer = served.writer;
        const permission = writer ? "WRITE" : null;
        const path = decodeURIComponent(new URL(String(url)).pathname);
        const query = sent.query ?? "";
        const graphql = Str.endsWith("/graphql")(path);
        const thread = Arr.findFirst(threads, (one) => one.id === sent.variables?.thread);
        if (graphql && Str.includes("addPullRequestReviewThreadReply")(query)) {
          served.writes.push("reply");
          if (thread._tag === "None") {
            return answer({ errors: [{ message: "no thread" }] });
          }
          thread.value.comments.push(comment(sent.variables?.body ?? "", PUSHED));
          return landed(served, {
            data: { addPullRequestReviewThreadReply: { comment: { id: "c" } } },
          });
        }
        if (graphql && /\b(un)?resolveReviewThread\b/.test(query)) {
          const resolved = !Str.includes("unresolveReviewThread")(query);
          served.writes.push(resolved ? "resolve" : "reopen");
          if (thread._tag === "Some") {
            thread.value.isResolved = resolved;
          }
          return landed(served, {
            data: {
              thread: {
                thread: { id: sent.variables?.thread, isResolved: resolved },
              },
            },
          });
        }
        if (graphql && Str.includes("node(id:")(query)) {
          if (served.readsFail || thread._tag === "None") {
            return answer({ message: "Server Error" }, 502);
          }
          return answer({
            data: { node: { comments: pageOf(thread.value, sent.variables?.after) } },
          });
        }
        if (graphql && Str.includes("reviewThreads")(query)) {
          if (served.readsFail) {
            return answer({ message: "Server Error" }, 502);
          }
          return answer({
            data: {
              repository: {
                viewerPermission: permission,
                pullRequest: {
                  locked: false,
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: Arr.map(threads, (one) => ({
                      id: one.id,
                      isResolved: one.isResolved,
                      viewerCanReply: writer,
                      viewerCanResolve: writer && !one.isResolved,
                      viewerCanUnresolve: writer && one.isResolved,
                      path: one.path,
                      diffSide: one.diffSide,
                      originalLine: one.originalLine,
                      originalStartLine: one.originalStartLine,
                      comments: pageOf(one, undefined),
                    })),
                  },
                },
              },
            },
          });
        }
        if (init?.method === "POST" && Str.endsWith("/repos/owner/repo/pulls/30/comments")(path)) {
          served.writes.push("start");
          served.posted = sent;
          const made = comment(sent.body ?? "", sent.commit_id ?? "");
          threads.push({
            id: `PRRT_${threads.length + 1}`,
            isResolved: false,
            path: sent.path ?? "",
            diffSide: sent.side ?? "",
            originalLine: sent.line ?? 0,
            originalStartLine: sent.start_line ?? null,
            comments: [made],
          });
          return landed(served, { id: made.databaseId });
        }
        return answer({ message: "Not Found" }, 404);
      }),
  };
  return served;
};

const SERVERS = { gitlab: gitlabServer, github: githubServer } as const;

const reach = (forge: MrForge, served: Served) => {
  const fake = fakeForge(forge, {
    installed: true,
    loggedIn: [FORGE_HOST[forge]],
    login: "me",
    mrs: [],
  });
  const layer = forgeHttpTest(fake.run, served.fetch);
  return {
    read: () => FORGES[forge].changeThreads(ref(forge), "/w").pipe(Effect.provide(layer)),
    write: (write: ThreadWrite) =>
      FORGES[forge].writeThread(ref(forge), write, "/w").pipe(Effect.provide(layer)),
  };
};

const threadsOf = (read: ChangeThreadsRead) => {
  expect(read).toMatchObject({ _tag: "ChangeThreads" });
  return read._tag === "ChangeThreads" ? read.threads : [];
};

for (const forge of ["gitlab", "github"] as const) {
  test(`${forge}: a deletion-range thread is started on the old side, replied to, resolved and reopened, and reads back as written`, () =>
    runEffect(
      Effect.gen(function* () {
        const served = SERVERS[forge]();
        const at = reach(forge, served);
        const started = yield* at.write(deletion("op-start-1"));
        expect(started).toMatchObject({ _tag: "Written", reconciled: false });
        if (forge === "gitlab") {
          expect(served.posted).toMatchObject({
            body: expect.stringContaining("Why do these lines go?"),
            position: {
              position_type: "text",
              base_sha: BASE,
              start_sha: START,
              head_sha: HEAD,
              old_path: "src/a.ts",
              new_path: "src/a.ts",
              old_line: 6,
              new_line: null,
              line_range: {
                start: {
                  line_code: lineCode("src/a.ts", 4, 3),
                  type: "old",
                  old_line: 4,
                },
                end: {
                  line_code: lineCode("src/a.ts", 6, 3),
                  type: "old",
                  old_line: 6,
                },
              },
            },
          });
        } else {
          expect(served.posted).toMatchObject({
            commit_id: HEAD,
            path: "src/a.ts",
            side: "LEFT",
            line: 6,
            start_side: "LEFT",
            start_line: 4,
          });
        }
        const [thread] = threadsOf(yield* at.read());
        expect(thread).toMatchObject({
          revision: HEAD,
          path: "src/a.ts",
          side: "old",
          line: 4,
          end: 6,
          resolved: false,
          canReply: true,
          canResolve: true,
          notes: [{ author: "me", body: "Why do these lines go?", key: "op-start-1" }],
        });
        const id = thread!.id;
        expect(
          yield* at.write({
            _tag: "ReplyThread",
            key: "op-reply-1",
            thread: id,
            body: "Still used?",
          }),
        ).toMatchObject({
          _tag: "Written",
          thread: id,
        });
        expect(
          yield* at.write({
            _tag: "ResolveThread",
            thread: id,
            resolved: true,
          }),
        ).toMatchObject({ _tag: "Written" });
        const resolved = threadsOf(yield* at.read());
        expect(resolved).toHaveLength(1);
        expect(resolved[0]).toMatchObject({
          id,
          revision: HEAD,
          side: "old",
          resolved: true,
          notes: [{ key: "op-start-1" }, { body: "Still used?", key: "op-reply-1" }],
        });
        expect(
          yield* at.write({
            _tag: "ResolveThread",
            thread: id,
            resolved: true,
          }),
        ).toMatchObject({
          _tag: "Written",
          reconciled: true,
        });
        expect(
          yield* at.write({
            _tag: "ResolveThread",
            thread: id,
            resolved: false,
          }),
        ).toMatchObject({ _tag: "Written" });
        expect(threadsOf(yield* at.read())[0]).toMatchObject({
          resolved: false,
        });
        expect(served.writes).toEqual(["start", "reply", "resolve", "reopen"]);
      }),
    ));

  test(`${forge}: a read-only login sees the threads but is refused every write before anything is sent`, () =>
    runEffect(
      Effect.gen(function* () {
        const served = SERVERS[forge]();
        const at = reach(forge, served);
        yield* at.write(deletion("op-start-1"));
        served.writer = false;
        const read = yield* at.read();
        expect(read).toMatchObject({ _tag: "ChangeThreads", canStart: false });
        const [thread] = threadsOf(read);
        expect(thread).toMatchObject({
          canReply: false,
          canResolve: false,
          notes: [{ key: "op-start-1" }],
        });
        for (const write of [
          deletion("op-start-2"),
          {
            _tag: "ReplyThread",
            key: "op-reply-2",
            thread: thread!.id,
            body: "no",
          } as const,
          {
            _tag: "ResolveThread",
            thread: thread!.id,
            resolved: true,
          } as const,
        ]) {
          expect(yield* at.write(write)).toMatchObject({
            _tag: "WriteRefused",
            transient: false,
          });
        }
        expect(served.writes).toEqual(["start"]);
      }),
    ));

  test(`${forge}: a write whose answer is lost is found again by its key, and a retry never posts it twice`, () =>
    runEffect(
      Effect.gen(function* () {
        const served = SERVERS[forge]();
        const at = reach(forge, served);
        served.loseAck = 1;
        expect(yield* at.write(deletion("op-lost-1"))).toMatchObject({
          _tag: "Written",
          reconciled: true,
        });
        expect(yield* at.write(deletion("op-lost-1"))).toMatchObject({
          _tag: "Written",
          reconciled: true,
        });
        const [thread] = threadsOf(yield* at.read());
        const reply = {
          _tag: "ReplyThread",
          key: "op-lost-2",
          thread: thread!.id,
          body: "Again?",
        } as const;
        served.loseAck = 1;
        expect(yield* at.write(reply)).toMatchObject({
          _tag: "Written",
          thread: thread!.id,
          reconciled: true,
        });
        expect(yield* at.write(reply)).toMatchObject({
          _tag: "Written",
          thread: thread!.id,
          reconciled: true,
        });
        expect(threadsOf(yield* at.read())).toMatchObject([
          {
            id: thread!.id,
            notes: [{ key: "op-lost-1" }, { body: "Again?", key: "op-lost-2" }],
          },
        ]);
        expect(served.writes).toEqual(["start", "reply"]);
      }),
    ));

  test(`${forge}: a lost answer that cannot be checked is unknown, and nothing is sent again until it can be`, () =>
    runEffect(
      Effect.gen(function* () {
        const served = SERVERS[forge]();
        const at = reach(forge, served);
        served.loseAck = 1;
        served.afterWrite = () => {
          served.readsFail = true;
        };
        expect(yield* at.write(deletion("op-unknown-1"))).toMatchObject({
          _tag: "WriteUnknown",
        });
        expect(yield* at.write(deletion("op-unknown-1"))).toMatchObject({
          _tag: "WriteRefused",
          transient: true,
        });
        expect(served.writes).toEqual(["start"]);
        served.readsFail = false;
        expect(yield* at.write(deletion("op-unknown-1"))).toMatchObject({
          _tag: "Written",
          reconciled: true,
        });
        expect(threadsOf(yield* at.read())).toHaveLength(1);
        expect(served.writes).toEqual(["start"]);
      }),
    ));

  test(`${forge}: every thread read and write goes out as the Machine's login of now, not one it read earlier`, () =>
    runEffect(
      Effect.gen(function* () {
        const served = SERVERS[forge]();
        const fake = fakeForge(forge, {
          installed: true,
          loggedIn: [FORGE_HOST[forge]],
          login: "me",
          mrs: [],
          token: "first",
        });
        const sentAs: Array<string> = [];
        let changeAfter = Number.POSITIVE_INFINITY;
        const layer = forgeHttpTest(fake.run, (url, init) => {
          sentAs.push(
            Str.replace(/^Bearer /, "")(new Headers(init?.headers).get("authorization") ?? ""),
          );
          if (sentAs.length === changeAfter) {
            fake.set({ ...fake.model(), token: "second" });
          }
          return served.fetch(url, init);
        });
        const threads = FORGES[forge].changeThreads(ref(forge), "/w");
        yield* Effect.gen(function* () {
          yield* threads;
          const read = sentAs.length;
          fake.set({ ...fake.model(), token: "second" });
          yield* threads;
          expect(sentAs[read], `${forge}: a read after the login changed`).toBe("second");
          fake.set({ ...fake.model(), token: "first" });
          yield* threads;
          changeAfter = sentAs.length + 1;
          expect(
            yield* FORGES[forge].writeThread(ref(forge), deletion("op-login-1"), "/w"),
          ).toMatchObject({
            _tag: "Written",
          });
        }).pipe(Effect.provide(layer));
        expect(served.writes).toEqual(["start"]);
        expect(sentAs.at(-1), `${forge}: the write after the login changed mid-write`).toBe(
          "second",
        );
      }),
    ));
}

test("github: a key is found on a thread longer than one page of replies, so a lost answer is never posted twice", () =>
  runEffect(
    Effect.gen(function* () {
      const served = githubServer();
      const at = reach("github", served);
      yield* at.write(deletion("op-long-1"));
      served.pad(150);
      const [thread] = threadsOf(yield* at.read());
      expect(thread?.notes).toHaveLength(151);
      const reply = {
        _tag: "ReplyThread",
        key: "op-long-2",
        thread: thread!.id,
        body: "After all that?",
      } as const;
      served.loseAck = 1;
      expect(yield* at.write(reply)).toMatchObject({ _tag: "Written", reconciled: true });
      expect(yield* at.write(reply)).toMatchObject({ _tag: "Written", reconciled: true });
      expect(threadsOf(yield* at.read())[0]?.notes.at(-1)).toMatchObject({ key: "op-long-2" });
      expect(served.writes).toEqual(["start", "reply"]);
    }),
  ));
