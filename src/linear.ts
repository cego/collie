import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Data, Effect, FileSystem, Option, Order, Schema } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type { PluginEnv } from "./env";
import { envFileValues } from "./helle";
import type { LinearLink } from "./project";
import { redact } from "./redact";

export const LINEAR_URL = "https://api.linear.app/graphql";
export const BACKLOG_PAGE = 50;
const REQUEST_MS = 15_000;

export class LinearError extends Data.TaggedError("LinearError")<{
  readonly message: string;
  readonly fix: string;
  // WARNING: true only when Linear said no, so nothing it was asked to make was made.
  readonly refused?: boolean;
}> {}

export interface LinearCredentials {
  readonly url: string;
  readonly key: string;
  readonly file: string;
}

export const linearEnvPath = (env: PluginEnv) =>
  env.raw["LINEAR_ENV_FILE"] ?? `${env.home}/.config/linear/env`;

const keyFix = (file: string) => `write LINEAR_API_KEY=<a Linear personal API key> to ${file}`;

// WARNING: the key lives in a file only the host reads; no model, answer or log is handed it.
export const linearCredentials = Effect.fn("Linear.credentials")(function* (env: PluginEnv) {
  const file = linearEnvPath(env);
  const text = yield* (yield* FileSystem.FileSystem).readFileString(file).pipe(
    Effect.mapError(
      () =>
        new LinearError({
          message: `no Linear API key on this Machine (${file})`,
          fix: keyFix(file),
        }),
    ),
  );
  const values = envFileValues(text);
  const key = values.get("LINEAR_API_KEY") ?? "";
  if (key === "") {
    return yield* new LinearError({ message: `no LINEAR_API_KEY in ${file}`, fix: keyFix(file) });
  }
  return { url: values.get("LINEAR_API_URL") || LINEAR_URL, key, file } satisfies LinearCredentials;
});

const GraphqlError = Schema.Struct({
  message: Schema.String,
  extensions: Schema.optionalKey(Schema.Struct({ code: Schema.optionalKey(Schema.String) })),
});
const Envelope = Schema.Struct({
  data: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  errors: Schema.optionalKey(Schema.Array(GraphqlError)),
});

const reason = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

// WARNING: a partial answer fails whole: Linear can leave out exactly the field a decision rests on.
const ask = Effect.fn("Linear.ask")(function* <S extends Schema.Top>(
  creds: LinearCredentials,
  operation: string,
  query: string,
  variables: Readonly<Record<string, string | number | ReadonlyArray<string> | null>>,
  schema: S,
  writes = false,
) {
  const hidden = (text: string) => redact(pipe(text, Str.replaceAll(creds.key, "<linear key>")));
  const failed = (message: string, fix: string, refused = false) =>
    new LinearError({ message: hidden(message), fix: hidden(fix), refused });
  const reach = `check that ${creds.url} is reachable`;
  const response = yield* HttpClient.execute(
    HttpClientRequest.post(creds.url).pipe(
      HttpClientRequest.setHeader("Authorization", creds.key),
      HttpClientRequest.bodyJsonUnsafe({ operationName: operation, query, variables }),
    ),
  ).pipe(
    Effect.timeout(REQUEST_MS),
    Effect.mapError((cause) =>
      cause._tag === "TimeoutError"
        ? failed(`Linear did not answer ${operation} within ${REQUEST_MS / 1000}s`, reach)
        : failed(`Linear could not be asked ${operation}: ${reason(cause)}`, reach),
    ),
  );
  const body = yield* response.json.pipe(Effect.orElseSucceed(() => null));
  const envelope = Schema.decodeUnknownOption(Envelope)(body);
  const errors = Option.match(envelope, {
    onNone: () => [],
    onSome: (read) => read.errors ?? [],
  });
  const codes = new Set(Arr.map(errors, (one) => one.extensions?.code ?? ""));
  const said = Arr.join(
    Arr.map(errors, (one) => one.message),
    "; ",
  );
  if (response.status === 429 || codes.has("RATELIMITED")) {
    const wait = response.headers["retry-after"];
    return yield* failed(
      `Linear refused ${operation}: its rate limit is reached`,
      wait === undefined ? "try again later" : `try again after ${wait} seconds`,
      true,
    );
  }
  if (response.status === 401 || codes.has("AUTHENTICATION_ERROR")) {
    return yield* failed(
      `Linear did not accept the API key in ${creds.file}`,
      `replace LINEAR_API_KEY in ${creds.file} with a current personal API key`,
      true,
    );
  }
  if (writes && (response.status === 403 || codes.has("FORBIDDEN"))) {
    return yield* failed(
      `Linear refused ${operation}: ${said}`,
      "give this Machine's Linear key write access",
      true,
    );
  }
  if (response.status === 403 || codes.has("FORBIDDEN")) {
    return yield* failed(
      `the API key in ${creds.file} may not read what ${operation} asked: ${said}`,
      "use a key whose Linear user can see that project",
      true,
    );
  }
  if (response.status < 200 || response.status >= 300 || Option.isNone(envelope)) {
    return yield* failed(
      `Linear answered ${operation} with ${response.status}${said === "" ? "" : `: ${said}`}`,
      "try again; if it persists, check https://linearstatus.com",
    );
  }
  if (errors.length > 0) {
    return yield* failed(
      `Linear answered ${operation} only in part (${said}), so none of it was used`,
      "try again",
    );
  }
  return yield* Schema.decodeUnknownEffect(schema)(envelope.value.data).pipe(
    Effect.mapError(() =>
      failed(`Linear's answer to ${operation} is not what Collie asked for`, "try again"),
    ),
  );
}, Effect.provide(FetchHttpClient.layer));

