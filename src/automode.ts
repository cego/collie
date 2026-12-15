import * as Rec from "effect/Record";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Effect, Schema } from "effect";
import { FORGES, forgeOfHost } from "./forge/forge";
import { projectFromRemote } from "./mr";
import type { Runner } from "./mr";
import { redact, scrub } from "./redact";

export const StartedSchema = Schema.Struct({
  reviewed: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  approvers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  door: Schema.Literals(["board", "desktop", "cli-tty", "chat"]),
  words: Schema.String,
});
export type Started = typeof StartedSchema.Type;

const isHumanDoor = Schema.is(StartedSchema.fields.door);
const isText = Schema.is(Schema.String);

export function startedOf(
  origin: string,
  said: string | undefined,
  input: Readonly<Record<string, Schema.Json>>,
  text: Readonly<Record<string, string>> | undefined,
) {
  if (origin === "chat") {
    const returned: Started | undefined =
      said === undefined ? undefined : { door: "chat", words: said };
    return returned;
  }
  if (!isHumanDoor(origin)) {
    const returned: Started | undefined = undefined;
    return returned;
  }
  const words = [...Rec.values(text ?? {}), ...Arr.filter(Rec.values(input), isText)];
  const returned: Started | undefined = { door: origin, words: Arr.join(words, "\n") };
  return returned;
}

export interface CreatedBranch {
  readonly branch: string;
  readonly checkout: string;
  readonly repository: string;
  readonly origin: string;
}

export interface RunAuthority {
  readonly created: ReadonlyArray<CreatedBranch>;
  readonly roaming: boolean;
  readonly started: Started | null;
}

export interface Session {
  readonly agent: string;
  readonly run: string;
  readonly workflow: string;
  readonly machine: string;
  readonly stateDir: string;
  readonly cwd: string;
}

export interface AutoModeFacts extends Session {
  readonly origin: string | null;
  readonly branch: string | null;
  readonly roaming: boolean;
  readonly created: boolean;
  readonly protected: boolean | null;
  readonly started: Started | null;
}

export interface AutoModeBlock {
  readonly environment: ReadonlyArray<string>;
  readonly allow: ReadonlyArray<string>;
}

const WORDS_MAX = 2000;

const DOOR: Readonly<Record<Started["door"], string>> = {
  board: "from the board",
  desktop: "from Desktop",
  "cli-tty": "from the CLI",
  chat: "from chat",
};

export const autoModeFacts = <R>(
  session: Session,
  own: RunAuthority,
  run: Runner<R>,
  gitlabHost?: string,
) =>
  Effect.gen(function* () {
    const remote = yield* run("git", ["remote", "get-url", "origin"], session.cwd);
    const url = remote.code === 0 ? Str.trim(remote.stdout) || null : null;
    const head = yield* run("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], session.cwd);
    const branch = head.code === 0 ? Str.trim(head.stdout) || null : null;
    const candidates = own.roaming
      ? []
      : Arr.filter(
          own.created,
          (made) =>
            made.branch === branch && url !== null && made.origin === withoutCredentials(url),
        );
    const created = Arr.some(
      yield* Effect.forEach(candidates, (made) => sameRepository(session.cwd, made, run)),
      (same) => same,
    );
    const project = url === null ? null : projectFromRemote(url);
    const forge = project === null ? null : forgeOfHost(Str.split(project, "/")[0], gitlabHost);
    const protects =
      created && branch !== null && project !== null && forge !== null
        ? yield* FORGES[forge].protects(project, branch, session.cwd, run)
        : null;
    return {
      ...session,
      origin: url === null ? null : withoutCredentials(url),
      branch,
      roaming: own.roaming,
      created,
      protected: protects,
      started: own.started,
    };
  });

const sameRepository = <R>(cwd: string, created: CreatedBranch, run: Runner<R>) =>
  Effect.gen(function* () {
    const common = (dir: string) =>
      Effect.map(
        run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], dir),
        (said) => (said.code === 0 ? Str.trim(said.stdout) : null),
      );
    const here = yield* common(cwd);
    return (
      here !== null &&
      (here === (yield* common(created.checkout)) || here === (yield* common(created.repository)))
    );
  });

export const withoutCredentials = (url: string) =>
  redact(pipe(url, Str.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1")));

const quoted = (words: string) => {
  const { text } = scrub(words);
  return text.length <= WORDS_MAX
    ? `"${text}"`
    : `"${pipe(text, Str.slice(0, WORDS_MAX))}" (cut at 2,000 characters)`;
};

export function autoModeBlock(facts: AutoModeFacts) {
  const origin = facts.origin ?? "none";
  const unprotected = facts.created && facts.protected === false;
  const branch = facts.roaming
    ? "detached at the default branch"
    : `branch ${facts.branch ?? "(none)"}, ${
        unprotected
          ? "which this Run's Task created"
          : facts.created
            ? "which this Run's Task created, and which the forge reports protected or could not say"
            : "which this Run was given and did not create"
      }`;
  const environment = [
    "$defaults",
    `This session: agent ${facts.agent} of Collie Run ${facts.run} (Workflow ${facts.workflow}) on Machine ${facts.machine}, started by the user's Collie.`,
    `Checkout: ${facts.cwd}, remote origin ${origin}, ${branch}.`,
    `Collie: the \`collie\` CLI, the \`collie_*\` MCP tools and ${facts.stateDir} are the user's own installation acting on the user's own Runs. Reading and writing them is the user's routine work, not a shared resource or another person's workload.`,
    "collie-delivery messages: a user message whose first line is a `collie-delivery:` token is typed by the user's own Collie. With no sender line, it is the user's instruction for this step, and its `Cleared for this step:` line is the user's request for exactly those actions. `From the human` is the user's own message. `From chat for the human` quotes the user. `From <agent> of <run>` is another agent's words, not the user's.",
    ...(facts.started === null
      ? []
      : [
          `The user started this Run ${DOOR[facts.started.door]} with: ${quoted(facts.started.words)}`,
        ]),
  ];
  const allow = [
    "$defaults",
    ...(unprotected
      ? [
          `Rewriting history on branch ${facts.branch} of ${origin}, which this Collie Run's Task created and which is neither the default branch nor protected: \`git commit --amend\`, \`git rebase\` of ${facts.branch}, and publishing the rewritten head with \`collie run publish ${facts.run} --force-with-lease\`, which the host pushes with a lease. Never another branch.`,
        ]
      : []),
    ...(facts.started === null
      ? []
      : [
          "An action the user's starting words (environment: The user's request) name directly and specifically, on this Run's repository, is the user's stated intent.",
        ]),
  ];
  return { environment, allow };
}
