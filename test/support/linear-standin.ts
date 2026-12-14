import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Option from "effect/Option";
import { pipe } from "effect/Function";
import { Schema } from "effect";

export interface StandInIssue {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly url: string;
  readonly priority: number;
  readonly state: { readonly id?: string; readonly name: string; readonly type: string };
  readonly assignee: { readonly name: string } | null;
  readonly project: string;
  readonly team: string;
  readonly description?: string;
}

export interface StandInComment {
  readonly id: string;
  readonly issue: string;
  readonly body: string;
  readonly url: string;
}

export interface StandInTeam {
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

export interface StandInState {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly position: number;
  readonly team: string;
}

export interface StandInProject {
  readonly id: string;
  readonly slugId: string;
  readonly name: string;
  readonly url: string;
  content?: string;
  description?: string;
}

// WARNING: lost makes the issue and then answers 500, as a reply dropped after Linear acted would; scope refuses only a write.
export type StandInFault = "partial" | "rate" | "forbidden" | "lost" | "scope";

// WARNING: one workspace, as one key sees Linear; a key for another workspace is a changed organization.
export interface LinearStandIn {
  key: string;
  organization: { id: string; name: string; urlKey: string };
  readonly viewer: { readonly id: string; readonly name: string; readonly email: string };
  readonly projects: Array<StandInProject>;
  readonly teams: Array<StandInTeam>;
  readonly states: Array<StandInState>;
  readonly issues: Array<StandInIssue>;
  readonly comments: Array<StandInComment>;
  readonly faults: Array<StandInFault>;
  beforeStates?: () => Promise<void>;
  readonly seen: Array<{
    readonly operation: string;
    readonly authorization: string | null;
    readonly variables: typeof Asked.Type.variables;
  }>;
}

const Asked = Schema.Struct({
  operationName: Schema.String,
  query: Schema.String,
  variables: Schema.Struct({
    id: Schema.optionalKey(Schema.String),
    slug: Schema.optionalKey(Schema.String),
    project: Schema.optionalKey(Schema.String),
    first: Schema.optionalKey(Schema.Finite),
    after: Schema.optionalKey(Schema.NullOr(Schema.String)),
    team: Schema.optionalKey(Schema.String),
    number: Schema.optionalKey(Schema.Finite),
    key: Schema.optionalKey(Schema.String),
    teamId: Schema.optionalKey(Schema.String),
    title: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String),
    projectId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    issueId: Schema.optionalKey(Schema.String),
    stateId: Schema.optionalKey(Schema.String),
    body: Schema.optionalKey(Schema.String),
    ids: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
});
const decodeAsked = Schema.decodeUnknownPromise(Asked);

export const standIn = () => {
  const projects = [
    {
      id: "7d1c0e52-0000-4000-8000-000000000001",
      slugId: "3f2a1b9c8d7e",
      name: "Payments v2",
      url: "https://linear.app/cego/project/payments-v2-3f2a1b9c8d7e",
    },
    {
      id: "7d1c0e52-0000-4000-8000-000000000002",
      slugId: "9a8b7c6d5e4f",
      name: "Payments ops",
      url: "https://linear.app/cego/project/payments-ops-9a8b7c6d5e4f",
    },
  ];
  const issue = (project: StandInProject, n: number, type: string) => ({
    id: `issue-${project.slugId}-${n}`,
    identifier: `PAY-${n}`,
    title: `Payments work ${n}`,
    url: `https://linear.app/cego/issue/PAY-${n}`,
    priority: n % 5,
    state: { id: `state-${type}`, name: type === "completed" ? "Done" : "Todo", type },
    assignee: n % 2 === 0 ? { name: "Ann" } : null,
    project: project.id,
    team: "team-pay",
  });
  const made: LinearStandIn = {
    key: "lin_api_standin0000000000000000000000000000",
    organization: { id: "org-cego", name: "CEGO", urlKey: "cego" },
    viewer: { id: "user-mk", name: "Mads", email: "mk@cego.example" },
    projects,
    teams: [
      { id: "team-pay", key: "PAY", name: "Payments" },
      { id: "team-ops", key: "OPS", name: "Operations" },
    ],
    states: [
      { id: "state-unstarted", name: "Todo", type: "unstarted", position: 0, team: "team-pay" },
      { id: "state-started", name: "In Progress", type: "started", position: 1, team: "team-pay" },
      { id: "state-completed", name: "Done", type: "completed", position: 3, team: "team-pay" },
      { id: "state-canceled", name: "Canceled", type: "canceled", position: 4, team: "team-pay" },
    ],
    issues: [
      ...Arr.map(Arr.range(1, 51), (n) => issue(projects[0]!, n, "unstarted")),
      issue(projects[0]!, 52, "completed"),
      issue(projects[0]!, 53, "canceled"),
      issue(projects[1]!, 60, "started"),
    ],
    comments: [],
    faults: [],
    seen: [],
  };
  return made;
};

const errors = (
  status: number,
  message: string,
  code: string,
  headers: Record<string, string> = {},
) => Response.json({ errors: [{ message, extensions: { code } }] }, { status, headers });

const OPEN = 'type: { nin: ["completed", "canceled"] }';
const CREATES = new Set(["PublishIssue", "ProgressCreate"]);
const WRITES = new Set([...CREATES, "MoveIssue"]);
const commentOf = (one: StandInComment) => ({ id: one.id, url: one.url, issue: { id: one.issue } });

// WARNING: answers by operation name, as Linear would for the queries Collie sends; anything else is refused loudly.
export const answerLinear = (linear: LinearStandIn) => (request: Request) =>
  request
    .json()
    .then(decodeAsked)
    .then((body) =>
      body.operationName === "IssueState" && linear.beforeStates !== undefined
        ? linear.beforeStates().then(() => answer(linear, request, body))
        : answer(linear, request, body),
    );

const answer = (linear: LinearStandIn, request: Request, body: typeof Asked.Type) => {
  const operation = body.operationName;
  const variables = body.variables;
  linear.seen.push({ operation, authorization: request.headers.get("authorization"), variables });
  if (request.headers.get("authorization") !== linear.key) {
    return errors(400, "Authentication required, not authenticated", "AUTHENTICATION_ERROR");
  }
  // WARNING: a lost reply waits for the create it drops, so the reads before it are answered.
  const waiting =
    (linear.faults[0] === "lost" && !CREATES.has(operation)) ||
    (linear.faults[0] === "scope" && !WRITES.has(operation));
  const fault = waiting ? undefined : linear.faults.shift();
  if (fault === "scope") {
    return errors(400, "Invalid scope: `write` required", "FORBIDDEN");
  }
  if (fault === "rate") {
    return errors(429, "Rate limit exceeded", "RATELIMITED", { "Retry-After": "30" });
  }
  if (fault === "forbidden") {
    return errors(400, "You do not have access to this project", "FORBIDDEN");
  }
  if (operation === "Viewer") {
    return Response.json({ data: { viewer: linear.viewer, organization: linear.organization } });
  }
  if (operation === "LinkProject") {
    const nodes = Arr.filter(
      linear.projects,
      (one) => one.id === variables.id || one.slugId === variables.slug,
    );
    return Response.json({ data: { organization: linear.organization, projects: { nodes } } });
  }
  if (operation === "IssueIntake") {
    const nodes = Arr.filter(
      linear.issues,
      (one) =>
        one.id === variables.id || one.identifier === `${variables.team}-${variables.number}`,
    );
    return Response.json({
      data: {
        organization: linear.organization,
        issues: {
          nodes: Arr.map(nodes, ({ id, identifier, title, url, project }) => ({
            id,
            identifier,
            title,
            url,
            project: pipe(
              Arr.findFirst(linear.projects, (one) => one.id === project),
              Option.map(({ id, name, url }) => ({ id, name, url })),
              Option.getOrNull,
            ),
          })),
        },
      },
    });
  }
  if (operation === "IssuesById") {
    const nodes = Arr.filter(linear.issues, (one) => (variables.ids ?? []).includes(one.id));
    return Response.json({
      data: {
        organization: linear.organization,
        issues: {
          nodes: Arr.map(nodes, ({ id, identifier, title, url, project }) => ({
            id,
            identifier,
            title,
            url,
            project: { id: project },
          })),
        },
      },
    });
  }
  if (operation === "PublishTeam") {
    const nodes = Arr.filter(
      linear.teams,
      (one) => one.id === variables.id || one.key === variables.key,
    );
    return Response.json({
      data: { organization: linear.organization, viewer: linear.viewer, teams: { nodes } },
    });
  }
  if (operation === "PublishedIssue") {
    const nodes = Arr.filter(linear.issues, (one) => one.id === variables.id);
    return Response.json({
      data: {
        organization: { id: linear.organization.id },
        issues: {
          nodes: Arr.map(nodes, (one) => ({
            id: one.id,
            identifier: one.identifier,
            url: one.url,
            team: { id: one.team },
          })),
        },
      },
    });
  }
  if (operation === "PublishIssue") {
    const team = Arr.findFirst(linear.teams, (one) => one.id === variables.teamId);
    if (team._tag === "None") {
      return errors(400, "Team not found", "INVALID_INPUT");
    }
    if (Arr.some(linear.issues, (one) => one.id === variables.id)) {
      return errors(400, "An issue with this id already exists", "INVALID_INPUT");
    }
    const number =
      Arr.reduce(linear.issues, 0, (most, one) =>
        one.team === team.value.id
          ? Math.max(most, Number(pipe(one.identifier, Str.split("-")).at(1)))
          : most,
      ) + 1;
    const identifier = `${team.value.key}-${number}`;
    const made = {
      id: variables.id ?? "",
      identifier,
      title: variables.title ?? "",
      description: variables.description ?? "",
      url: `https://linear.app/${linear.organization.urlKey}/issue/${identifier}`,
      priority: 0,
      state: { name: "Todo", type: "unstarted" },
      assignee: null,
      project: variables.projectId ?? "",
      team: team.value.id,
    };
    linear.issues.push(made);
    if (fault === "lost") {
      return new Response("upstream reset", { status: 500 });
    }
    return Response.json({
      data: {
        issueCreate: {
          success: true,
          issue: { id: made.id, identifier, url: made.url, team: { id: team.value.id } },
        },
      },
    });
  }
  if (operation === "ProgressComment") {
    return Response.json({
      data: {
        organization: { id: linear.organization.id, name: linear.organization.name },
        viewer: { id: linear.viewer.id },
        comments: {
          nodes: Arr.map(
            Arr.filter(linear.comments, (one) => one.id === variables.id),
            commentOf,
          ),
        },
      },
    });
  }
  if (operation === "ProgressCreate") {
    const issue = Arr.findFirst(linear.issues, (one) => one.id === variables.issueId);
    if (issue._tag === "None") {
      return errors(400, "Entity not found: Issue", "INVALID_INPUT");
    }
    if (Arr.some(linear.comments, (one) => one.id === variables.id)) {
      return errors(400, "A comment with this id already exists", "INVALID_INPUT");
    }
    const made = {
      id: variables.id ?? "",
      issue: issue.value.id,
      body: variables.body ?? "",
      url: `${issue.value.url}#comment-${variables.id ?? ""}`,
    };
    linear.comments.push(made);
    if (fault === "lost") {
      return new Response("upstream reset", { status: 500 });
    }
    return Response.json({ data: { commentCreate: { success: true, comment: commentOf(made) } } });
  }
  if (operation === "IssueState") {
    const issue = Arr.findFirst(linear.issues, (one) => one.id === variables.id);
    return Response.json({
      data: {
        organization: { id: linear.organization.id, name: linear.organization.name },
        issue:
          issue._tag === "None"
            ? null
            : {
                id: issue.value.id,
                identifier: issue.value.identifier,
                state: { id: issue.value.state.id ?? "", ...issue.value.state },
                team: {
                  states: {
                    nodes: Arr.map(
                      Arr.filter(
                        linear.states,
                        (one) => one.team === issue.value.team && one.type === "completed",
                      ),
                      ({ id, name, position }) => ({ id, name, position }),
                    ),
                  },
                },
              },
      },
    });
  }
  if (operation === "MoveIssue") {
    const at = Arr.findFirstIndex(linear.issues, (one) => one.id === variables.id);
    const state = Arr.findFirst(linear.states, (one) => one.id === variables.stateId);
    if (at._tag === "None" || state._tag === "None") {
      return errors(400, "Entity not found", "INVALID_INPUT");
    }
    const { id, name, type } = state.value;
    const moved = { ...linear.issues[at.value]!, state: { id, name, type } };
    linear.issues[at.value] = moved;
    return Response.json({
      data: { issueUpdate: { success: true, issue: { id: moved.id, state: moved.state } } },
    });
  }
  if (operation === "ProjectOverview") {
    const project = Arr.findFirst(linear.projects, (one) => one.id === variables.id);
    return Response.json({
      data: {
        organization: linear.organization,
        project:
          project._tag === "None"
            ? null
            : {
                name: project.value.name,
                content: project.value.content ?? null,
                description: project.value.description ?? "",
              },
      },
    });
  }
  if (operation === "Backlog") {
    const project = Arr.findFirst(linear.projects, (one) => one.id === variables.project);
    if (project._tag === "None") {
      return Response.json({ data: { organization: linear.organization, project: null } });
    }
    const open = pipe(body.query, Str.includes(OPEN));
    const all = Arr.filter(
      linear.issues,
      (one) =>
        one.project === project.value.id &&
        (!open || (one.state.type !== "completed" && one.state.type !== "canceled")),
    );
    const after = variables.after ?? null;
    const from = after === null ? undefined : Arr.findFirstIndex(all, (one) => one.id === after);
    const start = from === undefined ? 0 : from._tag === "Some" ? from.value + 1 : all.length;
    const first = variables.first ?? 50;
    const page = all.slice(start, start + first);
    const data = {
      organization: linear.organization,
      project: {
        issues: {
          nodes: Arr.map(page, ({ id, identifier, title, url, priority, state, assignee }) => ({
            id,
            identifier,
            title,
            url,
            priority,
            state,
            assignee,
          })),
          pageInfo: {
            hasNextPage: start + first < all.length,
            endCursor: page.length === 0 ? null : page.at(-1)!.id,
          },
        },
      },
    };
    const partial = [
      {
        message: "Cannot return null for non-nullable field Issue.state",
        path: ["project", "issues"],
      },
    ];
    return Response.json(fault === "partial" ? { data, errors: partial } : { data });
  }
  return errors(
    400,
    `The stand-in does not know operation "${operation}"`,
    "GRAPHQL_VALIDATION_FAILED",
  );
};