const Organization = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  urlKey: Schema.String,
});

export const linearViewer = (creds: LinearCredentials) =>
  ask(
    creds,
    "Viewer",
    "query Viewer { viewer { id name email } organization { id name urlKey } }",
    {},
    Schema.Struct({
      viewer: Schema.Struct({ id: Schema.String, name: Schema.String, email: Schema.String }),
      organization: Organization,
    }),
  );

// WARNING: a project URL's last word is its slug id; the workspace in it is checked against the key's.
const projectRefOf = (typed: string) => {
  const url = /^(?:https?:\/\/)?linear\.app\/([^/?#\s]+)\/project\/([^/?#\s]+)/i.exec(
    Str.trim(typed),
  );
  return url === null
    ? { workspace: null, ref: Str.trim(typed) }
    : { workspace: url[1]!, ref: pipe(url[2]!, Str.split("-")).at(-1) ?? "" };
};

const LINK_PROJECT = `query LinkProject($id: ID!, $slug: String!) {
  organization { id name urlKey }
  projects(first: 2, filter: { or: [{ id: { eq: $id } }, { slugId: { eq: $slug } }] }) {
    nodes { id name url slugId }
  }
}`;

export const resolveLinearProject = Effect.fn("Linear.resolveProject")(function* (
  creds: LinearCredentials,
  typed: string,
) {
  const { workspace, ref } = projectRefOf(typed);
  const found = yield* ask(
    creds,
    "LinkProject",
    LINK_PROJECT,
    { id: ref, slug: ref },
    Schema.Struct({
      organization: Organization,
      projects: Schema.Struct({
        nodes: Schema.Array(
          Schema.Struct({ id: Schema.String, name: Schema.String, url: Schema.String }),
        ),
      }),
    }),
  );
  const org = found.organization;
  if (workspace !== null && Str.toLowerCase(workspace) !== Str.toLowerCase(org.urlKey)) {
    return yield* new LinearError({
      message: `${typed} is in Linear workspace "${workspace}", but the API key on this Machine is for "${org.urlKey}"`,
      fix: `link a project in ${org.name}, or give this Machine a key for "${workspace}"`,
    });
  }
  const [project] = found.projects.nodes;
  if (project === undefined || found.projects.nodes.length > 1) {
    return yield* new LinearError({
      message: `no Linear project "${typed}" in ${org.name}`,
      fix: "give the project's URL from Linear, its slug id or its id",
    });
  }
  return {
    workspace: org.id,
    workspace_key: org.urlKey,
    workspace_name: org.name,
    id: project.id,
    name: project.name,
    url: project.url,
  } satisfies LinearLink;
});

// WARNING: an issue URL's workspace is checked against the key's; an identifier is its team key and number.
const issueRefOf = (typed: string) => {
  const text = Str.trim(typed);
  const url = /^(?:https?:\/\/)?linear\.app\/([^/?#\s]+)\/issue\/([^/?#\s]+)/i.exec(text);
  const ref = url === null ? text : url[2]!;
  const named = /^([a-z][a-z0-9]*)-(\d+)$/i.exec(ref);
  return {
    workspace: url === null ? null : url[1]!,
    id: named === null ? ref : "",
    team: named === null ? "" : Str.toUpperCase(named[1]!),
    number: named === null ? 0 : Number(named[2]),
  };
};

const ISSUE_INTAKE = `query IssueIntake($id: ID!, $team: String!, $number: Float!) {
  organization { id name urlKey }
  issues(first: 2, filter: { or: [{ id: { eq: $id } }, { team: { key: { eq: $team } }, number: { eq: $number } }] }) {
    nodes { id identifier title url project { id name url } }
  }
}`;

export const resolveLinearIssue = Effect.fn("Linear.resolveIssue")(function* (
  creds: LinearCredentials,
  typed: string,
) {
  const { workspace, id, team, number } = issueRefOf(typed);
  const found = yield* ask(
    creds,
    "IssueIntake",
    ISSUE_INTAKE,
    { id, team, number },
    Schema.Struct({
      organization: Organization,
      issues: Schema.Struct({
        nodes: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            identifier: Schema.String,
            title: Schema.String,
            url: Schema.String,
            project: Schema.optionalKey(
              Schema.NullOr(
                Schema.Struct({ id: Schema.String, name: Schema.String, url: Schema.String }),
              ),
            ),
          }),
        ),
      }),
    }),
  );
  const org = found.organization;
  if (workspace !== null && Str.toLowerCase(workspace) !== Str.toLowerCase(org.urlKey)) {
    return yield* new LinearError({
      message: `${typed} is in Linear workspace "${workspace}", but the API key on this Machine is for "${org.urlKey}"`,
      fix: `take in an issue from ${org.name}, or give this Machine a key for "${workspace}"`,
    });
  }
  const [issue] = found.issues.nodes;
  if (issue === undefined || found.issues.nodes.length > 1) {
    return yield* new LinearError({
      message: `no Linear issue "${typed}" in ${org.name}`,
      fix: "give the issue's identifier, such as PAY-12, its URL from Linear, or its id",
    });
  }
  return { workspace: org.id, workspace_name: org.name, ...issue };
});

const PUBLISH_TEAM = `query PublishTeam($id: String!, $key: String!) {
  organization { id name urlKey }
  viewer { id }
  teams(first: 2, filter: { or: [{ id: { eq: $id } }, { key: { eq: $key } }] }) {
    nodes { id key name }
  }
}`;

// WARNING: the viewer is part of the identity, so a publication started with one key is never finished with another.
export const resolveLinearTeam = Effect.fn("Linear.resolveTeam")(function* (
  creds: LinearCredentials,
  typed: string,
) {
  const ref = Str.trim(typed);
  const found = yield* ask(
    creds,
    "PublishTeam",
    PUBLISH_TEAM,
    { id: ref, key: Str.toUpperCase(ref) },
    Schema.Struct({
      organization: Organization,
      viewer: Schema.Struct({ id: Schema.String }),
      teams: Schema.Struct({
        nodes: Schema.Array(
          Schema.Struct({ id: Schema.String, key: Schema.String, name: Schema.String }),
        ),
      }),
    }),
  );
  const [team] = found.teams.nodes;
  if (team === undefined || found.teams.nodes.length > 1) {
    return yield* new LinearError({
      message: `no Linear team "${typed}" in ${found.organization.name}`,
      fix: "give the team's key, such as PAY, or its id",
    });
  }
  return {
    workspace: found.organization.id,
    workspace_name: found.organization.name,
    viewer: found.viewer.id,
    ...team,
  };
});

const Published = Schema.Struct({
  id: Schema.String,
  identifier: Schema.String,
  url: Schema.String,
  team: Schema.Struct({ id: Schema.String }),
});
const publishedOf = (issue: typeof Published.Type) => ({ ...issue, team: issue.team.id });

const PUBLISHED_ISSUE = `query PublishedIssue($id: ID!) {
  organization { id }
  issues(first: 2, filter: { id: { eq: $id } }) {
    nodes { id identifier url team { id } }
  }
}`;

// WARNING: an outcome is proven by the id Collie chose, never by matching a title.
export const readBackIssue = Effect.fn("Linear.readBackIssue")(function* (
  creds: LinearCredentials,
  id: string,
) {
  const found = yield* ask(
    creds,
    "PublishedIssue",
    PUBLISHED_ISSUE,
    { id },
    Schema.Struct({
      organization: Schema.Struct({ id: Schema.String }),
      issues: Schema.Struct({ nodes: Schema.Array(Published) }),
    }),
  );
  const [issue] = found.issues.nodes;
  return {
    workspace: found.organization.id,
    issue: issue === undefined ? null : publishedOf(issue),
  };
});

const PUBLISH_ISSUE = `mutation PublishIssue($id: String!, $teamId: String!, $title: String!, $description: String!, $projectId: String) {
  issueCreate(input: { id: $id, teamId: $teamId, title: $title, description: $description, projectId: $projectId }) {
    success
    issue { id identifier url team { id } }
  }
}`;

export const createLinearIssue = Effect.fn("Linear.createIssue")(function* (
  creds: LinearCredentials,
  asked: {
    readonly id: string;
    readonly team: string;
    readonly title: string;
    readonly description: string;
    readonly project: string | null;
  },
) {
  const made = yield* ask(
    creds,
    "PublishIssue",
    PUBLISH_ISSUE,
    {
      id: asked.id,
      teamId: asked.team,
      title: asked.title,
      description: asked.description,
      projectId: asked.project,
    },
    Schema.Struct({
      issueCreate: Schema.Struct({ success: Schema.Boolean, issue: Schema.NullOr(Published) }),
    }),
    true,
  );
  if (!made.issueCreate.success || made.issueCreate.issue === null) {
    return yield* new LinearError({
      message: "Linear did not say the issue was created",
      fix: "ask again; the issue is read back by its id before anything is created again",
    });
  }
  return publishedOf(made.issueCreate.issue);
});

const ProgressComment = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  issue: Schema.NullOr(Schema.Struct({ id: Schema.String })),
});
const commentOf = (comment: typeof ProgressComment.Type) => ({
  ...comment,
  issue: comment.issue?.id ?? null,
});

const PROGRESS_COMMENT = `query ProgressComment($id: ID!) {
  organization { id name }
  viewer { id }
  comments(first: 2, filter: { id: { eq: $id } }) {
    nodes { id url issue { id } }
  }
}`;

// WARNING: the workspace and user come back with the comment, so a swapped key is seen before anything is written.
export const readBackComment = Effect.fn("Linear.readBackComment")(function* (
  creds: LinearCredentials,
  id: string,
) {
  const found = yield* ask(
    creds,
    "ProgressComment",
    PROGRESS_COMMENT,
    { id },
    Schema.Struct({
      organization: Schema.Struct({ id: Schema.String, name: Schema.String }),
      viewer: Schema.Struct({ id: Schema.String }),
      comments: Schema.Struct({ nodes: Schema.Array(ProgressComment) }),
    }),
  );
  const [comment] = found.comments.nodes;
  return {
    workspace: found.organization.id,
    workspace_name: found.organization.name,
    viewer: found.viewer.id,
    comment: comment === undefined ? null : commentOf(comment),
  };
});

const PROGRESS_CREATE = `mutation ProgressCreate($id: String!, $issueId: String!, $body: String!) {
  commentCreate(input: { id: $id, issueId: $issueId, body: $body }) {
    success
    comment { id url issue { id } }
  }
}`;

export const createLinearComment = Effect.fn("Linear.createComment")(function* (
  creds: LinearCredentials,
  asked: { readonly id: string; readonly issue: string; readonly body: string },
) {
  const made = yield* ask(
    creds,
    "ProgressCreate",
    PROGRESS_CREATE,
    { id: asked.id, issueId: asked.issue, body: asked.body },
    Schema.Struct({
      commentCreate: Schema.Struct({
        success: Schema.Boolean,
        comment: Schema.NullOr(ProgressComment),
      }),
    }),
    true,
  );
  if (!made.commentCreate.success || made.commentCreate.comment === null) {
    return yield* new LinearError({
      message: "Linear did not say the comment was created",
      fix: "ask again; the comment is read back by its id before anything is created again",
    });
  }
  return commentOf(made.commentCreate.comment);
});

const readable = <P>(
  link: LinearLink,
  organization: { readonly id: string; readonly name: string },
  project: P | null,
) =>
  organization.id !== link.workspace
    ? Effect.fail(
        new LinearError({
          message: `the API key on this Machine is for Linear workspace "${organization.name}", but this Project is linked to "${link.name}" in "${link.workspace_name}"`,
          fix: `give this Machine a key for "${link.workspace_name}", or link a project in "${organization.name}"`,
        }),
      )
    : project === null
      ? Effect.fail(
          new LinearError({
            message: `Linear has no project "${link.name}" for this key any more`,
            fix: "link the Project to the Linear project it now uses",
          }),
        )
      : Effect.succeed(project);

const BACKLOG = `query Backlog($project: String!, $first: Int!, $after: String) {
  organization { id name }
  project(id: $project) {
    issues(first: $first, after: $after, filter: { state: { type: { nin: ["completed", "canceled"] } } }) {
      nodes { id identifier title url priority state { name type } assignee { name } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const Issue = Schema.Struct({
  id: Schema.String,
  identifier: Schema.String,
  title: Schema.String,
  url: Schema.String,
  priority: Schema.Finite,
  state: Schema.Struct({ name: Schema.String, type: Schema.String }),
  assignee: Schema.NullOr(Schema.Struct({ name: Schema.String })),
});
export type LinearIssue = typeof Issue.Type;

// WARNING: the workspace is checked on every read, so a key swapped for another workspace's cannot redirect it.
export const linearBacklog = Effect.fn("Linear.backlog")(function* (
  creds: LinearCredentials,
  link: LinearLink,
  after?: string,
) {
  const read = yield* ask(
    creds,
    "Backlog",
    BACKLOG,
    { project: link.id, first: BACKLOG_PAGE, after: after ?? null },
    Schema.Struct({
      organization: Schema.Struct({ id: Schema.String, name: Schema.String }),
      project: Schema.NullOr(
        Schema.Struct({
          issues: Schema.Struct({
            nodes: Schema.Array(Issue),
            pageInfo: Schema.Struct({
              hasNextPage: Schema.Boolean,
              endCursor: Schema.NullOr(Schema.String),
            }),
          }),
        }),
      ),
    }),
  );
  const issues = (yield* readable(link, read.organization, read.project)).issues;
  return {
    issues: issues.nodes,
    next: issues.pageInfo.hasNextPage ? issues.pageInfo.endCursor : null,
  };
});

const ISSUES_BY_ID = `query IssuesById($ids: [ID!]!, $first: Int!) {
  organization { id name }
  issues(first: $first, filter: { id: { in: $ids } }) {
    nodes { id identifier title url project { id } }
  }
}`;

const IssuesById = Schema.Struct({
  organization: Schema.Struct({ id: Schema.String, name: Schema.String }),
  issues: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        identifier: Schema.String,
        title: Schema.String,
        url: Schema.String,
        project: Schema.NullOr(Schema.Struct({ id: Schema.String })),
      }),
    ),
  }),
});

export const linearIssuesById = Effect.fn("Linear.issuesById")(function* (
  creds: LinearCredentials,
  link: LinearLink,
  ids: ReadonlyArray<string>,
) {
  const read = yield* ask(
    creds,
    "IssuesById",
    ISSUES_BY_ID,
    { ids, first: ids.length },
    IssuesById,
  );
  yield* readable(link, read.organization, true);
  return read.issues.nodes;
});

const ISSUE_STATE = `query IssueState($id: String!) {
  organization { id name }
  issue(id: $id) {
    id identifier state { id name type }
    team { states(filter: { type: { eq: "completed" } }) { nodes { id name position } } }
  }
}`;

const StateRef = Schema.Struct({ id: Schema.String, name: Schema.String });
const IssueState = Schema.Struct({
  organization: Schema.Struct({ id: Schema.String, name: Schema.String }),
  issue: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      identifier: Schema.String,
      state: Schema.Struct({ ...StateRef.fields, type: Schema.String }),
      team: Schema.Struct({
        states: Schema.Struct({
          nodes: Schema.Array(Schema.Struct({ ...StateRef.fields, position: Schema.Finite })),
        }),
      }),
    }),
  ),
});

// WARNING: the target is the team's completed state of lowest position, never one assumed to be "Done".
export const linearIssueState = Effect.fn("Linear.issueState")(function* (
  creds: LinearCredentials,
  link: LinearLink,
  id: string,
) {
  const read = yield* ask(creds, "IssueState", ISSUE_STATE, { id }, IssueState);
  yield* readable(link, read.organization, true);
  const issue = read.issue;
  if (issue === null) {
    return yield* new LinearError({
      message: `Linear has no issue ${id} for this key any more`,
      fix: "check the issue in Linear",
    });
  }
  const [completed] = Arr.sortWith(issue.team.states.nodes, (one) => one.position, Order.Number);
  return {
    identifier: issue.identifier,
    state: issue.state,
    completed: completed === undefined ? null : { id: completed.id, name: completed.name },
  };
});

const MOVE_ISSUE = `mutation MoveIssue($id: String!, $stateId: String!) {
  issueUpdate(id: $id, input: { stateId: $stateId }) { success }
}`;

// WARNING: the move is read back by the issue's id, so a success Linear does not show is no move.
export const moveLinearIssue = Effect.fn("Linear.moveIssue")(function* (
  creds: LinearCredentials,
  link: LinearLink,
  id: string,
  stateId: string,
) {
  yield* ask(
    creds,
    "MoveIssue",
    MOVE_ISSUE,
    { id, stateId },
    Schema.Struct({ issueUpdate: Schema.Struct({ success: Schema.Boolean }) }),
    true,
  );
  const now = yield* linearIssueState(creds, link, id);
  if (now.state.id !== stateId) {
    return yield* new LinearError({
      message: `Linear shows ${now.identifier} in ${now.state.name} after the move`,
      fix: "check the issue in Linear, and ask again",
    });
  }
  return now.state;
});

const PROJECT_OVERVIEW = `query ProjectOverview($id: String!) {
  organization { id name }
  project(id: $id) { name content description }
}`;

export const linearOverview = Effect.fn("Linear.overview")(function* (
  creds: LinearCredentials,
  link: LinearLink,
) {
  const read = yield* ask(
    creds,
    "ProjectOverview",
    PROJECT_OVERVIEW,
    { id: link.id },
    Schema.Struct({
      organization: Schema.Struct({ id: Schema.String, name: Schema.String }),
      project: Schema.NullOr(
        Schema.Struct({
          name: Schema.String,
          content: Schema.NullOr(Schema.String),
          description: Schema.String,
        }),
      ),
    }),
  );
  const project = yield* readable(link, read.organization, read.project);
  const text =
    Str.trim(project.content ?? "") === "" ? project.description : (project.content ?? "");
  if (Str.trim(text) === "") {
    return yield* new LinearError({
      message: `Linear project "${link.name}" has no description`,
      fix: "write one in Linear, or write the description here",
    });
  }
  return text;
});

export const backlogText = (
  project: string,
  link: LinearLink,
  page: { readonly issues: ReadonlyArray<LinearIssue>; readonly next: string | null },
) =>
  Arr.join(
    [
      `Linear project "${link.name}" in ${link.workspace_name} (${link.url}), its open issues:`,
      ...(page.issues.length === 0 ? ["(none open)"] : []),
      ...Arr.map(
        page.issues,
        (one) =>
          `- ${one.identifier} ${one.title} [${one.state.name}]${one.assignee === null ? "" : ` · ${one.assignee.name}`} · ${one.url}`,
      ),
      ...(page.next === null
        ? []
        : [`More: collie_linear {"project":"${project}","after":"${page.next}"}`]),
      "Only the issues taken into Collie are on the board.",
    ],
    "\n",
  );
